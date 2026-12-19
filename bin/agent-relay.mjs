#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  cmdPreselect,
  cmdDirectory,
  cmdDoctor,
  cmdInit,
  cmdInstallSkill,
  cmdQuota,
  cmdRegister,
  cmdReply,
  cmdSend,
  cmdStats,
  cmdStatus,
  cmdTestPush,
  cmdUnregister,
  cmdWait,
} from '../src/cli/commands.mjs';
import { cmdClones } from '../src/cli/clones.mjs';
import { cmdDaemon } from '../src/cli/daemon.mjs';
import { cmdDiscord } from '../src/cli/discord.mjs';
import { FlagParseError, parseFlags, usage } from '../src/cli/flags.mjs';
import { formatInboundBatch } from '../src/core/envelope.mjs';

const NETWORK_SUBCOMMANDS = new Set(['daemon', 'reply', 'discord', 'test-push', 'doctor', 'quota', 'usage']);

async function ensureEnvProxyForNetwork(sub, flags, positionals) {
  if (sub === 'daemon' && positionals?.[0] === 'reload') return;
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
      process.on('SIGUSR1', forward);
      child.once('exit', (code, signal) => {
        process.off('SIGINT', forward);
        process.off('SIGTERM', forward);
        process.off('SIGUSR1', forward);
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
  await ensureEnvProxyForNetwork(sub, flags, positionals);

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
  if (sub === 'daemon') return cmdDaemon(positionals, flags);
  if (sub === 'wait') return cmdWait(positionals, flags);
  if (sub === 'clones' && positionals[0] === 'preselect') return cmdPreselect(flags);
  if (sub === 'clones') return cmdClones(positionals, flags);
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
