import fs from 'node:fs';
import { expandPath } from '../core/config.mjs';
import { RelayStateStore } from '../core/state.mjs';

export const BOOLEAN_FLAGS = new Set([
  'all',
  'allow-high-cost',
  'preselected',
  'ray-thread-stdin',
  'empty',
  'force',
  'json',
  'replace',
  'drain',
  'detached',
  'dry-run',
  'allow-cold-start',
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
  'prune-queue',
  'clear',
  'clear-global',
  'no-sla',
  'help',
]);

export class FlagParseError extends Error {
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

export function parseFlags(argv) {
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

export function collectListFlag(flags, ...keys) {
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

export function resolveBodyInput(flags) {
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

export function makeStore(config, opts = {}) {
  return new RelayStateStore({
    stateDir: config.state_dir,
    attachmentDir: config.attachment_dir,
    attachmentRetentionDays: config.defaults.attachment_retention_days,
    quietStdout: Boolean(opts.quietStdout),
  });
}

export function usage() {
  console.log(`agent-relay — Zero-dependency live-session relay bus

Usage:
  agent-relay init [--empty] [--force] [--config <path>]
  agent-relay install-skill [--target antigravity|agents|codex] [--dir <path>] [--force]
  agent-relay status [--json] [--config <path>]
  agent-relay stats [--days <n>] [--stale-thread-days <n>] [--json] [--config <path>]
  agent-relay doctor [--json] [--config <path>]
  agent-relay quota [--json] [--engine agy,codex,grok] [--timeout-ms <ms>] [--config <path>]  (alias: usage)
  agent-relay directory [query] [--json] [--config <path>]
  agent-relay register --id <id> --name "<name>" [--project "<p>"] [--scope "<s>"] [--aliases "a,b"] [--runtime wait-queue|agy-cli|grok-cli|codex-queue|codex-exec] [--link "<uri>"] [--conversation-id "<id>"]
  agent-relay unregister --id <id> [--prune-queue] [--config <path>]
  agent-relay daemon release --repo <dir> [--candidate <ref>] [--target-branch <branch>] [--config <path>]
    [--backup-dir <dir>] [--allow-config-patch <json_file>] [--wait-pid <pid> ...] [--wait-timeout <sec>]
    [--timeout <sec>] [--respawn-timeout <sec>] [--verify-cmd <cmd>] [--allow-cold-start] [--detached] [--dry-run] [--json]
    Target must be checked out. Patch recursively merges objects, replacing arrays and scalar values.
    Internal runner only: daemon release --internal-run <job_file>
  agent-relay daemon [--replace] [--quiet] [--config <path>]
  agent-relay daemon reload --drain [--timeout <sec>] [--json] [--config <path>]
  agent-relay wait <agent_id> [--replace] [--config <path>]
  agent-relay clones preselect [--owner <id>] [--channel-id <cid>] [--thread-id <tid>] [--engine <id|family>] [--model <m>] [--effort <e>] [--text <first_msg>] [--cwd <dir>] [--allow-high-cost] [--json] [--config <path>]
  agent-relay clones list [--owner <id>] [--status <st>] [--all] [--json] [--config <path>]
  agent-relay clones resolve <target> [--from <actor>] [--owner <id>] [--json] [--config <path>]
  agent-relay clones register --owner <id> [--slug <slug>] --runtime-agent <id> [--name <name>] [--thread-id <tid>] [--channel-id <cid>] [--parent-channel-id <cid>] [--cwd <dir>] [--worktree-repo <dir>] [--worktree-path <dir>] [--status <st>] [--trust-domain <domain>] [--allow-peer-to <csv>] [--deny-peer-to <csv>] [--json] [--config <path>]
  agent-relay clones update --id <clone_id> [--name <name>] [--runtime-agent <id>] [--cwd <dir>] [--worktree-repo <dir>] [--worktree-path <dir>] [--status <st>] [--trust-domain <domain>] [--allow-peer-to <csv>] [--deny-peer-to <csv>] [--json] [--config <path>]
  agent-relay clones switch --id <clone_id> --to-runtime <agent> [--mode summary|fresh] [--handoff <path>] [--json] [--config <path>]
  agent-relay clones archive --id <clone_id> [--json] [--config <path>]
  agent-relay discord create-thread --name <title> (--agent <parent> | --channel-id <cid>) [--bind <agent>] [--preselected] [--model <id>] [--effort <level>] [--orchestrator-planner <id>] [--allow-high-cost] [--slug <slug>] [--owner <id>] [--cwd <dir>] [--trust-domain <domain>] [--token-ref <ref>] [--private | --from-message <id>] [--auto-archive-minutes 60|1440|4320|10080] [--starter <text>] [--api-base <url>] [--json] [--config <path>]
  agent-relay discord prompt-create-thread --name <title> (--agent <parent> | --channel-id <cid>) [--cwd <dir>] [--slug <slug>] [--owner <id>] [--engine <id|family>] [--model <id>] [--effort <level>] [--orchestrator-planner <id>] [--trust-domain <domain>] [--token-ref <ref>] [--private] [--auto-archive-minutes 60|1440|4320|10080] [--starter <text>] [--reason <text>] [--ray-thread-stdin] [--api-base <url>] [--json] [--config <path>]
  agent-relay send [--from <actor>] --to <actor> (--body <text|-> | --body-file <path|-> | --stdin) [--kind request|reply|notify] [--sla <sec>|--no-sla] [--thread <id>] [--hop <n>] [--max-hops <n>] [--attach <path>] [--model <m>] [--reasoning-effort <e>] [--service-tier <t>] [--cwd <dir>] [--add-dir <dir>] [--sandbox <mode>] [--worktree] [--ephemeral] [--timeout-ms <ms>] [--config <path>]
  agent-relay reply --channel discord --agent <agent> (--body <text|-> | --body-file <path|-> | --stdin) [--channel-id <id>] [--reply-to <msg_id>] [--react <emoji>] [--mention <user_id_or_alias>] [--attach <path>] [--buttons <alert|confirm> | --buttons-json <json>] [--embed] [--title "<t>"] [--voice] [--voice-mode auto|premium|free] [--voice-model <model>] [--voice-name <id>] [--voice-style "<cue>"] [--with-text] [--async] [--config <path>] [--json]
  agent-relay test-push <agent_id> [--body "<text>"] [--voice-file <path>] [--json] [--config <path>]
  agent-relay discord send --agent <agent> --body <text|-> [same options as reply --channel discord]
  agent-relay discord <guilds|channels|create-channel|grant-channel|create-thread|prompt-create-thread|archive-thread|sync-commands> [--guild <id>] [--agent <id>] [--token-ref <ref>] [--name "<name>"] [--category "<name_or_id>"] [--parent-id <id>] [--channel-id <id>] [--thread-id <id>] [--bind <agent>] [--starter "<msg>"] [--from-message <id>] [--auto-archive-minutes 60|1440|4320|10080] [--summary "<msg>"] [--lock] [--unbind|--keep-binding] [--commands quota,status,task,switch,flow] [--clear] [--clear-global] [--private] [--allow-user <id_or_alias>] [--allow-role <id>] [--topic "<text>"] [--json]
    /quota /status /task /switch /flow 均无参数，中文卡片仅自己可见。
    /flow 仅限协调员 Bot 的 Owner。Owner 可在任务线程内点选切换引擎，/task 仅支持只读查看。
  agent-relay format-stdin
`);
}
