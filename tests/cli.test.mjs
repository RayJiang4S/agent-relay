import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildPrivateChannelOverwrites,
  computeChannelPermissions,
  DISCORD_PERM_ADMIN,
  DISCORD_PERM_MEMBER_DEFAULT,
  DISCORD_PERM_SEND_VOICE,
  DISCORD_PERM_VIEW_CHANNEL,
  DiscordChannelAdapter,
  extractReplyContext,
  groupBindingsByToken,
  missingChannelPermissions,
  resolveMentionUserIds,
  splitPlainChunks,
} from '../src/adapters/channel/discord.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter, listChannelAdapters } from '../src/adapters/channel/registry.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../src/adapters/runtime/registry.mjs';
import { extractPushResult } from '../src/adapters/runtime/push-runner.mjs';
import {
  computeDiscordWaveform,
  probeDurationSeconds,
  sanitizeTextForSpeech,
  transcodeToDiscordOpus,
} from '../src/adapters/voice/audio-utils.mjs';
import { DualTierVoiceRouter, resolveEffectiveVoiceConfig } from '../src/adapters/voice/router.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { createEnvelope, formatInboundBatch } from '../src/core/envelope.mjs';
import {
  authorizeHumanSender,
  authorizePeerSend,
  isVoiceMessage,
  shouldAcceptChannelMessage,
} from '../src/core/policy.mjs';
import { resolveSecret } from '../src/core/secrets.mjs';
import { RelayStateStore } from '../src/core/state.mjs';
import { ListenerDropWatchdog, runNotifyCommand } from '../src/core/watchdog.mjs';
import { pollUntil } from './helpers.mjs';

test('CLI register + directory supports cross-project discovery by alias/scope', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-cli-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--config', cfgPath], { encoding: 'utf8' });
    execFileSync(
      process.execPath,
      [
        cli, 'register', '--config', cfgPath,
        '--id', 'travel',
        '--name', 'Travel Planner',
        '--project', 'personal',
        '--scope', 'Flights, visas, and trip itineraries',
        '--aliases', 'trips,flights',
      ],
      { encoding: 'utf8' }
    );
    const out = execFileSync(process.execPath, [cli, 'directory', 'visas', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(out, /travel \(Travel Planner\)/);
    assert.match(out, /aliases=\[trips, flights\]/);
    const jsonOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'directory', 'flights', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(jsonOut.agents.length, 1);
    assert.equal(jsonOut.agents[0].id, 'travel');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI init --empty creates clean agent registry and supports register + unregister', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-empty-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    const initOut = execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(initOut, /install-skill/);
    assert.match(initOut, /recipes\.md/);
    assert.equal(fs.existsSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/agent-relay/references/recipes.md')), true);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(parsed.agents, {});
    assert.deepEqual(parsed.users, {});
    assert.equal(parsed.channels.discord.enabled, false);
    assert.deepEqual(parsed.channels.discord.bindings, []);
    assert.equal(parsed.watchdog.enabled, false);
    assert.equal(parsed.voice.enabled, false);

    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'alpha', '--name', 'Alpha', '--project', 'p1', '--scope', 'Testing'],
      { encoding: 'utf8' }
    );
    const dirAfterReg = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(dirAfterReg.agents.length, 1);
    assert.equal(dirAfterReg.agents[0].id, 'alpha');

    execFileSync(process.execPath, [cli, 'unregister', '--config', cfgPath, '--id', 'alpha'], { encoding: 'utf8' });
    const dirAfterUnreg = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(dirAfterUnreg.agents.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI install-skill creates idempotent symlink to skills/agent-relay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-skill-'));
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  const expectedSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/agent-relay');
  try {
    execFileSync(process.execPath, [cli, 'install-skill', '--dir', tmp], { encoding: 'utf8' });
    const dest = path.join(tmp, 'agent-relay');
    assert.equal(fs.lstatSync(dest).isSymbolicLink(), true);
    assert.equal(path.resolve(tmp, fs.readlinkSync(dest)), expectedSrc);
    assert.equal(fs.existsSync(path.join(dest, 'SKILL.md')), true);

    // Second invocation without --force succeeds idempotently
    const out = execFileSync(process.execPath, [cli, 'install-skill', '--dir', tmp], { encoding: 'utf8' });
    assert.match(out, /already installed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wait-queue rejects duplicate listener by default and supersedes cleanly with --replace', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wait-dup-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    defaults: { debounce_ms: 50, max_debounce_ms: 100 },
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for condition');
  };

  let p1 = null;
  let p3 = null;
  try {
    p1 = spawn(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitUntil(() => store.getListenerStatus('alpha').mode === 'listening');
    const pid1 = store.getListenerStatus('alpha').pid;
    assert.equal(pid1, p1.pid);

    // Duplicate wait without --replace fails fast and keeps original PID intact
    const dup = spawnSync(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { encoding: 'utf8', timeout: 4000 });
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /already listening/);
    assert.equal(store.getListenerStatus('alpha').pid, pid1);

    // --replace terminates original listener and takes over
    let p1Exited = false;
    p1.once('exit', () => { p1Exited = true; });
    p3 = spawn(process.execPath, [cli, 'wait', 'alpha', '--replace', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let p3Out = '';
    p3.stdout.on('data', (c) => { p3Out += String(c); });
    await waitUntil(() => p1Exited && store.getListenerStatus('alpha').pid === p3.pid);

    // Enqueued message goes to the replacing listener cleanly
    let p3Code = null;
    p3.once('exit', (code) => { p3Code = code; });
    store.enqueue('alpha', createEnvelope({ channel: 'peer:chief->alpha', source_type: 'agent', sender: { id: 'chief', name: 'Chief', role: 'agent' }, target: 'alpha', content: 'hello-replaced' }));
    await waitUntil(() => p3Code === 0);
    assert.match(p3Out, /hello-replaced/);
  } finally {
    for (const child of [p1, p3]) {
      if (child && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI parseFlags preserves --body starting with "--", handles boolean flags before positionals, and rejects missing flag values', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-flags-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        ops: { name: 'Ops', runtime: 'wait-queue' },
        alpha: { name: 'Alpha', runtime: 'wait-queue' },
      },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const r1 = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body', '---\nStatus update'],
      { encoding: 'utf8' }
    );
    assert.equal(r1.status, 0);

    const r2 = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body=--leading-flag'],
      { encoding: 'utf8' }
    );
    assert.equal(r2.status, 0);

    const items = store.drain('ops');
    assert.equal(items.length, 2);
    assert.equal(items[0].content, '---\nStatus update');
    assert.equal(items[1].content, '--leading-flag');

    // Boolean flag before positional argument does not swallow the positional query
    const dir = JSON.parse(
      execFileSync(process.execPath, [cli, 'directory', '--json', 'alpha', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(dir.agents.length, 1);
    assert.equal(dir.agents[0].id, 'alpha');

    // Value flag with no following argument exits cleanly with code 2
    const missing = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body'],
      { encoding: 'utf8' }
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /missing value for --body/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wait-queue flushes large piped batches (>128KB) completely without stdout truncation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-pipe-flush-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    defaults: { debounce_ms: 25, max_debounce_ms: 50 },
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
  const bigBody = `START_MARKER\n${'A'.repeat(160 * 1024)}\nEND_MARKER`;
  store.enqueue('alpha', createEnvelope({
    channel: 'peer:chief->alpha',
    source_type: 'agent',
    sender: { id: 'chief', name: 'Chief', role: 'agent' },
    target: 'alpha',
    content: bigBody,
  }));

  let child = null;
  try {
    child = spawn(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for large flush')), 5000);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exitCode, 0);
    const out = Buffer.concat(chunks).toString('utf8');
    assert.ok(out.length > 160 * 1024, `expected >160KB output, got ${out.length}`);
    assert.match(out, /START_MARKER/);
    assert.match(out, /END_MARKER/);
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon enforces single-instance guard, supersedes with --replace, and clears daemon.json on SIGTERM', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-daemon-guard-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
    channels: { discord: { enabled: false, bindings: [] } },
    watchdog: { enabled: false },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for daemon condition');
  };

  let d1 = null;
  let d2 = null;
  const childEnv = { ...process.env, NODE_USE_ENV_PROXY: '1' };
  try {
    d1 = spawn(process.execPath, [cli, 'daemon', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    await waitUntil(() => store.getDaemonStatus().alive);
    const pid1 = store.getDaemonStatus().pid;
    assert.equal(pid1, d1.pid);

    // Duplicate daemon without --replace fails fast
    const dup = spawnSync(process.execPath, [cli, 'daemon', '--config', cfgPath], { encoding: 'utf8', timeout: 4000, env: childEnv });
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /already running/);
    assert.equal(store.getDaemonStatus().pid, pid1);

    // --replace terminates original daemon and takes over
    let d1Exited = false;
    d1.once('exit', () => { d1Exited = true; });
    d2 = spawn(process.execPath, [cli, 'daemon', '--replace', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    await waitUntil(() => d1Exited && store.getDaemonStatus().pid === d2.pid);

    // SIGTERM cleans up daemon.json (pid: 0)
    let d2Code = null;
    d2.once('exit', (code) => { d2Code = code; });
    d2.kill('SIGTERM');
    await waitUntil(() => d2Code !== null);
    assert.equal(d2Code, 0);
    assert.equal(store.getDaemonStatus().alive, false);
  } finally {
    for (const child of [d1, d2]) {
      if (child && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI register rejects unsupported runtime adapter names', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reg-rt-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    const res = spawnSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'alpha', '--name', 'Alpha', '--runtime', 'nonexistent-rt'],
      { encoding: 'utf8' }
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /unsupported runtime/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI register and unregister serialize concurrent updates via lockfile without losing entries', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reg-lock-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    const runReg = (id) => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, 'register', '--config', cfgPath, '--id', id, '--name', `Agent ${id}`, '--project', 'mesh'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += String(c); });
      child.once('error', reject);
      child.once('exit', (code) => resolve({ id, code, stderr }));
    });
    const results = await Promise.all(ids.map(runReg));
    for (const r of results) {
      assert.equal(r.code, 0, `register ${r.id} failed: ${r.stderr}`);
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const id of ids) {
      assert.ok(parsed.agents[id], `missing agent ${id} after concurrent register`);
    }
    const leftovers = fs.readdirSync(tmp).filter((f) => f.includes('.lock') || f.includes('.tmp.'));
    assert.equal(leftovers.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI status --json returns structured agent, queue, and daemon telemetry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-status-json-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: {
        alpha: { name: 'Alpha', runtime: 'wait-queue' },
        beta: { name: 'Beta', runtime: 'wait-queue' },
      },
      channels: {
        discord: {
          enabled: true,
          bindings: [{ agent: 'alpha', channel_id: 'c1', bot_token_ref: 'env:DUMMY', enabled: true }],
        },
      },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.enqueue('alpha', createEnvelope({ channel: 'peer:beta->alpha', source_type: 'agent', sender: { id: 'beta', name: 'Beta', role: 'agent' }, target: 'alpha', content: 'ping' }));

    const out = JSON.parse(
      execFileSync(process.execPath, [cli, 'status', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(out.daemon.alive, false);
    assert.equal(out.agents.length, 2);
    const alpha = out.agents.find((a) => a.id === 'alpha');
    assert.equal(alpha.runtime, 'wait-queue');
    assert.equal(alpha.runtime_mode, 'pull');
    assert.equal(alpha.listener, 'offline');
    assert.equal(alpha.queued, 1);
    assert.equal(out.channels.discord.enabled, true);
    assert.equal(out.channels.discord.enabled_bindings, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI reply --async --attach resolves relative paths to absolute and fails fast on missing files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reply-att-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
      channels: { discord: { enabled: true, bindings: [{ agent: 'alpha', channel_id: 'c1', bot_token_ref: 'env:DUMMY' }] } },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });

    fs.writeFileSync(path.join(tmp, 'sample.txt'), 'ok');
    const ok = spawnSync(
      process.execPath,
      [cli, 'reply', '--config', cfgPath, '--channel', 'discord', '--agent', 'alpha', '--body', 'chart', '--attach', './sample.txt', '--async'],
      { cwd: tmp, encoding: 'utf8' }
    );
    assert.equal(ok.status, 0, ok.stderr);
    const claimed = store.claimOutboxJobs();
    assert.equal(claimed.length, 1);
    assert.equal(fs.realpathSync(claimed[0].job.attachments[0]), fs.realpathSync(path.join(tmp, 'sample.txt')));
    fs.unlinkSync(claimed[0].file);

    const missing = spawnSync(
      process.execPath,
      [cli, 'reply', '--config', cfgPath, '--channel', 'discord', '--agent', 'alpha', '--body', 'chart', '--attach', './missing.txt', '--async'],
      { cwd: tmp, encoding: 'utf8' }
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /attachment not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI reply --async --mention persists mentions into daemon outbox job', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reply-mention-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: { worker: { name: 'Worker' } },
        users: { 10001: { name: 'Owner', role: 'owner', allowed_agents: ['*'] } },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    const out = execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body', 'Ping alert', '--mention', 'owner,10002', '--async', '--config', cfgPath],
      { encoding: 'utf8' }
    );
    assert.match(out, /queued_async job=/);

    const claimed = store.claimOutboxJobs();
    assert.equal(claimed.length, 1);
    assert.deepEqual(claimed[0].job.mentions, ['owner', '10002']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI send and reply read literal backticks and $VARS from stdin via --body -, --body-file -, and --stdin', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stdin-body-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const bodyFile = path.join(tmp, 'msg.md');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  const literalMarkdown = 'App `portal-web` v`1.2.3` SHA `abc1234` cost $100 $(whoami)\nLine 2';
  fs.writeFileSync(bodyFile, literalMarkdown, 'utf8');

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          worker: { name: 'Worker', runtime: 'wait-queue' },
        },
        users: {},
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    execFileSync(
      process.execPath,
      [cliPath, 'send', '--from', 'chief', '--to', 'worker', '--body', '-', '--config', cfgPath],
      { input: literalMarkdown, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'send', '--from', 'chief', '--to', 'worker', '--stdin', '--config', cfgPath],
      { input: `${literalMarkdown}\n--stdin`, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body-file', '-', '--async', '--config', cfgPath],
      { input: literalMarkdown, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body-file', bodyFile, '--async', '--config', cfgPath],
      { encoding: 'utf8' }
    );

    const peerItems = store.drain('worker');
    assert.equal(peerItems.length, 2);
    assert.equal(peerItems[0].content, literalMarkdown);
    assert.equal(peerItems[1].content, `${literalMarkdown}\n--stdin`);

    const outboxJobs = store.claimOutboxJobs();
    assert.equal(outboxJobs.length, 2);
    assert.equal(outboxJobs[0].job.body, literalMarkdown);
    assert.equal(outboxJobs[1].job.body, literalMarkdown);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI doctor verifies Bot MESSAGE_CONTENT intent, 64-bit channel permissions, and fails cleanly when intent is missing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-doctor-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const prevTok = process.env.TEST_DOC_BOT_TOKEN;
  process.env.TEST_DOC_BOT_TOKEN = 'mock-doc-token';
  let appFlags = 1 << 18; // MESSAGE_CONTENT

  const allNeeded = String(DISCORD_PERM_MEMBER_DEFAULT);
  const server = http.createServer((req, res) => {
    if (req.url === '/users/@me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot1', username: 'doc-bot' }));
      return;
    }
    if (req.url === '/applications/@me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot1', flags: appFlags }));
      return;
    }
    if (req.url === '/channels/ch1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ch1',
          guild_id: 'g1',
          name: 'room-1',
          permission_overwrites: [{ id: 'bot1', type: 1, allow: allNeeded, deny: '0' }],
        })
      );
      return;
    }
    if (req.url === '/guilds/g1/roles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'g1', permissions: '0' }]));
      return;
    }
    if (req.url === '/guilds/g1/members/bot1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ user: { id: 'bot1' }, roles: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: { chief: { name: 'Chief', runtime: 'wait-queue' } },
        users: { u1: { name: 'Owner', role: 'owner', allowed_agents: ['*'] } },
        channels: {
          discord: {
            enabled: true,
            bindings: [{ agent: 'chief', channel_id: 'ch1', bot_token_ref: 'env:TEST_DOC_BOT_TOKEN', enabled: true }],
          },
        },
        voice: { enabled: false, mode: 'free' },
      })
    );

    const runCli = () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [cliPath, 'doctor', '--api-base', apiBase, '--config', cfgPath, '--json'],
          { encoding: 'utf8' },
          (err, stdout) => resolve({ code: err ? err.code || 1 : 0, json: JSON.parse(stdout) })
        );
      });

    const okRes = await runCli();
    assert.equal(okRes.code, 0);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.checks.find((c) => c.id === 'discord.intent.bot1').status, 'ok');
    assert.equal(okRes.json.checks.find((c) => c.id === 'discord.channel.chief').status, 'ok');

    appFlags = 0;
    const failRes = await runCli();
    assert.equal(failRes.code, 1);
    assert.equal(failRes.json.ok, false);
    assert.equal(failRes.json.checks.find((c) => c.id === 'discord.intent.bot1').status, 'fail');
  } finally {
    if (prevTok === undefined) delete process.env.TEST_DOC_BOT_TOKEN;
    else process.env.TEST_DOC_BOT_TOKEN = prevTok;
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor exits cleanly for local-bus-only configs without ffmpeg/daemon, and enforces fail when Discord voice lacks ffmpeg', async () => {
  const { runDoctor } = await import('../src/core/doctor.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-doc-local-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const skillDir = path.join(tmp, 'skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# stub\n');

    // Local-bus-only setup with legacy voice.enabled: true and missing ffmpeg/daemon
    const localCfg = {
      schema_version: 1,
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: { chief: { name: 'Chief', runtime: 'wait-queue' } },
      users: {},
      channels: { discord: { enabled: false, bindings: [] } },
      watchdog: { enabled: false },
      voice: { enabled: true, mode: 'free' },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(localCfg));

    const localDoc = await runDoctor({
      config: localCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(localDoc.ok, true);
    assert.equal(localDoc.checks.find((c) => c.id === 'daemon.status').status, 'ok');
    assert.match(localDoc.checks.find((c) => c.id === 'daemon.status').detail, /not required/);
    assert.equal(localDoc.checks.find((c) => c.id === 'voice.binaries').status, 'warn');

    // Discord enabled + voice enabled without ffmpeg must hard-fail
    const discordCfg = {
      ...localCfg,
      channels: { discord: { enabled: true, bindings: [] } },
    };
    const discordDoc = await runDoctor({
      config: discordCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(discordDoc.ok, false);
    assert.equal(discordDoc.checks.find((c) => c.id === 'daemon.status').status, 'warn');
    assert.equal(discordDoc.checks.find((c) => c.id === 'voice.binaries').status, 'fail');

    // Local push agent requires daemon so offline daemon warns
    const pushCfg = {
      ...localCfg,
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        worker: { name: 'Worker', runtime: 'codex-exec', runtime_options: { command: 'codex' } },
      },
      voice: { enabled: false },
    };
    const pushDoc = await runDoctor({
      config: pushCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(pushDoc.checks.find((c) => c.id === 'daemon.status').status, 'warn');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI register --link and --conversation-id persist optional session links and surface cleanly in directory', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-link-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });

    // Agent A: explicit custom deep link via --link
    const outA = execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-a', '--name', 'Lead A', '--project', 'app-a', '--link', 'vscode://workspace/session-1'],
      { encoding: 'utf8' }
    );
    assert.match(outA, /link=vscode:\/\/workspace\/session-1/);

    // Re-registering without --link preserves existing link
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-a', '--scope', 'Updated scope'],
      { encoding: 'utf8' }
    );

    // Agent B: --conversation-id auto-normalizes conversation:// link
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-b', '--name', 'Lead B', '--project', 'app-b', '--conversation-id', 'conv-uuid-42'],
      { encoding: 'utf8' }
    );

    // Agent C: no link registered
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-c', '--name', 'Lead C', '--project', 'app-c'],
      { encoding: 'utf8' }
    );

    // Agent D: manual config entry with only conversation_id
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    rawCfg.agents['lead-d'] = { name: 'Lead D', runtime: 'wait-queue', conversation_id: 'manual-uuid-99' };
    fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

    const textAll = execFileSync(process.execPath, [cli, 'directory', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(textAll, /lead-a \(Lead A\).*\| link=vscode:\/\/workspace\/session-1/);
    assert.match(textAll, /lead-b \(Lead B\).*\| link=conversation:\/\/conv-uuid-42/);
    assert.match(textAll, /lead-d \(Lead D\).*\| link=conversation:\/\/manual-uuid-99/);
    const lineC = textAll.split('\n').find((l) => l.includes('lead-c'));
    assert.equal(lineC.includes('link='), false);

    // Querying by conversation_id returns matching agent
    const qJson = JSON.parse(execFileSync(process.execPath, [cli, 'directory', 'conv-uuid-42', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(qJson.agents.length, 1);
    assert.equal(qJson.agents[0].id, 'lead-b');
    assert.equal(qJson.agents[0].conversation_id, 'conv-uuid-42');
    assert.equal(qJson.agents[0].link, 'conversation://conv-uuid-42');

    // Agent C omits link and conversation_id completely
    const allJson = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    const rowC = allJson.agents.find((a) => a.id === 'lead-c');
    assert.equal('link' in rowC, false);
    assert.equal('conversation_id' in rowC, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agent-relay send --kind request prints non-blocking hint only when wait-queue sender lacks active wait listener', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wait-hint-'));
  let waitChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const cli = path.resolve('bin/agent-relay.mjs');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          peer: { name: 'Peer', runtime: 'wait-queue' },
          worker: { name: 'Push Worker', runtime: 'codex-exec', runtime_options: { command: 'codex', cwd: tmp } },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const outOffline = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Hello peer'],
      { encoding: 'utf8' }
    );
    assert.match(outOffline, /sent_peer from=chief to=peer/);
    assert.match(outOffline, /hint: sender=chief has no active wait listener \(mode=offline\); run 'agent-relay wait chief'/);

    store.writeListenerState('chief', { pid: 0, busy_until: Date.now() + 60_000, updated_at: Date.now() });
    const outBusyGrace = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Second ask'],
      { encoding: 'utf8' }
    );
    assert.match(outBusyGrace, /hint: sender=chief has no active wait listener \(mode=busy_grace\)/);

    const outNotify = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'notify', '--body', 'FYI only'],
      { encoding: 'utf8' }
    );
    assert.doesNotMatch(outNotify, /hint:/);

    store.drain('peer');
    waitChild = spawn(process.execPath, [cli, 'wait', 'chief', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await pollUntil(() => store.getListenerStatus('chief').mode === 'listening');

    const outArmed = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Armed ask'],
      { encoding: 'utf8' }
    );
    assert.match(outArmed, /sent_peer from=chief to=peer/);
    assert.doesNotMatch(outArmed, /hint:/);
  } finally {
    if (waitChild && waitChild.exitCode === null) {
      waitChild.kill('SIGTERM');
      await new Promise((r) => waitChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI unregister stops active wait listener, prunes listener state and empty queue, clears stats staleness, and supports clean same-id re-registration', async () => {
  const { isPidAlive } = await import('../src/core/proc.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-unreg-clean-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  let waitChild = null;
  let reWaitChild = null;

  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    rawCfg.state_dir = stateDir;
    rawCfg.attachment_dir = path.join(tmp, 'att');
    fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

    execFileSync(process.execPath, [cli, 'register', '--config', cfgPath, '--id', 'chief', '--name', 'Chief'], { encoding: 'utf8' });
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'temp-worker', '--name', 'Temp Worker', '--project', 'ProjA', '--scope', 'Old scope', '--aliases', 'tw,old'],
      { encoding: 'utf8' }
    );

    const cfg = loadConfig(cfgPath);
    const store = new RelayStateStore({ stateDir: cfg.state_dir, attachmentDir: cfg.attachment_dir });

    waitChild = spawn(process.execPath, [cli, 'wait', 'temp-worker', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await pollUntil(() => store.getListenerStatus('temp-worker').mode === 'listening');
    const waitPid = waitChild.pid;
    assert.ok(isPidAlive(waitPid));

    await store.upsertDynamicBinding({
      channel_id: '8801',
      parent_channel_id: '1001',
      agent: 'temp-worker',
      bot_token_ref: 'env:MOCK',
      created_at: Date.now(),
    });
    assert.equal(store.readDynamicBindings().length, 1);
    assert.ok(fs.existsSync(store.listenerPath('temp-worker')));
    assert.ok(fs.existsSync(store.queuePath('temp-worker')));

    const unregOut = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, 'unregister', '--config', cfgPath, '--id', 'temp-worker'],
        { encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`${err.message}\n${stderr || ''}`));
          else resolve(stdout);
        }
      );
    });
    assert.match(unregOut, new RegExp(`unregistered agent=temp-worker stopped_pid=${waitPid} pruned_listener=true pruned_queue=true unbound_threads=1`));

    await pollUntil(() => !isPidAlive(waitPid), 3000);
    assert.equal(fs.existsSync(store.listenerPath('temp-worker')), false);
    assert.equal(fs.existsSync(store.queuePath('temp-worker')), false);
    assert.equal(store.readDynamicBindings().length, 0);

    const statsAfter = JSON.parse(
      execFileSync(process.execPath, [cli, 'stats', '--days', '7', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(statsAfter.hygiene.stale_listeners.length, 0);
    assert.equal(statsAfter.hygiene.stale_queues.length, 0);
    assert.equal(statsAfter.hygiene.stale_dynamic_threads.length, 0);

    // Re-registering the same ID should start cleanly without stale metadata or PID conflicts
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'temp-worker', '--name', 'Temp Worker V2', '--project', 'ProjB'],
      { encoding: 'utf8' }
    );
    const dirAfterReReg = JSON.parse(
      execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    const reRegEntry = dirAfterReReg.agents.find((a) => a.id === 'temp-worker');
    assert.ok(reRegEntry);
    assert.equal(reRegEntry.name, 'Temp Worker V2');
    assert.equal(reRegEntry.project, 'ProjB');
    assert.equal(reRegEntry.scope, '-');
    assert.deepEqual(reRegEntry.aliases, []);

    reWaitChild = spawn(process.execPath, [cli, 'wait', 'temp-worker', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let reStdout = '';
    reWaitChild.stdout.on('data', (d) => { reStdout += String(d); });
    await pollUntil(() => store.getListenerStatus('temp-worker').mode === 'listening');

    const sendOut = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'temp-worker', '--kind', 'notify', '--body', 'Fresh turn'],
      { encoding: 'utf8' }
    );
    assert.match(sendOut, /delivered=awake/);
    const exitCode = await new Promise((resolve) => {
      if (reWaitChild.exitCode !== null) return resolve(reWaitChild.exitCode);
      reWaitChild.once('exit', resolve);
    });
    assert.equal(exitCode, 0);
    assert.match(reStdout, /Fresh turn/);
  } finally {
    for (const child of [waitChild, reWaitChild]) {
      if (child && child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI unregister preserves non-empty queue with warning by default, deletes with --prune-queue, and refuses to kill unrelated PIDs', async () => {
  const { isPidAlive } = await import('../src/core/proc.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-unreg-queue-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  let unrelatedChild = null;

  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          'ephemeral-a': { name: 'Ephemeral A', runtime: 'wait-queue' },
          'ephemeral-b': { name: 'Ephemeral B', runtime: 'wait-queue' },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    unrelatedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    await pollUntil(() => isPidAlive(unrelatedChild.pid));

    store.writeListenerState('ephemeral-a', {
      pid: unrelatedChild.pid,
      armed_at: Date.now(),
      busy_until: 0,
    });
    store.enqueue('ephemeral-a', createEnvelope({
      channel: 'peer:chief->ephemeral-a',
      sender: { id: 'chief', name: 'Chief' },
      target: 'ephemeral-a',
      content: 'Unconsumed message A',
    }));
    store.enqueue('ephemeral-b', createEnvelope({
      channel: 'peer:chief->ephemeral-b',
      sender: { id: 'chief', name: 'Chief' },
      target: 'ephemeral-b',
      content: 'Unconsumed message B',
    }));

    const resA = spawnSync(
      process.execPath,
      [cli, 'unregister', '--config', cfgPath, '--id', 'ephemeral-a'],
      { encoding: 'utf8' }
    );
    assert.equal(resA.status, 0);
    assert.match(resA.stdout, /unregistered agent=ephemeral-a stopped_pid=none pruned_listener=true pruned_queue=kept\(pending=1\) unbound_threads=0/);
    assert.match(resA.stderr, /warning: kept non-empty queue for ephemeral-a \(1 pending message\(s\)\); pass --prune-queue to delete/);
    assert.equal(isPidAlive(unrelatedChild.pid), true);
    assert.equal(fs.existsSync(store.listenerPath('ephemeral-a')), false);
    assert.equal(store.peekCount('ephemeral-a'), 1);

    const resB = spawnSync(
      process.execPath,
      [cli, 'unregister', '--config', cfgPath, '--id', 'ephemeral-b', '--prune-queue'],
      { encoding: 'utf8' }
    );
    assert.equal(resB.status, 0);
    assert.match(resB.stdout, /unregistered agent=ephemeral-b stopped_pid=none pruned_listener=false pruned_queue=true unbound_threads=0/);
    assert.equal(fs.existsSync(store.queuePath('ephemeral-b')), false);
  } finally {
    if (unrelatedChild && unrelatedChild.exitCode === null) {
      unrelatedChild.kill('SIGTERM');
      await new Promise((r) => unrelatedChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wait prefixes only fresh nonempty quota hints and otherwise preserves every byte', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-wait-hint-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfg = path.join(tmp, 'config.json');
  const file = path.join(tmp, 'hint.json');
  const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
  const now = Date.now();
  for (const [doc, prefix] of [
    [null, ''],
    [{ updated_at: now - 120000, hint_line: 'old' }, ''],
    [{ updated_at: now, mode: 'normal' }, ''],
    [{ updated_at: now, mode: 'imbalance', hint_line: 'use\nspare capacity' }, '[QUOTA_HINT] use spare capacity\n'],
  ]) {
    fs.writeFileSync(cfg, JSON.stringify({
      state_dir: tmp, attachment_dir: path.join(tmp, 'att'), defaults: { debounce_ms: 10 },
      agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
      quota: doc ? { hint_file: file, hint_max_age_sec: 60 } : {},
    }));
    fs.writeFileSync(file, JSON.stringify(doc || { hint_line: 'unused' }));
    const item = createEnvelope({
      channel: 'peer:chief->alpha', source_type: 'agent', sender: { id: 'chief', name: 'Chief', role: 'agent' },
      target: 'alpha', content: 'hello',
    });
    store.enqueue('alpha', item);
    const out = execFileSync(process.execPath, ['bin/agent-relay.mjs', 'wait', 'alpha', '--config', cfg], { timeout: 5000 });
    assert.deepEqual(out, Buffer.from(prefix + formatInboundBatch([item]) + '\n'));
  }
});

async function drainFixture(t, workerMs = 700, selfReload = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-drain-'));
  const cfg = path.join(tmp, 'config.json');
  const command = path.join(tmp, 'mock.mjs');
  const starts = path.join(tmp, 'starts');
  const store = new RelayStateStore({ stateDir: path.join(tmp, 'state'), attachmentDir: path.join(tmp, 'att') });
  fs.writeFileSync(command, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 50).unref();
const gate = ${JSON.stringify(path.join(tmp, 'reload-now'))};
const firstTurn = !fs.existsSync(${JSON.stringify(starts)});
fs.appendFileSync(${JSON.stringify(starts)}, 'x');
if (${selfReload} && firstTurn) {
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(gate) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  const result = spawnSync(process.execPath, ${JSON.stringify([path.resolve('bin/agent-relay.mjs'),
    'daemon', 'reload', '--config', cfg, '--timeout', '1', '--json'])}, { encoding: 'utf8', timeout: 9000 });
  fs.writeFileSync(gate + '.result', JSON.stringify({ status: result.status, output: result.stdout }));
}
setTimeout(() => {
  fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'finished');
}, ${workerMs});
`, { mode: 0o755 });
  fs.writeFileSync(cfg, JSON.stringify({
    state_dir: store.stateDir, attachment_dir: path.join(tmp, 'att'),
    agents: {
      chief: { name: 'Chief', runtime: 'wait-queue' },
      worker: { name: 'Worker', runtime: 'codex-exec',
        runtime_options: { command, cwd: tmp, auto_reply: true, debounce_ms: 0, max_concurrency: 1 } },
    },
    channels: { discord: { enabled: false, bindings: [] } },
    watchdog: { enabled: false },
  }));
  const children = [];
  const start = (...args) => {
    const child = spawn(process.execPath, [path.resolve('bin/agent-relay.mjs'), 'daemon', '--config', cfg, ...args],
      { env: { ...process.env, NODE_USE_ENV_PROXY: '1' }, timeout: 12000 });
    children.push(child);
    child.output = '';
    child.errors = '';
    child.stdout.on('data', chunk => { child.output += chunk; });
    child.stderr.on('data', chunk => { child.errors += chunk; });
    child.exited = new Promise(resolve => child.once('exit', resolve));
    return child;
  };
  let stopping = false;
  t.after(async () => {
    stopping = true;
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.all(children.map(child => child.exited));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const first = start();
  await pollUntil(() => store.getDaemonStatus().pid === first.pid);
  const request = { target: 'worker', source_type: 'agent', sender: { id: 'chief' },
    kind: 'request', thread_id: 'drain-test', id: 'one', content: 'first' };
  store.enqueue('worker', request);
  await pollUntil(() => fs.existsSync(starts) && store.readListenerState('worker')?.running_pid);
  const second = { ...request, id: 'two', content: 'second', meta: { reply_thread_id: 'pending-turn' } };
  store.enqueue('worker', second);
  // One-shot KeepAlive supervisor scoped to this fixture's child only.
  const supervise = () => first.exited.then(() => {
    if (stopping) return;
    assert.deepEqual(JSON.parse(fs.readFileSync(store.queuePath('worker'))), second);
    return start();
  });
  return { first, start, store, second, starts, supervise, cfg, gate: path.join(tmp, 'reload-now') };
}

test('SIGUSR1 finishes the active worker and preserves the next request on disk', async t => {
  const { first, store, second, starts } = await drainFixture(t);
  first.kill('SIGUSR1');
  assert.equal(await first.exited, 0, first.errors);
  assert.equal(fs.readFileSync(starts, 'utf8'), 'x');
  assert.deepEqual(JSON.parse(fs.readFileSync(store.queuePath('worker'), 'utf8')), second);
  assert.equal(JSON.parse(fs.readFileSync(store.queuePath('chief'), 'utf8')).content, 'finished');
  assert.match(fs.readFileSync(store.logFile, 'utf8'), /DAEMON_DRAIN_COMPLETE timed_out=false remaining_workers=0/);
  assert.equal(store.getDaemonStatus().pid, 0);
});

test('daemon reload bounds a slow worker and reports missing supervisor', async t => {
  const { first, start, store } = await drainFixture(t, 5500);
  const reload = start('reload', '--drain', '--timeout', '1', '--respawn-timeout', '1', '--json');
  assert.equal(await first.exited, 0);
  await pollUntil(() => reload.exitCode !== null && reload.output);
  assert.equal(reload.exitCode, 1);
  const result = JSON.parse(reload.output);
  assert.equal(result.error, 'daemon_not_respawned');
  assert.equal(result.old_pid, first.pid);
  assert.ok(result.drain_ms >= 950 && result.drain_ms < 4000);
  assert.match(reload.errors, /start manually/);
  assert.match(fs.readFileSync(store.logFile, 'utf8'), /DAEMON_DRAIN_COMPLETE timed_out=true remaining_workers=1/);
  assert.equal(fs.existsSync(path.join(store.stateDir, 'daemon-reload.json')), false);
});

test('daemon reload detects supervisor respawn and replacement processes pending work', async t => {
  const { first, start, store, starts, supervise } = await drainFixture(t);
  const replacementReady = supervise();
  const reload = start('reload', '--drain', '--respawn-timeout', '5', '--json');
  assert.equal(await first.exited, 0);
  const replacement = await replacementReady;
  assert.match(fs.readFileSync(store.logFile, 'utf8'), /DAEMON_DRAIN_COMPLETE timed_out=false remaining_workers=0/);
  await pollUntil(() => reload.exitCode !== null && reload.output);
  assert.equal(reload.exitCode, 0, reload.errors);
  const result = JSON.parse(reload.output);
  assert.equal(result.ok, true);
  assert.equal(result.old_pid, first.pid);
  assert.equal(result.new_pid, replacement.pid);
  assert.notEqual(result.new_pid, first.pid);
  assert.equal(result.total_ms, result.drain_ms + result.respawn_ms);
  await pollUntil(() => store.peekCount('chief') === 2);
  assert.equal(fs.readFileSync(starts, 'utf8'), 'xx');
  assert.equal(store.peekCount('worker'), 0);
});

test('CLI request SLA validation, defaults, opt-out and Discord button outbox aliases', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-options-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const config = path.join(stateDir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ state_dir: stateDir, agents: { a: {}, b: {} },
    watchdog: { default_request_sla_sec: 42 } }));
  const store = new RelayStateStore({ stateDir });
  store.writeDaemonState({ pid: process.pid });
  const run = (...args) => execFileSync(process.execPath,
    [fileURLToPath(new URL('../bin/agent-relay.mjs', import.meta.url)), ...args, '--body', 'test', '--config', config],
    { encoding: 'utf8', stdio: 'pipe', timeout: 5000 });
  const send = (...args) => run('send', '--from', 'a', '--to', 'b', ...args);
  assert.throws(() => send('--sla', '0'), /positive integer/);
  send('--no-sla');
  send('--kind', 'notify', '--sla', '10');
  assert.deepEqual(store.readSlaRequests(), []);
  send();
  send('--sla', '9');
  assert.deepEqual(store.readSlaRequests().map(e => e.sla_sec), [42, 9]);
  const queue = (...args) => {
    const { job } = JSON.parse(run(...args, '--agent', 'a', '--channel-id', 'room', '--async', '--json'));
    return JSON.parse(fs.readFileSync(path.join(store.outboxDir, job + '.json')));
  };
  const card = queue('reply', '--channel', 'discord', '--buttons', 'alert');
  assert.deepEqual(card.components, [{ type: 1, components: [
    { type: 2, style: 1, label: '🔧 去查并修复', custom_id: 'relay:alert:inspect:a', disabled: false },
  ] }]);
  const confirm = queue('reply', '--channel', 'discord', '--buttons', 'confirm');
  assert.deepEqual(confirm.components, [{ type: 1, components: [
    { type: 2, style: 3, label: '✅ 同意执行', custom_id: 'relay:confirm:approve:a', disabled: false },
    { type: 2, style: 2, label: '❌ 先不做', custom_id: 'relay:confirm:reject:a', disabled: false },
  ] }]);
  assert.deepEqual(queue('discord', 'send', '--buttons', 'confirm').components, confirm.components);
  assert.throws(() => queue('discord', 'send', '--buttons', 'unknown'), /Use --buttons/);
  assert.throws(() => queue('reply', '--channel', 'discord', '--buttons', 'confirm', '--buttons-json', '[]'), /Use --buttons/);
  assert.deepEqual(queue('discord', 'send', '--buttons', 'alert').components, card.components);
  assert.deepEqual(queue('discord', 'send', '--buttons-json', JSON.stringify(card.components)).components, card.components);
});

test('daemon-managed worker blocks self-reload fast while external operator drain reload, doctor, and pending delivery succeed cleanly', async t => {
  const { first, store, start, supervise, cfg, gate } = await drainFixture(t, 800, true);
  fs.writeFileSync(gate, '');
  await pollUntil(() => fs.existsSync(gate + '.result'), 5000);
  const blocked = JSON.parse(fs.readFileSync(gate + '.result'));
  assert.equal(blocked.status, 1);
  const blockedJson = JSON.parse(blocked.output);
  assert.equal(blockedJson.error, 'daemon_self_reload_blocked');
  assert.equal(blockedJson.old_pid, first.pid);

  const replacementReady = supervise();
  const reload = start('reload', '--drain', '--respawn-timeout', '5', '--json');
  assert.equal(await first.exited, 0);
  const replacement = await replacementReady;
  await pollUntil(() => reload.exitCode !== null && reload.output);
  assert.equal(reload.exitCode, 0, reload.errors);
  const reloaded = JSON.parse(reload.output);
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.old_pid, first.pid);
  assert.equal(reloaded.new_pid, replacement.pid);
  await pollUntil(() => store.peekCount('chief') === 2);
  assert.equal(store.getDaemonStatus().pid, replacement.pid);
  assert.equal(store.peekCount('worker'), 0);

  const doctorRaw = execFileSync(process.execPath,
    [path.resolve('bin/agent-relay.mjs'), 'doctor', '--config', cfg, '--json'], { encoding: 'utf8', timeout: 5000 });
  const doctor = JSON.parse(doctorRaw);
  assert.equal(doctor.ok, true);
});

test('KeepAlive after SIGKILL preserves queued work, switch drafts, routes and bindings', async t => {
  const { first, store, supervise, starts } = await drainFixture(t, 1200);
  store.updateSwitchDrafts(drafts => { drafts.example = { engine: 'worker', updatedAt: Date.now() }; });
  store.claimThreadRoute('123', () => ({ ok: true, runtime_agent: 'worker' }));
  await store.upsertDynamicBinding({ channel_id: '123', agent: 'worker', owner: 'chief' });
  const files = [store.switchDraftsFile, store.threadRoutesFile, store.dynamicBindingsFile];
  const snapshot = files.map(file => fs.readFileSync(file, 'utf8'));
  const replacementReady = supervise();
  first.kill('SIGKILL');
  const replacement = await replacementReady;
  assert.equal(first.signalCode, 'SIGKILL');
  assert.notEqual(first.pid, replacement.pid);
  await pollUntil(() => store.getDaemonStatus().pid === replacement.pid && store.peekCount('chief') >= 1);
  assert.equal(store.peekCount('worker'), 0);
  const replies = fs.readFileSync(store.queuePath('chief'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(replies.some(reply => reply.thread_id === 'pending-turn' && reply.content === 'finished'));
  assert.ok(fs.readFileSync(starts, 'utf8').length >= 2);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), snapshot);
});

test('send --reply-to and config rollback from codex-exec to wait-queue reload cleanly without losing queued work or state', async t => {
  const { first, store, start, cfg } = await drainFixture(t, 300);
  await store.upsertClone({ owner: 'chief', slug: 'rollback', agent: 'worker', channel_id: '456' });
  store.updateSwitchDrafts(drafts => { drafts.rollback = { engine: 'worker', updatedAt: Date.now() }; });
  store.claimThreadRoute('456', () => ({ ok: true, runtime_agent: 'worker' }));
  store.writeListenerState('worker', {
    ...store.readListenerState('worker'),
    main_session: { session_id: 'sid-rollback', cwd: path.dirname(cfg), updated_at: Date.now() },
  });

  const cli = path.resolve('bin/agent-relay.mjs');
  execFileSync(process.execPath, [
    cli, 'send', '--from', 'chief', '--to', 'worker', '--kind', 'reply',
    '--thread', 'thread-rollback', '--reply-to', 'rel_req_123', '--body', 'follow up', '--config', cfg,
  ], { encoding: 'utf8', timeout: 5000 });

  const cfgData = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  cfgData.agents.worker = { name: 'Worker', runtime: 'wait-queue' };
  fs.writeFileSync(cfg, JSON.stringify(cfgData));

  const replacementReady = first.exited.then(() => {
    const prequeued = fs.readFileSync(store.queuePath('worker'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(prequeued.length, 2);
    return start();
  });
  const reload = start('reload', '--drain', '--respawn-timeout', '5', '--json');
  assert.equal(await first.exited, 0);
  await pollUntil(() => reload.exitCode !== null && reload.output);
  assert.equal(reload.exitCode, 0, reload.errors);
  const reloaded = JSON.parse(reload.output);
  assert.equal(reloaded.ok, true);
  const replacement = await replacementReady;
  assert.equal(store.getDaemonStatus().pid, replacement.pid);

  // Under wait-queue, queued items remain safely in worker's pull queue with meta.reply_to intact.
  const queued = store.drain('worker');
  const linked = queued.find(item => item.content === 'follow up');
  assert.ok(linked);
  assert.equal(linked.meta.reply_to, 'rel_req_123');
  assert.equal(store.readListenerState('worker')?.main_session?.session_id, 'sid-rollback');
  assert.equal(store.readClones().length, 1);
  assert.ok(store.readSwitchDrafts().rollback);
  assert.ok(store.readThreadRoute('456'));

  const doctor = JSON.parse(execFileSync(process.execPath, [cli, 'doctor', '--config', cfg, '--json'], { encoding: 'utf8', timeout: 5000 }));
  assert.equal(doctor.ok, true);
});
