import path from 'node:path';
import { poll, release } from '../core/release.mjs';
import fs from 'node:fs';
import { resolveAllDiscordBindings } from '../adapters/channel/discord.mjs';
import { sendPeerMessage } from '../adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter } from '../adapters/channel/registry.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../adapters/runtime/registry.mjs';
import { formatPushErrorBody } from '../adapters/runtime/push-runner.mjs';
import { loadConfig } from '../core/config.mjs';
import { applyPendingCrossEngineSwitch } from '../core/handoff.mjs';
import { isAgentRelayProcess, isPidAlive, terminateAndWait } from '../core/proc.mjs';
import {
  buildDropAlertBody,
  buildPushFailureAlertBody,
  ListenerDropWatchdog,
  runNotifyCommand,
} from '../core/watchdog.mjs';
import { collectListFlag, makeStore } from './flags.mjs';

export function enqueueDiscordReply({ store, latestCfg, agentId, agentCfg, lastHuman, replyText }) {
  const replyAgent = String(lastHuman.meta?.discord_reply_agent || agentId);
  const bindings = resolveAllDiscordBindings(latestCfg, store);
  const matched =
    bindings.find(
      (b) => b && b.enabled !== false && String(b.agent) === replyAgent && String(b.label || '') === String(lastHuman.channel)
    ) ||
    bindings.find((b) => b && b.enabled !== false && String(b.agent) === replyAgent);
  const voice = Boolean(agentCfg?.runtime_options?.reply_voice || lastHuman.meta?.input_mode === 'voice');
  const channelId = lastHuman.meta?.discord_channel_id
    ? String(lastHuman.meta.discord_channel_id)
    : matched?.channel_id
      ? String(matched.channel_id)
      : '';
  const replyTo = lastHuman.id && lastHuman.id !== '-' ? String(lastHuman.id) : '';
  const job = store.enqueueOutbox({
    channel: 'discord',
    agent: replyAgent,
    channelId,
    body: replyText,
    replyTo,
    voice,
    withText: Boolean(agentCfg?.runtime_options?.reply_with_text),
  });
  store.log(`PUSH_AUTOREPLY_ENQUEUED id=${job} agent=${replyAgent} voice=${voice} chars=${replyText.length}`);
  return channelId;
}

export function surfaceCallbacks({ store, items, replyText, humanChannel, triggerOutbox }) {
  if (!replyText?.trim() || replyText.trim() === 'NO_REPLY') return;
  const seen = new Set();
  for (const item of items || []) {
    const surface = item?.meta?.surface_discord;
    if (!surface?.channel_id || item.kind === 'notify') continue;
    const { channel_id: channelId, bot_agent: agent, req_id: reqId } = surface;
    const key = reqId || channelId;
    if (seen.has(key) || (reqId && !store.hasSlaUnreported(reqId))) continue;
    seen.add(key);
    try {
      const covered = channelId === humanChannel;
      if (!covered) store.enqueueOutbox({ channel: 'discord', agent, channelId, body: replyText, plain: true });
      if (reqId) store.clearSlaUnreported(reqId);
      store.log(`PUSH_CALLBACK_SURFACED req=${reqId || '-'} channel=${channelId} agent=${agent}`);
      if (!covered) triggerOutbox();
    } catch (err) {
      store.log(`PUSH_CALLBACK_ERR req=${reqId || '-'} ${err.message}`);
    }
  }
}

function readRequest(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function cmdDaemonReload(flags) {
  const timeout = Number(flags.timeout ?? 300);
  const respawn = Number(flags['respawn-timeout'] ?? 15);
  if (![timeout, respawn].every(n => n > 0 && Number.isFinite(n * 1000))) {
    console.error('daemon reload requires positive finite seconds for --timeout and --respawn-timeout');
    return 2;
  }
  const store = makeStore(loadConfig(flags.config), { quietStdout: true });
  const { alive, pid: oldPid, started_at: oldStartedAt } = store.getDaemonStatus();
  const fail = (error, message, details = {}) => {
    if (flags.json) console.log(JSON.stringify({ ok: false, error, ...details }));
    console.error(`${error}: ${message}`);
    return 1;
  };
  if (!alive || !isAgentRelayProcess(oldPid)) return fail('daemon_not_running', 'no running agent-relay daemon');
  const parentDaemonPid = Number(process.env.AGENT_RELAY_DAEMON_PID || 0);
  if (parentDaemonPid > 1 && parentDaemonPid === oldPid) {
    return fail(
      'daemon_self_reload_blocked',
      'cannot synchronously reload the parent daemon from inside a daemon-managed worker turn; run daemon reload out-of-band from an external operator shell after this turn exits',
      { old_pid: oldPid }
    );
  }

  const file = path.join(store.stateDir, 'daemon-reload.json');
  const tmp = `${file}.tmp.${process.pid}`;
  const start = Date.now();
  const cleanup = () => {
    if (readRequest(file)?.pid === oldPid) fs.rmSync(file, { force: true });
  };
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: oldPid, timeout_ms: timeout * 1000, requested_at: start }),
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    process.kill(oldPid, 'SIGUSR1');
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    cleanup();
    return fail('daemon_reload_failed', err.message);
  }

  const stopped = await poll(() => !isPidAlive(oldPid), 100, timeout * 1000 + 5000);
  cleanup();
  if (!stopped) return fail('daemon_drain_timeout', `daemon still running (pid=${oldPid})`);
  const exited = Date.now();
  const drain_ms = exited - start;
  const next = await poll(() => {
    const st = store.getDaemonStatus();
    return st.alive && (st.pid !== oldPid || st.started_at > oldStartedAt) && isAgentRelayProcess(st.pid) && st;
  }, 150, respawn * 1000);
  if (!next) {
    return fail('daemon_not_respawned',
      `daemon exited cleanly after drain (old_pid=${oldPid}), but no supervisor respawned it within ${respawn}s; start manually with 'agent-relay daemon'`,
      { old_pid: oldPid, drain_ms });
  }
  const end = Date.now();
  const respawn_ms = end - exited;
  console.log(flags.json
    ? JSON.stringify({ ok: true, old_pid: oldPid, new_pid: next.pid, drain_ms, respawn_ms, total_ms: end - start })
    : `daemon reloaded old_pid=${oldPid} new_pid=${next.pid} drain_ms=${drain_ms} respawn_ms=${respawn_ms}`);
  return 0;
}

export async function cmdDaemon(positionals = [], flags = {}) {
  if (!Array.isArray(positionals)) { flags = positionals || {}; positionals = []; }
  if (positionals.length === 1 && positionals[0] === 'release') {
    const result = await release(flags, collectListFlag(flags, 'wait-pid'));
    if (!flags['internal-run']) console.log(JSON.stringify(result, null, flags.json ? 0 : 2));
    return result.ok ? 0 : 1;
  }
  if (positionals.length === 1 && positionals[0] === 'reload') return cmdDaemonReload(flags);
  if (positionals.length) {
    console.error('Usage: agent-relay daemon [--replace] | daemon reload --drain [--timeout <sec>] [--respawn-timeout <sec>]');
    return 2;
  }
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
  let draining = false;
  let outboxBusy = false;
  const outboxIdleResolvers = new Set();
  const stopPolling = () => {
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
  };
  const shutdown = (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopPolling();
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

  const beginDrain = async () => {
    if (draining || shuttingDown) return;
    draining = true;
    const file = path.join(store.stateDir, 'daemon-reload.json');
    const request = readRequest(file);
    const timeoutMs = request?.pid === process.pid && Number.isFinite(request.timeout_ms) && request.timeout_ms > 0
      ? request.timeout_ms : 300_000;
    try { fs.unlinkSync(file); } catch {}
    const deadline = Date.now() + timeoutMs;
    stopPolling();
    const adapters = listRuntimeAdapters().map(getRuntimeAdapter).filter(adapter => adapter.mode === 'push');
    for (const adapter of adapters) adapter.pauseDispatch();
    store.log(`DAEMON_DRAIN_START pid=${process.pid} timeout_ms=${timeoutMs}`);

    const waitOutbox = async () => {
      while (outboxBusy && Date.now() < deadline) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer);
            outboxIdleResolvers.delete(done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(deadline - Date.now(), 2_147_483_647));
          outboxIdleResolvers.add(done);
        });
      }
    };
    await Promise.all([
      waitOutbox(),
      ...adapters.map(adapter => adapter.waitIdle({ timeoutMs: Math.max(0, deadline - Date.now()) })),
    ]);
    const remaining = adapters.reduce((sum, adapter) => sum + adapter.activeWorkerCount(), 0);
    store.log(`DAEMON_DRAIN_COMPLETE timed_out=${outboxBusy || remaining > 0} remaining_workers=${remaining}`);
    shutdown(0);
  };
  process.on('SIGUSR1', () => void beginDrain());

  store.pruneOldAttachments();
  pruneTimer = setInterval(() => store.pruneOldAttachments(), 12 * 60 * 60 * 1000);

  let triggerOutbox = () => {};

  const buildPushCallbacks = (liveCfgFallback) => {
    const onReply = async ({ agentId, agentCfg, items, replyText }) => {
      const lastHuman = [...(items || [])]
        .reverse()
        .find((it) => it && it.source_type === 'human' && String(it.channel || '').startsWith('discord:'));
      let humanChannel;
      if (lastHuman) {
        let latestCfg = liveCfgFallback;
        try { latestCfg = loadConfig(config.configPath); } catch {}
        humanChannel = enqueueDiscordReply({ store, latestCfg, agentId, agentCfg, lastHuman, replyText });
        triggerOutbox();
      }

      surfaceCallbacks({ store, items, replyText, humanChannel, triggerOutbox });
      await replyToPeers(agentId, items, replyText, 'PUSH_PEER_AUTOREPLY');
    };

    const onError = ({ agentId, items, error, diagnostics }) =>
      replyToPeers(agentId, items, formatPushErrorBody(agentId, error, diagnostics), 'PUSH_PEER_AUTOERROR');

    const replyToPeers = async (agentId, items, body, event) => {
      const seenPeers = new Set();
      for (const it of [...(items || [])].reverse()) {
        const sender = it?.meta?.from_actor || it?.sender?.id;
        const recipient = it?.meta?.to_actor || agentId;
        const replyThread = it?.meta?.reply_thread_id || it?.thread_id || '';
        if (
          !it ||
          it.source_type !== 'agent' ||
          it.kind !== 'request' ||
          !sender || sender === recipient
        ) {
          continue;
        }
        if (event === 'PUSH_PEER_AUTOERROR' || replyThread !== it.thread_id || it.meta?.from_actor) {
          store.resolveSla({
            reqId: it.id,
            threadId: it.thread_id,
            fromActor: recipient,
            toActor: sender,
            kind: 'reply',
          });
        }
        const hop = Number(it.hop || 0);
        const maxHops = Number(it.max_hops || 3);
        if (hop >= maxHops) continue;
        const peerKey = `${recipient}\0${sender}\0${replyThread}\0${it.id || ''}`;
        if (seenPeers.has(peerKey)) continue;
        seenPeers.add(peerKey);

        let latestCfg = liveCfgFallback;
        try { latestCfg = loadConfig(config.configPath); } catch {}
        const sent = await sendPeerMessage({
          config: latestCfg,
          store,
          // Never wait for a worker that may still hold this batch’s run lock.
          queuePush: true,
          fromAgent: recipient,
          toAgent: sender,
          kind: 'reply',
          body,
          threadId: replyThread,
          replyTo: it.id,
          maxHops,
          hop: hop + 1,
        });
        if (sent.ok) {
          store.log(
            `${event} from=${recipient} to=${sender} thread=${sent.thread_id} hop=${sent.hop}/${sent.max_hops}`
          );
        } else {
          store.log(`${event}_ERR from=${recipient} to=${sender} ${sent.error}`);
        }
      }
    };

    const onRunStart = run => activeChannels.get('discord')?.registerPushRun({ config: liveCfgFallback, store, run });
    const onRunFinish = (run, { aborted }) => {
      // Remove the registration synchronously, without holding the worker lock on Discord I/O.
      activeChannels.get('discord')?.finishPushRun({ store, run, aborted }).catch(() => {});
    };
    const onPendingCrossEngineSwitch = async ({ clone, pendingSwitch }) => {
      let latestCfg = liveCfgFallback;
      try { latestCfg = loadConfig(config.configPath); } catch {}
      const targetCfg = latestCfg.agents?.[pendingSwitch?.toRuntime];
      if (!targetCfg) return;
      const targetRuntime = getRuntimeAdapter(targetCfg.runtime || 'wait-queue');
      if (targetRuntime.mode !== 'push') return;
      const targetCbs = buildPushCallbacks(latestCfg);
      const res = await applyPendingCrossEngineSwitch({
        config: latestCfg,
        store,
        clone,
        pendingSwitch,
        triggerDrain: (toId) => targetRuntime.triggerDrain(toId, targetCfg, store, targetCbs),
      });
      if (!res?.ok && clone.channel_id) {
        const botAgent = clone.owner || latestCfg.watchdog?.notify_agent || clone.runtime_agent;
        store.enqueueOutbox({
          channel: 'discord',
          agent: botAgent,
          channelId: clone.channel_id,
          body: `⚠️ 本轮结束后自动切换至 \`${pendingSwitch.toRuntime}\` 失败（${res?.message || res?.reason || '无法生成有效交接'}），已安全保留在原引擎会话。`,
          plain: true,
        });
        triggerOutbox();
      }
    };
    return { onReply, onError, onRunStart, onRunFinish, onPendingCrossEngineSwitch, config: liveCfgFallback };
  };

  const deliver = async (envelope, liveCfg = config) => {
    const targetCfg = liveCfg.agents?.[envelope.target] || { runtime: 'wait-queue' };
    const runtime = getRuntimeAdapter(targetCfg.runtime || 'wait-queue');
    if (draining && runtime.mode === 'push') runtime.pauseDispatch();
    const cbs = buildPushCallbacks(liveCfg);
    return runtime.deliver(envelope.target, targetCfg, envelope, store, { awaitCompletion: false, ...cbs });
  };

  store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
  store.log(`Starting agent-relay daemon config=${config.configPath} state=${config.state_dir}`);
  if (config.channels?.discord?.enabled) {
    const discord = createChannelAdapter('discord');
    activeChannels.set('discord', discord);
    await discord.start({ config, store, deliver, triggerOutbox: () => triggerOutbox() });
    if (draining) return;
  } else {
    store.log('Discord adapter disabled; running daemon in local-peer/watchdog mode');
  }

  // Outbox worker: executes async replies (especially slow TTS uploads) inside the daemon's permanent host network.
  const processOutbox = async () => {
    const claimed = store.claimOutboxJobs(1);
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
            components: job.components || [],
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
  triggerOutbox = () => {
    if (outboxBusy || draining || shuttingDown) return;
    outboxBusy = true;
    processOutbox()
      .catch(() => {})
      .finally(() => {
        outboxBusy = false;
        for (const done of outboxIdleResolvers) done();
        if (draining || shuttingDown) return;
        if (fs.existsSync(store.outboxDir) && fs.readdirSync(store.outboxDir).some((f) => f.endsWith('.json') && !f.includes('.tmp.'))) {
          setImmediate(triggerOutbox);
        }
      });
  };
  // Both queues have periodic scans. A watcher can fail asynchronously after setup.
  function watchQueue(dir, scan) {
    try {
      const watcher = fs.watch(dir, scan);
      watcher.once('error', () => watcher.close());
      return watcher;
    } catch { return null; }
  }
  outboxWatcher = watchQueue(store.outboxDir, triggerOutbox);
  outboxTimer = setInterval(triggerOutbox, 5000);
  triggerOutbox();

  const scanPushQueues = () => {
    if (draining || shuttingDown) return;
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
  queueWatcher = watchQueue(store.queueDir, scanPushQueues);
  queueTimer = setInterval(scanPushQueues, 2000);
  scanPushQueues();

  if (config.watchdog?.enabled) {
    const checkMs = Number(config.watchdog.check_interval_ms ?? 60_000);
    const dispatchWatchdogNotification = async (payload, logLine, liveCfg = config) => {
      const notifyAgent = liveCfg.watchdog?.notify_agent || payload.from_agent || payload.dropped_agents?.[0] || payload.failed_agents?.[0]?.id;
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
      onSla: dispatchWatchdogNotification,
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
