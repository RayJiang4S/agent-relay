import fs from 'node:fs';
import { resolveAllDiscordBindings } from '../adapters/channel/discord.mjs';
import { sendPeerMessage } from '../adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter } from '../adapters/channel/registry.mjs';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { formatPushErrorBody } from '../adapters/runtime/push-runner.mjs';
import { loadConfig } from '../core/config.mjs';
import { isAgentRelayProcess, terminateAndWait } from '../core/proc.mjs';
import {
  buildDropAlertBody,
  buildPushFailureAlertBody,
  ListenerDropWatchdog,
  runNotifyCommand,
} from '../core/watchdog.mjs';
import { makeStore } from './flags.mjs';

export async function cmdDaemon(flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, {
    quietStdout: Boolean(flags.quiet || flags.json || process.env.AGENT_RELAY_QUIET_STDOUT === '1'),
  });
  const existing = store.getDaemonStatus();
  if (existing.alive && existing.pid !== process.pid && isAgentRelayProcess(existing.pid)) {
    if (!flags.replace) {
      console.error(`agent-relay daemon: already running (pid=${existing.pid}); pass --replace to supersede`);
      return 1;
    }
    await terminateAndWait(existing.pid, { timeoutMs: 2000, pollMs: 50 });
  }

  let pruneTimer = null;
  let outboxWatcher = null;
  let outboxTimer = null;
  let queueWatcher = null;
  let queueTimer = null;
  let watchdogTimer = null;
  const activeChannels = new Map();
  let shuttingDown = false;
  const shutdown = (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pruneTimer) clearInterval(pruneTimer);
    if (outboxTimer) clearInterval(outboxTimer);
    if (queueTimer) clearInterval(queueTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (outboxWatcher) {
      try { outboxWatcher.close(); } catch {}
    }
    if (queueWatcher) {
      try { queueWatcher.close(); } catch {}
    }
    for (const adapter of activeChannels.values()) {
      try { adapter.stop(); } catch {}
    }
    try {
      if (fs.existsSync(store.daemonFile)) {
        const cur = JSON.parse(fs.readFileSync(store.daemonFile, 'utf8'));
        if (cur && cur.pid === process.pid) {
          store.writeDaemonState({ pid: 0, stopped_at: Date.now() });
        }
      }
    } catch {}
    store.log('Stopping agent-relay daemon');
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(130));
  process.on('SIGTERM', () => shutdown(0));

  store.pruneOldAttachments();
  pruneTimer = setInterval(() => store.pruneOldAttachments(), 12 * 60 * 60 * 1000);

  let triggerOutbox = () => {};

  const buildPushCallbacks = (liveCfgFallback) => {
    const onReply = async ({ agentId, agentCfg, items, replyText }) => {
      const lastHuman = [...(items || [])]
        .reverse()
        .find((it) => it && it.source_type === 'human' && String(it.channel || '').startsWith('discord:'));
      if (lastHuman) {
        let latestCfg = liveCfgFallback;
        try { latestCfg = loadConfig(config.configPath); } catch {}
        const bindings = resolveAllDiscordBindings(latestCfg, store);
        const matched =
          bindings.find(
            (b) => b && b.enabled !== false && String(b.agent) === String(agentId) && String(b.label || '') === String(lastHuman.channel)
          ) ||
          bindings.find((b) => b && b.enabled !== false && String(b.agent) === String(agentId));
        const voice = Boolean(agentCfg?.runtime_options?.reply_voice || lastHuman.meta?.input_mode === 'voice');
        const channelId = lastHuman.meta?.discord_channel_id
          ? String(lastHuman.meta.discord_channel_id)
          : matched?.channel_id
            ? String(matched.channel_id)
            : '';
        const replyTo = lastHuman.id && lastHuman.id !== '-' ? String(lastHuman.id) : '';
        const job = store.enqueueOutbox({
          channel: 'discord',
          agent: agentId,
          channelId,
          body: replyText,
          replyTo,
          voice,
          withText: Boolean(agentCfg?.runtime_options?.reply_with_text),
        });
        store.log(`PUSH_AUTOREPLY_ENQUEUED id=${job.id} agent=${agentId} voice=${voice} chars=${replyText.length}`);
        triggerOutbox();
      }

      const seenPeers = new Set();
      for (const it of [...(items || [])].reverse()) {
        if (
          !it ||
          it.source_type !== 'agent' ||
          it.kind !== 'request' ||
          !it.sender?.id ||
          it.sender.id === agentId
        ) {
          continue;
        }
        const hop = Number(it.hop || 0);
        const maxHops = Number(it.max_hops || 3);
        if (hop >= maxHops) continue;
        const peerKey = `${it.sender.id}\0${it.thread_id || ''}`;
        if (seenPeers.has(peerKey)) continue;
        seenPeers.add(peerKey);

        let latestCfg = liveCfgFallback;
        try { latestCfg = loadConfig(config.configPath); } catch {}
        const sent = await sendPeerMessage({
          config: latestCfg,
          store,
          fromAgent: agentId,
          toAgent: it.sender.id,
          kind: 'reply',
          body: replyText,
          threadId: it.thread_id || '',
          hop: hop + 1,
        });
        if (sent.ok) {
          store.log(
            `PUSH_PEER_AUTOREPLY from=${agentId} to=${it.sender.id} thread=${sent.thread_id} hop=${sent.hop}/${sent.max_hops}`
          );
        } else {
          store.log(`PUSH_PEER_AUTOREPLY_ERR from=${agentId} to=${it.sender.id} ${sent.error}`);
        }
      }
    };

    const onError = async ({ agentId, items, error, diagnostics }) => {
      const seenPeers = new Set();
      for (const it of [...(items || [])].reverse()) {
        if (
          !it ||
          it.source_type !== 'agent' ||
          it.kind !== 'request' ||
          !it.sender?.id ||
          it.sender.id === agentId
        ) {
          continue;
        }
        const hop = Number(it.hop || 0);
        const maxHops = Number(it.max_hops || 3);
        if (hop >= maxHops) continue;
        const peerKey = `${it.sender.id}\0${it.thread_id || ''}`;
        if (seenPeers.has(peerKey)) continue;
        seenPeers.add(peerKey);

        let latestCfg = liveCfgFallback;
        try { latestCfg = loadConfig(config.configPath); } catch {}
        const errBody = formatPushErrorBody(agentId, error, diagnostics);
        const sent = await sendPeerMessage({
          config: latestCfg,
          store,
          fromAgent: agentId,
          toAgent: it.sender.id,
          kind: 'reply',
          body: errBody,
          threadId: it.thread_id || '',
          hop: hop + 1,
        });
        if (sent.ok) {
          store.log(`PUSH_PEER_AUTOERROR from=${agentId} to=${it.sender.id} thread=${sent.thread_id}`);
        } else {
          store.log(`PUSH_PEER_AUTOERROR_ERR from=${agentId} to=${it.sender.id} ${sent.error}`);
        }
      }
    };

    return { onReply, onError };
  };

  const deliver = async (envelope, liveCfg = config) => {
    const targetCfg = liveCfg.agents?.[envelope.target] || { runtime: 'wait-queue' };
    const runtime = getRuntimeAdapter(targetCfg.runtime || 'wait-queue');
    const cbs = buildPushCallbacks(liveCfg);
    return runtime.deliver(envelope.target, targetCfg, envelope, store, { awaitCompletion: false, ...cbs });
  };

  store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
  store.log(`Starting agent-relay daemon config=${config.configPath} state=${config.state_dir}`);
  if (config.channels?.discord?.enabled) {
    const discord = createChannelAdapter('discord');
    activeChannels.set('discord', discord);
    await discord.start({ config, store, deliver });
  } else {
    store.log('Discord adapter disabled; running daemon in local-peer/watchdog mode');
  }

  // Outbox worker: executes async replies (especially slow TTS uploads) inside the daemon's permanent host network.
  const processOutbox = async () => {
    const claimed = store.claimOutboxJobs();
    for (const { file, job } of claimed) {
      let liveCfg = config;
      try { liveCfg = loadConfig(config.configPath); } catch {}
      try {
        if (!hasChannelAdapter(job.channel)) {
          throw new Error(`unsupported outbox channel: ${job.channel}`);
        }
        const channelAdapter = activeChannels.get(job.channel) || createChannelAdapter(job.channel);
        if (job.voice) {
          const res = await channelAdapter.sendVoice({
            config: liveCfg,
            store,
            agent: job.agent,
            channelId: job.channelId || '',
            body: job.body,
            replyTo: job.replyTo || '',
            react: job.react || '',
            mentions: Array.isArray(job.mentions) ? job.mentions : [],
            voiceMode: job.voiceMode || '',
            voiceModel: job.voiceModel || '',
            voiceName: job.voiceName || '',
            voiceStyle: job.voiceStyle,
            withText: Boolean(job.withText),
            fallbackToText: true,
          });
          const v = res.voice;
          store.recordMetric?.('outbox_ok', 1, { agent: job.agent });
          store.log(
            `OUTBOX_OK id=${job.id} agent=${job.agent} msg_id=${res.msg_ids[0] || ''} tier=${v.tier} provider=${v.provider}${v.model ? ` model=${v.model}` : ''} voice=${v.voice} dur=${v.duration_secs}s chars=${v.spoken_chars}${v.fallback_reason ? ` fallback=${v.fallback_reason}` : ''}${res.reacted ? ` reacted=${res.reacted}` : ''}`
          );
        } else {
          const res = await channelAdapter.send({
            config: liveCfg,
            store,
            agent: job.agent,
            channelId: job.channelId || '',
            body: job.body,
            replyTo: job.replyTo || '',
            react: job.react || '',
            plain: !job.embed,
            title: job.title || '',
            attachments: Array.isArray(job.attachments) ? job.attachments : [],
            mentions: Array.isArray(job.mentions) ? job.mentions : [],
          });
          store.recordMetric?.('outbox_ok', 1, { agent: job.agent });
          store.log(
            `OUTBOX_OK id=${job.id} agent=${job.agent} msg_id=${res.msg_ids[0] || ''} chunks=${res.msg_ids.length}${res.reacted ? ` reacted=${res.reacted}` : ''}`
          );
        }
      } catch (err) {
        const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
        store.recordMetric?.('outbox_err', 1, { agent: job.agent });
        store.log(`OUTBOX_ERROR id=${job.id} agent=${job.agent} ${err.message}${cause}`);
      } finally {
        try { fs.unlinkSync(file); } catch {}
      }
    }
  };
  let outboxBusy = false;
  triggerOutbox = () => {
    if (outboxBusy) return;
    outboxBusy = true;
    processOutbox()
      .catch(() => {})
      .finally(() => {
        outboxBusy = false;
        if (fs.existsSync(store.outboxDir) && fs.readdirSync(store.outboxDir).some((f) => f.endsWith('.json') && !f.includes('.tmp.'))) {
          setImmediate(triggerOutbox);
        }
      });
  };
  try {
    outboxWatcher = fs.watch(store.outboxDir, () => triggerOutbox());
  } catch {}
  outboxTimer = setInterval(triggerOutbox, 5000);
  triggerOutbox();

  const scanPushQueues = () => {
    let liveCfg = config;
    try { liveCfg = loadConfig(config.configPath); } catch {}
    const cbs = buildPushCallbacks(liveCfg);
    for (const [agentId, agentCfg] of Object.entries(liveCfg.agents || {})) {
      try {
        const runtime = getRuntimeAdapter(agentCfg?.runtime || 'wait-queue');
        if (runtime.mode === 'push' && store.peekCount(agentId) > 0) {
          runtime.triggerDrain(agentId, agentCfg, store, cbs);
        }
      } catch {}
    }
  };
  try {
    queueWatcher = fs.watch(store.queueDir, () => scanPushQueues());
  } catch {}
  queueTimer = setInterval(scanPushQueues, 2000);
  scanPushQueues();

  if (config.watchdog?.enabled) {
    const checkMs = Number(config.watchdog.check_interval_ms ?? 60_000);
    const dispatchWatchdogNotification = async (payload, logLine, liveCfg = config) => {
      const notifyAgent = liveCfg.watchdog?.notify_agent || payload.dropped_agents?.[0] || payload.failed_agents?.[0]?.id;
      const explicitChannel = liveCfg.watchdog?.notify_channel;
      const notifyChannel = String(
        explicitChannel || (liveCfg.watchdog?.notify_cmd ? 'cmd' : (liveCfg.channels?.discord?.enabled ? 'discord' : 'log'))
      ).toLowerCase();
      if (notifyChannel === 'discord') {
        const discordAdapter = activeChannels.get('discord') || createChannelAdapter('discord');
        await discordAdapter.send({
          config: liveCfg,
          agent: notifyAgent,
          plain: false,
          title: payload.title,
          body: payload.body,
        });
      } else if (notifyChannel === 'cmd') {
        if (!liveCfg.watchdog?.notify_cmd) {
          throw new Error('watchdog notify_channel=cmd requires watchdog.notify_cmd');
        }
        await runNotifyCommand(liveCfg.watchdog.notify_cmd, payload, {
          timeoutMs: Number(liveCfg.watchdog?.notify_timeout_ms ?? 15_000),
        });
      } else if (notifyChannel === 'log' || notifyChannel === 'none') {
        store.log(logLine);
      } else {
        throw new Error(`unsupported watchdog notify_channel: ${notifyChannel}`);
      }
    };

    const watchdog = new ListenerDropWatchdog({
      config,
      store,
      onAlert: async (droppedAgents, liveCfg = config) => {
        store.recordMetric?.('watchdog_drop_alert', 1);
        const body = buildDropAlertBody(droppedAgents, liveCfg);
        await dispatchWatchdogNotification(
          {
            event: 'listener_drop',
            ts: new Date().toISOString(),
            dropped_agents: droppedAgents,
            agents: droppedAgents.map((id) => ({ id, name: liveCfg.agents?.[id]?.name || id })),
            title: '⚠️ Agent Relay 监听掉线汇总',
            body,
          },
          `WATCHDOG_DROP agents=[${droppedAgents.join(',')}]`,
          liveCfg
        );
      },
      onPushFailure: async (failedAgents, liveCfg = config) => {
        store.recordMetric?.('watchdog_push_alert', 1);
        const body = buildPushFailureAlertBody(failedAgents, liveCfg);
        await dispatchWatchdogNotification(
          {
            event: 'push_failure',
            ts: new Date().toISOString(),
            failed_agents: failedAgents,
            agents: failedAgents.map((f) => ({ ...f, name: liveCfg.agents?.[f.id]?.name || f.id })),
            title: '⚠️ Agent Relay 后台分身运行异常',
            body,
          },
          `WATCHDOG_PUSH_FAIL agents=[${failedAgents.map((f) => f.id).join(',')}]`,
          liveCfg
        );
      },
    });
    watchdog.tick().catch(() => {});
    watchdogTimer = setInterval(() => watchdog.tick().catch(() => {}), checkMs);
    const startupNotifyChannel = String(
      config.watchdog.notify_channel || (config.watchdog.notify_cmd ? 'cmd' : (config.channels?.discord?.enabled ? 'discord' : 'log'))
    ).toLowerCase();
    store.log(`Watchdog enabled interval=${checkMs}ms offline_grace=${watchdog.offlineGraceMs}ms notify_channel=${startupNotifyChannel} notify_agent=${config.watchdog.notify_agent || '-'}`);
  }

  return new Promise(() => {});
}
