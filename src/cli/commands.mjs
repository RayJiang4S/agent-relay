import { findEnabledParentBinding } from '../adapters/channel/discord-bindings.mjs';
import { RelayStateStore } from '../core/state.mjs';
import { resolveThreadEngineSelection } from '../core/thread-preselect.mjs';
import { resolveActor } from '../core/clones.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAlertButtons, buildConfirmButtons } from '../adapters/channel/discord-interactions.mjs';
import { sendPeerMessage } from '../adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter } from '../adapters/channel/registry.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../adapters/runtime/registry.mjs';
import { runWaitLoop } from '../adapters/runtime/wait-queue.mjs';
import { expandPath, loadConfig, resolveConfigPath, updateConfigFile } from '../core/config.mjs';
import { runDoctor } from '../core/doctor.mjs';
import { createEnvelope } from '../core/envelope.mjs';
import { collectStatsReport, formatStatsHuman } from '../core/metrics.mjs';
import { isAgentRelayProcess, isAgentRelayWaitProcess, terminateAndWait } from '../core/proc.mjs';
import { collectQuota, formatQuotaHuman, resolveQuotaBins } from '../core/quota.mjs';
import { collectStatusSummary, safeRuntimeStatus } from '../core/status.mjs';
import { collectListFlag, makeStore, resolveBodyInput } from './flags.mjs';

export function cmdPreselect(flags) {
  const config = loadConfig(flags.config);
  const store = new RelayStateStore({ stateDir: config.state_dir, readOnly: true });
  const ownerId = String(flags.owner || '').trim();
  const cid = String(flags['channel-id'] || '').trim();
  const parentBinding = cid && findEnabledParentBinding(config, store, cid, ownerId);
  if (flags['channel-id'] !== undefined && !parentBinding) {
    console.log(JSON.stringify({ ok: false, action: 'pause', reason: 'unknown_parent_binding' }));
    return 1;
  }
  const result = resolveThreadEngineSelection({
    config, store, ownerId: ownerId || parentBinding?.agent, parentBinding,
    threadId: flags['thread-id'], explicitEngine: flags.engine,
    explicitModel: flags.model, explicitEffort: flags.effort, firstMessageText: flags.text,
    requestedCwd: flags.cwd, allowHighCost: flags['allow-high-cost'] === true,
  });
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const SKILL_TARGETS = {
  antigravity: path.join(os.homedir(), '.gemini/config/skills/agent-relay'),
  agents: path.join(os.homedir(), '.agents/skills/agent-relay'),
  codex: path.join(os.homedir(), '.codex/skills/agent-relay'),
};

export async function cmdInit(flags) {
  const dest = resolveConfigPath(flags.config);
  if (fs.existsSync(dest) && !flags.force) {
    console.log(`Config already exists: ${dest} (pass --force to overwrite)`);
    return 0;
  }
  const example = path.join(REPO_ROOT, 'examples/config.example.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (flags.empty) {
    const raw = JSON.parse(fs.readFileSync(example, 'utf8'));
    raw.agents = {};
    raw.users = {};
    raw.channels = raw.channels || {};
    raw.channels.discord = {
      ...(raw.channels.discord || {}),
      enabled: false,
      bindings: [],
    };
    raw.watchdog = {
      ...(raw.watchdog || {}),
      enabled: false,
    };
    raw.voice = {
      ...(raw.voice || {}),
      enabled: false,
    };
    const tmp = `${dest}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, dest);
    console.log(`Created empty config: ${dest}`);
    console.log('Next (L1 local bus): run `agent-relay install-skill`, register standing agents (`agent-relay register`), and arm `agent-relay wait <id>`.');
    console.log('Optional L2–L4 (Discord/voice, headless Codex/Grok workers, quota, isolated clones): see `skills/agent-relay/references/recipes.md` and `setup.md`.');
    return 0;
  }
  fs.copyFileSync(example, dest);
  fs.chmodSync(dest, 0o600);
  console.log(`Created starter config: ${dest}`);
  console.log('Edit agents, users, and optional channel bindings, then run `agent-relay doctor` and `agent-relay status`.');
  console.log('See `skills/agent-relay/references/recipes.md` and `setup.md` for L1–L4 guides.');
  return 0;
}

export async function cmdInstallSkill(flags) {
  const src = path.join(REPO_ROOT, 'skills/agent-relay');
  let dest;
  if (flags.dir) {
    const base = expandPath(String(flags.dir));
    dest = path.basename(base) === 'agent-relay' ? base : path.join(base, 'agent-relay');
  } else {
    const target = String(flags.target || 'antigravity').toLowerCase();
    dest = SKILL_TARGETS[target];
    if (!dest) {
      console.error(`unknown skill target: ${target} (expected: ${Object.keys(SKILL_TARGETS).join(', ')})`);
      return 2;
    }
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let existing = null;
  try {
    existing = fs.lstatSync(dest);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  if (existing) {
    if (existing.isSymbolicLink()) {
      const resolved = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (resolved === src) {
        console.log(`Skill already installed: ${dest} -> ${src}`);
        return 0;
      }
      if (!flags.force) {
        console.error(`skill symlink already exists pointing elsewhere (${dest} -> ${resolved}); pass --force to replace`);
        return 1;
      }
      fs.unlinkSync(dest);
    } else {
      console.error(`existing non-symlink path blocks skill install at ${dest}; move or remove it manually first`);
      return 1;
    }
  }

  fs.symlinkSync(src, dest, 'dir');
  console.log(`Installed agent-relay skill: ${dest} -> ${src}`);
  return 0;
}

export async function cmdDirectory(positionals, flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const query = (positionals[0] || '').trim().toLowerCase();

  const rows = Object.entries(config.agents).map(([id, agent]) => {
    const { runtimeName, runtimeMode, status: st } = safeRuntimeStatus(id, agent, store);
    const aliases = Array.isArray(agent.aliases) ? agent.aliases : [];
    const conversationId = agent.conversation_id ? String(agent.conversation_id).trim() : '';
    const link = agent.link
      ? String(agent.link).trim()
      : conversationId
        ? `conversation://${conversationId}`
        : '';
    return {
      id,
      name: agent.name || id,
      project: agent.project || '-',
      scope: agent.scope || '-',
      aliases,
      ...(link ? { link } : {}),
      ...(conversationId ? { conversation_id: conversationId } : {}),
      status: st.mode,
      runtime: runtimeName,
      runtime_mode: runtimeMode,
    };
  }).filter((row) => {
    if (!query) return true;
    const hay = [row.id, row.name, row.project, row.scope, ...row.aliases, row.link || '', row.conversation_id || '']
      .join(' ')
      .toLowerCase();
    return hay.includes(query);
  });

  const clones = store.readClones().filter(c =>
    [c.clone_id, c.name, c.runtime_agent].join(' ').toLowerCase().includes(query));
  if (flags.json) {
    console.log(JSON.stringify({ agents: rows, clones }, null, 2));
    return 0;
  }
  if (!rows.length && !clones.length) {
    console.log(query ? `No agents matching "${query}".` : 'No agents registered.');
    return 0;
  }
  for (const r of rows) {
    const aliasStr = r.aliases.length ? ` | aliases=[${r.aliases.join(', ')}]` : '';
    const linkStr = r.link ? ` | link=${r.link}` : '';
    console.log(`- ${r.id} (${r.name}) [${r.status}] | project=${r.project} | scope=${r.scope}${aliasStr}${linkStr}`);
  }
  if (clones.length) {
    console.log('Clones:');
    for (const c of clones) console.log(`- ${c.clone_id} (${c.name}) [${c.status}] runtime=${c.runtime_agent}`);
  }
  return 0;
}

export async function cmdRegister(flags) {
  const cfgPath = resolveConfigPath(flags.config);
  const id = String(flags.id || '').trim();
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
    console.error('error: --id must be lowercase alphanumeric/hyphen/underscore (1-32 chars)');
    return 2;
  }
  if (flags.runtime) {
    const requestedRuntime = String(flags.runtime).trim();
    const availableRuntimes = listRuntimeAdapters();
    if (!availableRuntimes.includes(requestedRuntime)) {
      console.error(`error: unsupported runtime "${requestedRuntime}" (available: ${availableRuntimes.join(', ')})`);
      return 2;
    }
  }

  const saved = await updateConfigFile(cfgPath, (raw) => {
    raw.agents = raw.agents || {};
    const existing = raw.agents[id] || {};
    const aliases = flags.aliases
      ? String(flags.aliases).split(',').map((s) => s.trim()).filter(Boolean)
      : (Array.isArray(existing.aliases) ? existing.aliases : []);
    const runtime = flags.runtime ? String(flags.runtime).trim() : (existing.runtime || 'wait-queue');

    let conversationId = '';
    if (flags['conversation-id'] !== undefined) {
      conversationId = String(flags['conversation-id']).trim().replace(/^conversation:\/\//i, '');
    } else if (existing.conversation_id) {
      conversationId = String(existing.conversation_id).trim();
    }

    let link = '';
    if (flags.link !== undefined) {
      link = String(flags.link).trim();
    } else if (flags['conversation-id'] !== undefined) {
      link = conversationId ? `conversation://${conversationId}` : '';
    } else if (existing.link) {
      link = String(existing.link).trim();
    }

    const nextEntry = {
      ...existing,
      name: flags.name ? String(flags.name).trim() : (existing.name || id),
      runtime,
      ...(flags.project || existing.project ? { project: String(flags.project || existing.project).trim() } : {}),
      ...(flags.scope || existing.scope ? { scope: String(flags.scope || existing.scope).trim() } : {}),
      ...(aliases.length ? { aliases } : {}),
    };
    if (link) nextEntry.link = link;
    else delete nextEntry.link;
    if (conversationId) nextEntry.conversation_id = conversationId;
    else delete nextEntry.conversation_id;

    raw.agents[id] = nextEntry;
    return raw.agents[id];
  });

  console.log(`registered agent=${id} name=${saved.name} project=${saved.project || '-'}${saved.link ? ` link=${saved.link}` : ''}`);
  return 0;
}

export async function cmdUnregister(flags) {
  const cfgPath = resolveConfigPath(flags.config);
  const id = String(flags.id || '').trim();
  if (!id) {
    console.error('usage: agent-relay unregister --id <agent_id> [--prune-queue] [--config <path>]');
    return 2;
  }
  let found = true;
  await updateConfigFile(cfgPath, (raw) => {
    if (!raw.agents || !raw.agents[id]) {
      found = false;
      return false;
    }
    delete raw.agents[id];
    return true;
  });
  if (!found) {
    console.error(`agent not found in config: ${id}`);
    return 1;
  }
  let stoppedPidLabel = 'none';
  let prunedListener = false;
  let prunedQueueLabel = 'false';
  let unboundThreads = 0;
  try {
    const cfgAfter = loadConfig(cfgPath);
    const cleanupStore = makeStore(cfgAfter, { quietStdout: true });
    // Stop active `wait` listener BEFORE deleting listener state so SIGTERM handler
    // (`markOfflineIfSelf`) finishes writing before unlink.
    const listenerSt = cleanupStore.readListenerState(id);
    if (listenerSt && Number.isInteger(listenerSt.pid) && listenerSt.pid > 1 && isAgentRelayWaitProcess(listenerSt.pid, id)) {
      const exited = await terminateAndWait(listenerSt.pid, { timeoutMs: 1500, pollMs: 25 });
      stoppedPidLabel = exited ? String(listenerSt.pid) : `timeout(${listenerSt.pid})`;
    }
    prunedListener = cleanupStore.removeListenerState(id);
    const qRes = cleanupStore.removeQueue(id, { force: Boolean(flags['prune-queue']) });
    if (qRes.removed) {
      prunedQueueLabel = 'true';
    } else if (qRes.existed && qRes.pending > 0) {
      prunedQueueLabel = `kept(pending=${qRes.pending})`;
      console.error(`warning: kept non-empty queue for ${id} (${qRes.pending} pending message(s)); pass --prune-queue to delete`);
    }
    const unbindRes = await cleanupStore.removeDynamicBindings({ agent: id });
    unboundThreads = Array.isArray(unbindRes?.removed) ? unbindRes.removed.length : 0;
  } catch {}
  console.log(
    `unregistered agent=${id} stopped_pid=${stoppedPidLabel} pruned_listener=${prunedListener} pruned_queue=${prunedQueueLabel} unbound_threads=${unboundThreads}`
  );
  return 0;
}

export async function cmdStatus(flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const summary = collectStatusSummary({ config, store });

  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  console.log(`Config: ${summary.config_path}`);
  console.log(`State:  ${summary.state_dir}`);
  console.log('');
  console.log(`${'AGENT'.padEnd(18)} ${'RUNTIME'.padEnd(12)} ${'LISTENER'.padEnd(16)} ${'QUEUED'.padEnd(8)} NAME`);
  console.log('-'.repeat(72));
  for (const row of summary.agents) {
    const label = (row.listener === 'listening' || row.listener === 'running') && row.pid
      ? `${row.listener}(${row.pid})`
      : row.listener;
    console.log(
      `${row.id.padEnd(18)} ${row.runtime.padEnd(12)} ${label.padEnd(16)} ${String(row.queued).padEnd(8)} ${row.name}`
    );
  }
  console.log(`\nDaemon: ${summary.daemon.alive ? `running(${summary.daemon.pid})` : 'offline'}`);
  if (summary.channels.discord.total_bindings || summary.channels.discord.dynamic_bindings) {
    console.log(
      `Discord adapter: enabled=${summary.channels.discord.enabled} bindings=${summary.channels.discord.enabled_bindings}/${summary.channels.discord.total_bindings} dynamic_threads=${summary.channels.discord.dynamic_bindings}`
    );
  }
  if (summary.voice) {
    console.log(
      `Voice adapter: mode=${summary.voice.mode} premium=${summary.voice.premium.model}(${summary.voice.premium.voice}) free=${summary.voice.free.provider}(${summary.voice.free.voice}) today_chars=premium:${summary.voice.premium.today_chars}/${summary.voice.premium.daily_char_limit},free:${summary.voice.free.today_chars}`
    );
  }
  return 0;
}

export async function cmdStats(flags) {
  if (flags.days !== undefined && !/^[1-9]\d*$/.test(String(flags.days))) {
    console.error(`error: --days must be a positive integer (got: ${flags.days})`);
    return 2;
  }
  const days = flags.days !== undefined ? Number(flags.days) : 7;
  if (days < 1 || days > 30) {
    console.error(`error: --days must be between 1 and 30 (got: ${days})`);
    return 2;
  }
  if (flags['stale-thread-days'] !== undefined && !/^[1-9]\d*$/.test(String(flags['stale-thread-days']))) {
    console.error(`error: --stale-thread-days must be a positive integer (got: ${flags['stale-thread-days']})`);
    return 2;
  }
  const staleThreadDays = flags['stale-thread-days'] !== undefined ? Number(flags['stale-thread-days']) : 7;

  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const report = collectStatsReport({ config, store, days, staleThreadDays });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(formatStatsHuman(report));
  return 0;
}

export async function cmdWait(positionals, flags) {
  const agentId = positionals[0];
  if (!agentId) {
    console.error('usage: agent-relay wait <agent_id> [--replace]');
    return 2;
  }
  const config = loadConfig(flags.config);
  if (!config.agents[agentId]) {
    console.error(`unknown agent_id in config: ${agentId}`);
    return 2;
  }
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  return await runWaitLoop({ agentId, config, store, replace: Boolean(flags.replace) });
}

export async function cmdSend(flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const env = process.env;
  const fromAgent = String(flags.from ?? env.AGENT_RELAY_ACTOR ?? '').trim();
  const toAgent = String(flags.to || '').trim();
  const body = resolveBodyInput(flags);

  if (!fromAgent || !toAgent || !body.trim()) {
    console.error('usage: agent-relay send [--from <actor>] --to <actor> (--body <text|-> | --body-file <path|-> | --stdin) [--kind request|reply|notify] [--thread <id>] [--hop <n>]');
    return 2;
  }
  if (flags.hop !== undefined && !/^\d+$/.test(String(flags.hop))) {
    console.error(`error: --hop must be a non-negative integer (got: ${flags.hop})`);
    return 2;
  }
  if (flags['max-hops'] !== undefined && !/^[1-9]\d*$/.test(String(flags['max-hops']))) {
    console.error(`error: --max-hops must be a positive integer (got: ${flags['max-hops']})`);
    return 2;
  }
  if (flags['timeout-ms'] !== undefined && !/^[1-9]\d*$/.test(String(flags['timeout-ms']))) {
    console.error(`error: --timeout-ms must be a positive integer (got: ${flags['timeout-ms']})`);
    return 2;
  }
  const sendAttachments = flags.attach
    ? (Array.isArray(flags.attach) ? flags.attach : [flags.attach]).map((p) => path.resolve(expandPath(String(p))))
    : [];
  const runtimeOverrides = {};
  if (flags.model !== undefined) runtimeOverrides.model = String(flags.model).trim();
  if (flags['reasoning-effort'] !== undefined) runtimeOverrides.reasoning_effort = String(flags['reasoning-effort']).trim();
  if (flags['service-tier'] !== undefined) runtimeOverrides.service_tier = String(flags['service-tier']).trim();
  if (flags.cwd !== undefined) runtimeOverrides.cwd = String(flags.cwd).trim();
  if (flags['add-dir'] !== undefined) {
    const rawDirs = Array.isArray(flags['add-dir']) ? flags['add-dir'] : [flags['add-dir']];
    const addDirs = [];
    for (const d of rawDirs) {
      const trimmed = String(d).trim();
      if (!trimmed) {
        console.error('error: --add-dir must be a non-empty path');
        return 2;
      }
      addDirs.push(trimmed);
    }
    runtimeOverrides.add_dirs = addDirs;
  }
  if (flags.sandbox !== undefined) runtimeOverrides.sandbox = String(flags.sandbox).trim();
  if (flags.worktree !== undefined) runtimeOverrides.worktree = Boolean(flags.worktree);
  if (flags.ephemeral !== undefined) runtimeOverrides.ephemeral = Boolean(flags.ephemeral);
  if (flags['timeout-ms'] !== undefined) runtimeOverrides.timeout_ms = Number(flags['timeout-ms']);
  const kind = String(flags.kind || 'request');
  if (flags.sla !== undefined && (!/^[1-9]\d*$/.test(flags.sla) ||
      !Number.isSafeInteger(Date.now() + Number(flags.sla) * 1000))) {
    console.error('--sla must be a positive integer in seconds');
    return 2;
  }
  const slaSec = kind === 'request' && !flags['no-sla']
    ? Number(flags.sla ?? config.watchdog?.default_request_sla_sec ?? 900) : 0;
  const envHop = /^\d+$/.test(env.AGENT_RELAY_INBOUND_HOP || '') ? Number(env.AGENT_RELAY_INBOUND_HOP) : -1;
  if (env.AGENT_RELAY_AUTO_REPLY === '1' && kind === 'reply' && env.AGENT_RELAY_INBOUND_THREAD) {
    const dest = resolveActor(toAgent, { config, store, callerActor: fromAgent, callerOwner: env.AGENT_RELAY_OWNER });
    const sameThread = flags.thread === env.AGENT_RELAY_INBOUND_THREAD;
    const caller = (dest.actor || toAgent) === env.AGENT_RELAY_INBOUND_SENDER;
    if ((sameThread && env.AGENT_RELAY_INBOUND_SOURCE === 'human') || (caller && (sameThread || dest.clone))) {
      console.error('auto_reply_duplicate_rejected: the daemon replies to the inbound caller automatically');
      return 1;
    }
  }
  const res = await sendPeerMessage({
    config,
    store,
    fromAgent,
    toAgent,
    kind,
    body,
    threadId: flags.thread || '',
    replyTo: flags['reply-to'] ? String(flags['reply-to']).trim() : '',
    hop: Math.max(Number(flags.hop || 0), envHop + 1),
    maxHops: flags['max-hops'] !== undefined ? Number(flags['max-hops']) : 0,
    slaSec,
    attachments: sendAttachments,
    ...(Object.keys(runtimeOverrides).length > 0 ? { meta: { runtime_overrides: runtimeOverrides } } : {}),
  });
  if (!res.ok) {
    console.error(`agent-relay send rejected: ${res.error}`);
    return 1;
  }
  console.log(
    `sent_peer from=${fromAgent} to=${toAgent} id=${res.id} thread=${res.thread_id} hop=${res.hop}/${res.max_hops} delivered=${res.delivered}`
  );
  if (kind === 'request') {
    const sender = resolveActor(fromAgent, { config, store, callerOwner: env.AGENT_RELAY_OWNER });
    const fromCfg = config.agents?.[sender.agentId];
    if (sender.ok && (fromCfg?.runtime || 'wait-queue') === 'wait-queue') {
      const senderSt = store.getListenerStatus(sender.agentId);
      const hasLiveWait =
        senderSt.mode === 'listening' && Number.isInteger(senderSt.pid) && isAgentRelayProcess(senderSt.pid);
      if (!hasLiveWait) {
        console.log(
          `hint: sender=${fromAgent} has no active wait listener (mode=${senderSt.mode}); run 'agent-relay wait ${sender.agentId}' to receive replies`
        );
      }
    }
  }
  return 0;
}

export async function cmdReply(flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const channel = flags.channel || 'discord';
  const agent = flags.agent;
  const body = resolveBodyInput(flags);
  const attachments = flags.attach
    ? (Array.isArray(flags.attach) ? flags.attach : [flags.attach]).map((p) => path.resolve(expandPath(String(p))))
    : [];
  const mentions = collectListFlag(flags, 'mention', 'mentions');
  if (!agent || (!body.trim() && (flags.voice || attachments.length === 0))) {
    console.error('usage: agent-relay reply --channel discord --agent <agent> (--body <text|-> | --body-file <path|-> | --stdin) [--channel-id <id>] [--reply-to <msg_id>] [--react <emoji>] [--mention <user_id_or_alias>] [--attach <path>] [--voice] [--async]');
    return 2;
  }
  if (!hasChannelAdapter(channel)) {
    console.error(`unsupported reply channel: ${channel}`);
    return 2;
  }
  for (const attPath of attachments) {
    if (!fs.existsSync(attPath)) {
      console.error(`attachment not found: ${attPath}`);
      return 2;
    }
    if (!fs.statSync(attPath).isFile()) {
      console.error(`attachment is not a file: ${attPath}`);
      return 2;
    }
  }

  let components = [];
  if (flags.buttons !== undefined || flags['buttons-json'] !== undefined) {
    if (flags.voice || channel !== 'discord') throw new Error('Buttons require Discord text or embed messages');
    if (flags.buttons !== undefined) {
      if (!['alert', 'confirm'].includes(flags.buttons) || flags['buttons-json'] !== undefined) {
        throw new Error('Use --buttons alert|confirm or --buttons-json <json>');
      }
      components = flags.buttons === 'confirm' ? buildConfirmButtons(agent) : buildAlertButtons(agent);
    } else {
      components = JSON.parse(flags['buttons-json']);
      if (!Array.isArray(components) || components.some(row => row?.type !== 1 || !Array.isArray(row.components))) {
        throw new Error('--buttons-json requires a Discord action row array');
      }
    }
  }
  if (flags.async) {
    const daemonSt = store.getDaemonStatus();
    if (daemonSt.alive) {
      const jobId = store.enqueueOutbox({
        channel,
        agent,
        channelId: flags['channel-id'] || '',
        body,
        replyTo: flags['reply-to'] || '',
        react: flags.react || '',
        mentions,
        components,
        embed: Boolean(flags.embed),
        title: flags.title || '',
        attachments,
        voice: Boolean(flags.voice),
        voiceMode: flags['voice-mode'] || '',
        voiceModel: flags['voice-model'] || '',
        voiceName: flags['voice-name'] || '',
        voiceStyle: flags['voice-style'],
        withText: Boolean(flags['with-text']),
      });
      if (flags.json) console.log(JSON.stringify({ queued_async: true, job: jobId, channel, agent }));
      else console.log(`queued_async job=${jobId} via=daemon-outbox(pid=${daemonSt.pid}) channel=${channel} agent=${agent} voice=${Boolean(flags.voice)}`);
      return 0;
    }
  }

  const adapter = createChannelAdapter(channel);
  if (flags.voice) {
    const res = await adapter.sendVoice({
      config,
      store,
      agent,
      channelId: flags['channel-id'] || '',
      body,
      replyTo: flags['reply-to'] || '',
      react: flags.react || '',
      mentions,
      voiceMode: flags['voice-mode'] || '',
      voiceModel: flags['voice-model'] || '',
      voiceName: flags['voice-name'] || '',
      voiceStyle: flags['voice-style'],
      withText: Boolean(flags['with-text']),
      fallbackToText: Boolean(flags.async),
    });
    const v = res.voice;
    console.log(
      `replied_voice channel=${channel} agent=${agent} msg_id=${res.msg_ids[0] || ''} tier=${v.tier} provider=${v.provider}${v.model ? ` model=${v.model}` : ''} voice=${v.voice} dur=${v.duration_secs}s chars=${v.spoken_chars}${v.fallback_reason ? ` fallback=${v.fallback_reason}` : ''}${res.reacted ? ` reacted=${res.reacted}` : ''}`
    );
    return 0;
  }
  const res = await adapter.send({
    config,
    store,
    agent,
    channelId: flags['channel-id'] || '',
    body,
    replyTo: flags['reply-to'] || '',
    react: flags.react || '',
    components,
    ...(flags['api-base'] ? { apiBase: flags['api-base'] } : {}),
    plain: !flags.embed,
    title: flags.title || '',
    attachments,
    mentions,
  });
  if (flags.json) console.log(JSON.stringify(res));
  else console.log(
    `replied channel=${channel} agent=${agent} msg_id=${res.msg_ids[0] || ''} chunks=${res.msg_ids.length}${res.reacted ? ` reacted=${res.reacted}` : ''}`
  );
  return 0;
}

export async function cmdTestPush(positionals, flags) {
  const agentId = positionals[0] || flags.agent || '';
  if (!agentId) {
    console.error('test-push requires <agent_id>');
    return 2;
  }
  const config = loadConfig(flags.config);
  const agentCfg = config.agents?.[agentId];
  if (!agentCfg) {
    console.error(`agent not found in config: ${agentId}`);
    return 2;
  }
  const runtime = getRuntimeAdapter(agentCfg.runtime || 'wait-queue');
  if (runtime.mode !== 'push') {
    console.error(`agent "${agentId}" uses runtime="${agentCfg.runtime || 'wait-queue'}" (${runtime.mode}); test-push only supports headless push runtimes`);
    return 2;
  }

  const attachments = [];
  const meta = {};
  if (flags['voice-file']) {
    const voicePath = path.resolve(expandPath(String(flags['voice-file'])));
    if (!fs.existsSync(voicePath)) {
      console.error(`voice file not found: ${flags['voice-file']} (resolved: ${voicePath})`);
      return 2;
    }
    attachments.push(voicePath);
    meta.input_mode = 'voice';
  }

  const body =
    flags.body !== undefined
      ? String(flags.body)
      : meta.input_mode === 'voice'
        ? `[voice probe: ${attachments[0]}]`
        : 'Health check: reply briefly confirming your workspace rules and active boundaries.';

  const env = createEnvelope({
    channel: 'discord:#test-push',
    source_type: 'human',
    sender: { id: 'test-probe', name: 'Test Probe', role: 'owner' },
    target: agentId,
    kind: 'request',
    content: body,
    attachments,
    meta,
  });

  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  let capturedReply = null;
  await runtime.deliver(agentId, agentCfg, env, store, {
    awaitCompletion: true,
    onReply: async (payload) => {
      capturedReply = payload;
    },
  });

  const status = runtime.getStatus(agentId, agentCfg, store);
  const state = store.readListenerState(agentId) || {};
  const result = {
    ok: status.consecutive_failures === 0,
    agent: agentId,
    runtime: runtime.name,
    duration_ms: status.last_duration_ms ?? null,
    session_id: state.session_id || capturedReply?.sessionId || '',
    auto_reply_captured: Boolean(capturedReply?.replyText),
    reply_text: capturedReply?.replyText || '',
    status,
  };

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const preview = result.reply_text ? result.reply_text.replace(/\s+/g, ' ').slice(0, 120) : '(none)';
  console.log(
    `test_push ok agent=${agentId} runtime=${runtime.name} dur=${result.duration_ms ?? '-'}ms session_id=${result.session_id || '-'} reply_chars=${result.reply_text.length}`
  );
  console.log(`preview: ${preview}`);
  return 0;
}

export async function cmdDoctor(flags) {
  const cfgPath = resolveConfigPath(flags.config);
  const config = loadConfig(cfgPath);
  const result = await runDoctor({
    config,
    configPath: cfgPath,
    repoRoot: REPO_ROOT,
    ...(flags['api-base'] ? { apiBase: String(flags['api-base']) } : {}),
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  const icon = (s) => (s === 'ok' ? '✔' : s === 'warn' ? '⚠' : '✖');
  for (const c of result.checks) {
    console.log(`${icon(c.status)} [${c.category}] ${c.id}: ${c.detail}`);
  }
  console.log(
    `\ndoctor summary: ok=${result.summary.ok} warn=${result.summary.warn} fail=${result.summary.fail}`
  );
  return result.ok ? 0 : 1;
}

export async function cmdQuota(flags) {
  if (flags['timeout-ms'] !== undefined && !/^[1-9]\d*$/.test(String(flags['timeout-ms']))) {
    console.error(`error: --timeout-ms must be a positive integer (got: ${flags['timeout-ms']})`);
    return 2;
  }
  const timeoutMs = flags['timeout-ms'] !== undefined ? Number(flags['timeout-ms']) : undefined;
  let cfgQuota = {};
  let cfg = {};
  const explicitCfg = flags.config;
  const candidateCfg = resolveConfigPath(explicitCfg);
  if (explicitCfg || fs.existsSync(candidateCfg)) {
    cfg = loadConfig(explicitCfg);
    cfgQuota = cfg.quota || {};
  }
  const quotaBins = resolveQuotaBins(cfg);
  const effectiveTimeout = timeoutMs ?? (cfgQuota.command_timeout_ms !== undefined ? Number(cfgQuota.command_timeout_ms) : undefined);
  let report;
  try {
    report = await collectQuota({
      engines: flags.engine,
      ...quotaBins,
      cacheFiles: cfgQuota.cache_files,
      ...(cfgQuota.cache_max_age_seconds !== undefined ? { cacheMaxAgeSeconds: cfgQuota.cache_max_age_seconds } : {}),
      ...(effectiveTimeout !== undefined ? { timeoutMs: effectiveTimeout } : {}),
    });
  } catch (err) {
    console.error(`agent-relay quota: ${err.message}`);
    return 2;
  }
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatQuotaHuman(report));
  }
  return 0;
}
