#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG_PATH, expandPath, loadConfig, resolveConfigPath, updateConfigFile } from '../src/core/config.mjs';
import { createEnvelope, formatInboundBatch } from '../src/core/envelope.mjs';
import { isAgentRelayProcess, terminateAndWait } from '../src/core/proc.mjs';
import { RelayStateStore } from '../src/core/state.mjs';
import { runDoctor } from '../src/core/doctor.mjs';
import { collectStatsReport, formatStatsHuman } from '../src/core/metrics.mjs';
import { collectQuota, formatQuotaHuman } from '../src/core/quota.mjs';
import { collectStatusSummary, safeRuntimeStatus } from '../src/core/status.mjs';
import { buildDropAlertBody, buildPushFailureAlertBody, ListenerDropWatchdog, runNotifyCommand } from '../src/core/watchdog.mjs';
import { resolveAllDiscordBindings } from '../src/adapters/channel/discord.mjs';
import { createChannelAdapter, hasChannelAdapter } from '../src/adapters/channel/registry.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../src/adapters/runtime/registry.mjs';
import { formatPushErrorBody } from '../src/adapters/runtime/push-runner.mjs';
import { runWaitLoop } from '../src/adapters/runtime/wait-queue.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const BOOLEAN_FLAGS = new Set([
  'empty',
  'force',
  'json',
  'replace',
  'quiet',
  'embed',
  'private',
  'stdin',
  'voice',
  'with-text',
  'async',
  'worktree',
  'ephemeral',
  'lock',
  'unbind',
  'keep-binding',
  'clear',
  'help',
]);

class FlagParseError extends Error {
  constructor(message) {
    super(message);
    this.code = 'ERR_FLAG_PARSE';
  }
}

function setFlagValue(flags, key, val) {
  if (flags[key] !== undefined) {
    flags[key] = Array.isArray(flags[key]) ? [...flags[key], val] : [flags[key], val];
  } else {
    flags[key] = val;
  }
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (tok.startsWith('--') && tok.length > 2) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx);
        const rawVal = tok.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          if (rawVal === 'true' || rawVal === '1') {
            flags[key] = true;
          } else if (rawVal === 'false' || rawVal === '0') {
            flags[key] = false;
          } else {
            throw new FlagParseError(`invalid boolean value for --${key}: ${rawVal}`);
          }
        } else {
          setFlagValue(flags, key, rawVal);
        }
        continue;
      }
      const key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        if (i + 1 >= argv.length) {
          throw new FlagParseError(`missing value for --${key}`);
        }
        setFlagValue(flags, key, argv[++i]);
      }
    } else {
      positionals.push(tok);
    }
  }
  return { flags, positionals };
}

function usage() {
  console.log(`agent-relay — Zero-dependency live-session relay bus

Usage:
  agent-relay init [--empty] [--force] [--config <path>]
  agent-relay install-skill [--target antigravity|agents|codex] [--dir <path>] [--force]
  agent-relay status [--json] [--config <path>]
  agent-relay stats [--days <n>] [--stale-thread-days <n>] [--json] [--config <path>]
  agent-relay doctor [--json] [--config <path>]
  agent-relay quota [--json] [--engine agy,codex,grok] [--timeout-ms <ms>] [--config <path>]  (alias: usage)
  agent-relay directory [query] [--config <path>]
  agent-relay register --id <id> --name "<name>" [--project "<p>"] [--scope "<s>"] [--aliases "a,b"] [--runtime wait-queue|agy-cli|grok-cli|codex-queue|codex-exec] [--link "<uri>"] [--conversation-id "<id>"]
  agent-relay unregister --id <id> [--config <path>]
  agent-relay daemon [--replace] [--quiet] [--config <path>]
  agent-relay wait <agent_id> [--replace] [--config <path>]
  agent-relay send --from <agent> --to <agent> (--body <text|-> | --body-file <path|-> | --stdin) [--kind request|reply|notify] [--thread <id>] [--hop <n>] [--attach <path>] [--model <m>] [--reasoning-effort <e>] [--service-tier <t>] [--cwd <dir>] [--add-dir <dir>] [--sandbox <mode>] [--worktree] [--ephemeral] [--timeout-ms <ms>]
  agent-relay reply --channel discord --agent <agent> (--body <text|-> | --body-file <path|-> | --stdin) [--channel-id <id>] [--reply-to <msg_id>] [--react <emoji>] [--mention <user_id_or_alias>] [--attach <path>] [--embed] [--title "<t>"] [--voice] [--voice-mode auto|premium|free] [--voice-model <model>] [--voice-name <id>] [--voice-style "<cue>"] [--with-text] [--async]
  agent-relay test-push <agent_id> [--body "<text>"] [--voice-file <path>] [--json] [--config <path>]
  agent-relay discord <guilds|channels|create-channel|grant-channel|create-thread|archive-thread|sync-commands> [--guild <id>] [--agent <id>] [--token-ref <ref>] [--name "<name>"] [--category "<name_or_id>"] [--parent-id <id>] [--channel-id <id>] [--thread-id <id>] [--bind <agent>] [--starter "<msg>"] [--from-message <id>] [--auto-archive-minutes 60|1440|4320|10080] [--summary "<msg>"] [--lock] [--unbind|--keep-binding] [--commands quota,status] [--clear] [--private] [--allow-user <id_or_alias>] [--allow-role <id>] [--topic "<text>"] [--json]
  agent-relay format-stdin
`);
}

async function cmdInit(flags) {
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

const SKILL_TARGETS = {
  antigravity: path.join(os.homedir(), '.gemini/config/skills/agent-relay'),
  agents: path.join(os.homedir(), '.agents/skills/agent-relay'),
  codex: path.join(os.homedir(), '.codex/skills/agent-relay'),
};

async function cmdInstallSkill(flags) {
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

function makeStore(config, opts = {}) {
  return new RelayStateStore({
    stateDir: config.state_dir,
    attachmentDir: config.attachment_dir,
    attachmentRetentionDays: config.defaults.attachment_retention_days,
    quietStdout: Boolean(opts.quietStdout),
  });
}

async function cmdDirectory(positionals, flags) {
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

  if (flags.json) {
    console.log(JSON.stringify({ agents: rows }, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    console.log(query ? `No agents matching "${query}".` : 'No agents registered.');
    return 0;
  }
  for (const r of rows) {
    const aliasStr = r.aliases.length ? ` | aliases=[${r.aliases.join(', ')}]` : '';
    const linkStr = r.link ? ` | link=${r.link}` : '';
    console.log(`- ${r.id} (${r.name}) [${r.status}] | project=${r.project} | scope=${r.scope}${aliasStr}${linkStr}`);
  }
  return 0;
}

async function cmdRegister(flags) {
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

async function cmdUnregister(flags) {
  const cfgPath = resolveConfigPath(flags.config);
  const id = String(flags.id || '').trim();
  if (!id) {
    console.error('usage: agent-relay unregister --id <agent_id> [--config <path>]');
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
  try {
    const cfgAfter = loadConfig(cfgPath);
    const cleanupStore = makeStore(cfgAfter, { quietStdout: true });
    await cleanupStore.removeDynamicBindings({ agent: id });
  } catch {}
  console.log(`unregistered agent=${id}`);
  return 0;
}

async function cmdStatus(flags) {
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

async function cmdStats(flags) {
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

async function cmdDaemon(flags) {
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

  return 0;
}

async function cmdWait(positionals, flags) {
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

function resolveBodyInput(flags) {
  if (flags.stdin || flags['body-file'] === '-' || flags.body === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  if (flags['body-file']) {
    return fs.readFileSync(expandPath(String(flags['body-file'])), 'utf8');
  }
  if (Array.isArray(flags.body)) {
    return String(flags.body[flags.body.length - 1] || '');
  }
  return String(flags.body || '');
}

async function cmdSend(flags) {
  const config = loadConfig(flags.config);
  const store = makeStore(config, { quietStdout: Boolean(flags.json) });
  const fromAgent = flags.from;
  const toAgent = flags.to;
  const body = resolveBodyInput(flags);

  if (!fromAgent || !toAgent || !body.trim()) {
    console.error('usage: agent-relay send --from <agent> --to <agent> (--body <text|-> | --body-file <path|-> | --stdin) [--kind request|reply|notify] [--thread <id>] [--hop <n>]');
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
  const res = await sendPeerMessage({
    config,
    store,
    fromAgent,
    toAgent,
    kind,
    body,
    threadId: flags.thread || '',
    hop: flags.hop !== undefined ? Number(flags.hop) : 0,
    maxHops: flags['max-hops'] !== undefined ? Number(flags['max-hops']) : 0,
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
    const fromCfg = config.agents?.[fromAgent];
    if ((fromCfg?.runtime || 'wait-queue') === 'wait-queue') {
      const senderSt = store.getListenerStatus(fromAgent);
      const hasLiveWait =
        senderSt.mode === 'listening' && Number.isInteger(senderSt.pid) && isAgentRelayProcess(senderSt.pid);
      if (!hasLiveWait) {
        console.log(
          `hint: sender=${fromAgent} has no active wait listener (mode=${senderSt.mode}); run 'agent-relay wait ${fromAgent}' to receive replies`
        );
      }
    }
  }
  return 0;
}

async function cmdReply(flags) {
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

  // Queue into the persistent daemon outbox so slow TTS/uploads never block a 2nd LLM turn
  // and never depend on an ephemeral sandbox/command proxy.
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
      console.log(`queued_async job=${jobId} via=daemon-outbox(pid=${daemonSt.pid}) channel=${channel} agent=${agent} voice=${Boolean(flags.voice)}`);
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
    plain: !flags.embed,
    title: flags.title || '',
    attachments,
    mentions,
  });
  console.log(
    `replied channel=${channel} agent=${agent} msg_id=${res.msg_ids[0] || ''} chunks=${res.msg_ids.length}${res.reacted ? ` reacted=${res.reacted}` : ''}`
  );
  return 0;
}

function collectListFlag(flags, ...keys) {
  const out = [];
  for (const key of keys) {
    const raw = flags[key];
    if (raw === undefined) continue;
    const arr = Array.isArray(raw) ? raw : [raw];
    for (const item of arr) {
      for (const part of String(item).split(',')) {
        const trimmed = part.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

function resolveDiscordChannelType(rawType) {
  if (rawType === undefined || rawType === '') return 0;
  const s = String(rawType).trim().toLowerCase();
  if (s === 'text') return 0;
  if (s === 'voice') return 2;
  if (s === 'category') return 4;
  if (/^\d+$/.test(s)) return Number(s);
  throw new Error(`Invalid Discord channel --type: ${rawType} (expected text, voice, category, or integer)`);
}

async function cmdDiscord(positionals, flags) {
  const [action, ...rest] = positionals;
  if (!action) {
    console.error(
      'discord requires an action: guilds, channels, create-channel, grant-channel, create-thread, archive-thread, or sync-commands'
    );
    return 2;
  }

  const cfgPath = flags.config || resolveConfigPath();
  const config =
    flags.config || fs.existsSync(cfgPath)
      ? loadConfig(cfgPath)
      : { users: {}, agents: {}, channels: { discord: { bindings: [] } } };
  const store = config.state_dir ? makeStore(config, { quietStdout: Boolean(flags.json) }) : null;
  const adapter = createChannelAdapter('discord');
  const common = {
    config,
    tokenRef: flags['token-ref'] || '',
    agent: flags.agent || '',
    ...(flags['api-base'] ? { apiBase: flags['api-base'] } : {}),
  };

  if (action === 'guilds') {
    const guilds = await adapter.listGuilds(common);
    if (flags.json) {
      console.log(JSON.stringify(guilds, null, 2));
      return 0;
    }
    if (!Array.isArray(guilds) || guilds.length === 0) {
      console.log('(no guilds)');
      return 0;
    }
    for (const g of guilds) {
      console.log(`${g.id}\t${g.name}`);
    }
    return 0;
  }

  if (action === 'channels') {
    const res = await adapter.listChannels({ ...common, guildId: flags.guild || '' });
    if (flags.json) {
      console.log(JSON.stringify({ guild_id: res.guildId, channels: res.channels }, null, 2));
      return 0;
    }
    const sorted = [...res.channels].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    console.log(`guild=${res.guildId} count=${sorted.length}`);
    for (const ch of sorted) {
      console.log(`${ch.id}\ttype=${ch.type}\tparent=${ch.parent_id || '-'}\t${ch.name}`);
    }
    return 0;
  }

  const resolveUsers = (items) =>
    items.map((u) => (/^\d+$/.test(u) ? u : config.users?.[u]?.discord_id ? String(config.users[u].discord_id) : u));

  if (action === 'create-channel') {
    const name = flags.name || rest[0] || '';
    if (!name) {
      console.error('discord create-channel requires --name <channel_name>');
      return 2;
    }
    const type = resolveDiscordChannelType(flags.type);
    const allowUsers = resolveUsers(collectListFlag(flags, 'allow-user', 'allow-users'));
    const allowRoles = collectListFlag(flags, 'allow-role', 'allow-roles');
    const res = await adapter.createChannel({
      ...common,
      guildId: flags.guild || '',
      name,
      type,
      parentId: flags['parent-id'] || '',
      category: flags.category || '',
      topic: flags.topic || '',
      isPrivate: Boolean(flags.private),
      allowUsers,
      allowRoles,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `${res.created ? 'created' : 'existing'} guild=${res.guildId} channel_id=${res.channel?.id || ''} name=${res.channel?.name || name} type=${res.channel?.type ?? type} parent=${res.channel?.parent_id || '-'} private=${Boolean(flags.private)} overwrites=${res.overwrites.length}`
    );
    if (res.dropped_overwrites?.length > 0) {
      const droppedList = res.dropped_overwrites.map((d) => `${d.type === 0 ? 'role' : 'user'}:${d.id}`).join(', ');
      console.error(
        `warning: Discord silently dropped permission overwrites for [${droppedList}] (member/role may not be in the guild yet); run "agent-relay discord grant-channel --channel-id ${res.channel?.id || ''} --allow-user <id>" after they join.`
      );
    }
    return 0;
  }

  if (action === 'grant-channel') {
    const channelId = flags['channel-id'] || rest[0] || '';
    if (!channelId) {
      console.error('discord grant-channel requires --channel-id <id>');
      return 2;
    }
    const allowUsers = resolveUsers(collectListFlag(flags, 'allow-user', 'allow-users'));
    const allowRoles = collectListFlag(flags, 'allow-role', 'allow-roles');
    if (allowUsers.length === 0 && allowRoles.length === 0) {
      console.error('discord grant-channel requires at least one --allow-user or --allow-role');
      return 2;
    }
    const res = await adapter.grantChannelAccess({
      ...common,
      guildId: flags.guild || '',
      channelId,
      allowUsers,
      allowRoles,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(`granted channel_id=${res.channelId} updates=${res.updated.length}`);
    return 0;
  }

  if (action === 'create-thread') {
    const name = flags.name || rest[0] || '';
    if (!name) {
      console.error('discord create-thread requires --name <thread_title>');
      return 2;
    }
    const res = await adapter.createThread({
      ...common,
      store,
      channelId: flags['channel-id'] || '',
      name,
      bindAgent: flags.bind || '',
      isPrivate: Boolean(flags.private),
      autoArchiveMinutes: flags['auto-archive-minutes'] !== undefined ? Number(flags['auto-archive-minutes']) : 1440,
      starter: flags.starter || '',
      fromMessageId: flags['from-message'] || '',
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `created_thread thread_id=${res.thread?.id || ''} parent=${res.parent_channel_id} name=${res.thread?.name || name} private=${Boolean(flags.private)}${res.binding ? ` bound=${res.binding.agent}` : ''}`
    );
    return 0;
  }

  if (action === 'archive-thread') {
    const threadId = flags['thread-id'] || flags['channel-id'] || rest[0] || '';
    if (!threadId) {
      console.error('discord archive-thread requires --thread-id <id>');
      return 2;
    }
    const shouldUnbind = Boolean(flags.unbind) || !Boolean(flags['keep-binding']);
    const res = await adapter.archiveThread({
      ...common,
      store,
      threadId,
      summary: flags.summary || '',
      lock: Boolean(flags.lock),
      unbind: shouldUnbind,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `archived_thread thread_id=${res.thread_id} archived=${res.archived} locked=${res.locked} unbound=${res.unbound_agents.join(',') || '-'}`
    );
    return 0;
  }

  if (action === 'sync-commands') {
    const commands = collectListFlag(flags, 'commands', 'command');
    const res = await adapter.syncCommands({
      ...common,
      guildId: flags.guild || '',
      commands: commands.length > 0 ? commands : undefined,
      clear: Boolean(flags.clear),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    const names = res.commands.map((c) => `/${c.name}`).join(',');
    console.log(
      `synced_commands app=${res.application_id} guild=${res.guild_id} cleared=${res.cleared} commands=${names || 'none'}`
    );
    return 0;
  }

  console.error(
    `unknown discord action: ${action} (expected guilds, channels, create-channel, grant-channel, create-thread, archive-thread, or sync-commands)`
  );
  return 2;
}

async function cmdTestPush(positionals, flags) {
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

async function cmdDoctor(flags) {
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

const NETWORK_SUBCOMMANDS = new Set(['daemon', 'reply', 'discord', 'test-push', 'doctor', 'quota', 'usage']);

async function cmdQuota(flags) {
  if (flags['timeout-ms'] !== undefined && !/^[1-9]\d*$/.test(String(flags['timeout-ms']))) {
    console.error(`error: --timeout-ms must be a positive integer (got: ${flags['timeout-ms']})`);
    return 2;
  }
  const timeoutMs = flags['timeout-ms'] !== undefined ? Number(flags['timeout-ms']) : undefined;
  let cfgQuota = {};
  const explicitCfg = flags.config;
  const candidateCfg = resolveConfigPath(explicitCfg);
  if (explicitCfg || fs.existsSync(candidateCfg)) {
    const cfg = loadConfig(explicitCfg);
    cfgQuota = cfg.quota || {};
  }
  let report;
  try {
    report = await collectQuota({
      engines: flags.engine,
      cacheFiles: cfgQuota.cache_files,
      ...(cfgQuota.cache_max_age_seconds !== undefined ? { cacheMaxAgeSeconds: cfgQuota.cache_max_age_seconds } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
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

async function ensureEnvProxyForNetwork(sub, flags) {
  if (!NETWORK_SUBCOMMANDS.has(sub)) return;
  if (sub === 'reply' && flags.async) return;
  if (flags['api-base'] && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(String(flags['api-base']))) {
    return;
  }
  if (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy')) return;
  const hasProxy = Boolean(
    process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy
  );
  if (!hasProxy) return;

  const env = { ...process.env, NODE_USE_ENV_PROXY: '1' };
  if (sub === 'daemon') {
    await new Promise((resolve) => {
      const child = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
      const forward = (sig) => {
        try { child.kill(sig); } catch {}
      };
      process.on('SIGINT', forward);
      process.on('SIGTERM', forward);
      child.once('exit', (code, signal) => {
        process.off('SIGINT', forward);
        process.off('SIGTERM', forward);
        if (typeof code === 'number') {
          process.exit(code);
        }
        process.exit(signal === 'SIGINT' ? 130 : 0);
        resolve();
      });
    });
    return;
  }

  const res = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
  process.exit(res.status ?? 1);
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '-h' || sub === '--help') {
    usage();
    return 0;
  }
  let flags;
  let positionals;
  try {
    ({ flags, positionals } = parseFlags(rest));
  } catch (err) {
    if (err && err.code === 'ERR_FLAG_PARSE') {
      console.error(`agent-relay: ${err.message}`);
      return 2;
    }
    throw err;
  }
  if (flags.help) {
    usage();
    return 0;
  }
  await ensureEnvProxyForNetwork(sub, flags);

  if (sub === 'format-stdin') {
    const raw = fs.readFileSync(0, 'utf8');
    const items = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    console.log(formatInboundBatch(items));
    return 0;
  }
  if (sub === 'init') return cmdInit(flags);
  if (sub === 'install-skill') return cmdInstallSkill(flags);
  if (sub === 'status') return cmdStatus(flags);
  if (sub === 'stats') return cmdStats(flags);
  if (sub === 'directory' || sub === 'who' || sub === 'ls') return cmdDirectory(positionals, flags);
  if (sub === 'register') return cmdRegister(flags);
  if (sub === 'unregister') return cmdUnregister(flags);
  if (sub === 'daemon') return cmdDaemon(flags);
  if (sub === 'wait') return cmdWait(positionals, flags);
  if (sub === 'send') return cmdSend(flags);
  if (sub === 'reply') return cmdReply(flags);
  if (sub === 'test-push') return cmdTestPush(positionals, flags);
  if (sub === 'doctor') return cmdDoctor(flags);
  if (sub === 'quota' || sub === 'usage') return cmdQuota(flags);
  if (sub === 'discord') return cmdDiscord(positionals, flags);

  console.error(`unknown subcommand: ${sub}`);
  usage();
  return 2;
}

main()
  .then((code) => {
    if (typeof code === 'number' && code !== 0) process.exit(code);
  })
  .catch((err) => {
    const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
    console.error(`agent-relay error: ${err.message}${cause}`);
    process.exit(1);
  });
