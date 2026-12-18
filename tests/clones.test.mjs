import { normalizeSlug } from '../src/core/clones.mjs';
import { createEnvelope } from '../src/core/envelope.mjs';
import { PushRuntimeAdapter } from '../src/adapters/runtime/push-runner.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RelayStateStore } from '../src/core/state.mjs';
import { readDailyMetrics } from '../src/core/metrics.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { pollUntil } from './helpers.mjs';

const cli = path.resolve('bin/agent-relay.mjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-clones-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'config.json');
  const config = {
    state_dir: path.join(root, 'state'), attachment_dir: path.join(root, 'att'),
    agents: { north: {}, south: {}, worker: {}, observer: {} },
    channels: { discord: { enabled: false, bindings: [] } },
  };
  fs.writeFileSync(file, JSON.stringify(config));
  const store = new RelayStateStore({ stateDir: config.state_dir, attachmentDir: config.attachment_dir, quietStdout: true });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--config', file], { encoding: 'utf8', timeout: 5000 });
  const json = (...args) => {
    const res = run(...args, '--json');
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  return { root, file, config, store, run, json };
}

test('clone CLI persists unique names, scopes relative lookup and archives sessions', async t => {
  const { store, run, json } = fixture(t);
  const register = owner => json('clones', 'register', '--owner', owner, '--runtime-agent', 'worker', '--name', 'Task One');
  const a = register('north');
  assert.equal(a.clone_id, 'north/task-one');
  assert.equal(register('north').slug, 'task-one-2');
  register('south');
  assert.equal(json('clones', 'resolve', 'task-one', '--from', 'north/task-one-2').actor, a.clone_id);
  assert.equal(json('clones', 'resolve', a.clone_id, '--from', 'south').actor, a.clone_id);
  assert.match(run('clones', 'resolve', 'task-one').stderr, /ambiguous_clone:north\/task-one,south\/task-one/);
  assert.match(run('clones', 'resolve', 'task-one-2', '--from', 'south').stderr, /clone_requires_owner_prefix/);
  assert.match(run('clones', 'resolve', 'north/missing').stderr, /unknown_clone/);
  assert.match(run('clones', 'resolve', 'missing').stderr, /unknown_target/);
  assert.equal(json('directory', 'task-one').clones.length, 3);
  assert.equal(json('clones', 'update', '--id', a.clone_id, '--status', 'running').status, 'running');
  assert.equal(json('clones', 'list', '--owner', 'north', '--status', 'running').clones.length, 1);
  assert.equal(store.readDynamicBindings().length, 0);
  store.writeListenerState('worker', { thread_sessions: { [a.thread_id]: {}, other: {} } });
  json('clones', 'archive', '--id', a.clone_id);
  assert.deepEqual(store.readListenerState('worker').thread_sessions, { other: {} });
  assert.equal(store.readClones().length, 2);
  assert.equal(json('clones', 'list', '--all').clones.length, 3);
  assert.match(run('clones', 'resolve', a.clone_id).stderr, /clone_archived:north\/task-one/);
  assert.match(run('clones', 'resolve', 'task-one', '--from', 'north').stderr, /clone_archived/);
});

test('owner and runtime outbound rules intersect, with domain denies and logical inbound checks', async t => {
  const { store, config } = fixture(t);
  config.agents.north = { deny_peer_to: ['domain:work'], allow_peer_to: ['observer', 'south'] };
  config.agents.south.trust_domain = ' work ';
  config.agents.worker.allow_peer_to = ['domain:default', 'domain:work'];
  config.agents.observer.allow_peer_from = ['north'];
  await store.upsertClone({ owner: 'north', slug: 'a', runtime_agent: 'worker', allow_peer_to: ['*'] });
  await store.upsertClone({ owner: 'south', slug: 'b', runtime_agent: 'worker' });
  const send = toAgent => sendPeerMessage({ config, store, fromAgent: 'north/a', toAgent, body: 'test' });
  for (const id of ['south', 'south/b']) assert.match((await send(id)).error, /^trust_domain_denied/);
  assert.match((await send('worker')).error, /^peer_denied_outbound/);
  assert.equal((await send('north/a')).error, 'self_send_blocked');
  assert.equal((await send('observer')).ok, true);
  assert.equal(store.drain('observer')[0].meta.reply_thread_id, 'clone:north/a');
  config.agents.worker.allow_peer_to = ['south'];
  assert.match((await send('observer')).error, /^peer_denied_outbound/);
  assert.equal(Object.values(readDailyMetrics(config.state_dir).days)[0].totals.peer_rejected, 5);
});

test('one serial mock engine runs a nested request and asynchronous reply on separate clone sessions', async t => {
  const { root, file, config, store, run } = fixture(t);
  const command = path.join(root, 'mock.mjs');
  const trace = path.join(root, 'trace');
  fs.writeFileSync(command, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const prompt = fs.readFileSync(0, 'utf8');
const env = process.env;
const actor = env.AGENT_RELAY_ACTOR;
const calls = [];
function send(to, kind, ...args) {
  const r = spawnSync(process.execPath, [${JSON.stringify(cli)}, 'send', '--config', ${JSON.stringify(file)},
    '--to', to, '--kind', kind, '--body', 'nested', '--hop', '0', ...args], { encoding: 'utf8', timeout: 3000 });
  calls.push([r.status, r.stdout, r.stderr]);
}
if (actor === 'north/alpha' && prompt.includes('kind=notify')) send('south/beta', 'request');
if (actor === 'south/beta') {
  send(env.AGENT_RELAY_INBOUND_SENDER, 'reply', '--thread', env.AGENT_RELAY_INBOUND_THREAD);
  send('observer', 'request', '--max-hops', '2');
  send('observer', 'notify');
}
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ actor, prompt, calls, cwd: process.cwd(),
  owner: env.AGENT_RELAY_OWNER, source: env.AGENT_RELAY_INBOUND_SOURCE }) + '\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'response from ' + actor);
console.log(JSON.stringify({ type: 'thread.started', thread_id: actor.split('/')[1] }));
`, { mode: 0o755 });
  config.agents.worker = { runtime: 'codex-exec', runtime_options: {
    command, cwd: root, auto_reply: true, debounce_ms: 10, max_concurrency: 1,
  } };
  fs.writeFileSync(file, JSON.stringify(config));
  const cwd = path.join(root, 'beta');
  fs.mkdirSync(cwd);
  await store.upsertClone({ clone_id: 'north/alpha', runtime_agent: 'worker' });
  await store.upsertClone({ clone_id: 'south/beta', runtime_agent: 'worker', cwd });
  const daemon = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', file], { stdio: 'ignore' });
  try {
    await pollUntil(() => store.getDaemonStatus().alive);
    const start = run('send', '--from', 'north', '--to', 'alpha', '--kind', 'notify', '--body', 'begin');
    assert.equal(start.status, 0, start.stderr);
    await pollUntil(() => store.readListenerState('worker')?.runs_total >= 3, 12000);
    const [first, second, third] = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    assert.match(first.calls[0][1], /hop=1\/3 delivered=queued_daemon/);
    assert.equal(first.calls[0][0], 0);
    assert.match(second.prompt, /\[CLONE_CTX\] self=south\/beta owner=south hop=1\/3\n\[INBOUND_PEER/);
    assert.match(second.prompt, /--from south\/beta --to north\/alpha --kind reply --thread clone:north\/alpha/);
    assert.equal(second.owner, 'south');
    assert.equal(second.source, 'agent');
    assert.equal(second.cwd, fs.realpathSync(cwd));
    assert.match(second.calls[0][2], /auto_reply_duplicate_rejected/);
    assert.match(second.calls[1][2], /max_hops_exceeded:2\/2/);
    assert.equal(store.drain('observer')[0].hop, 2);
    assert.equal(third.actor, 'north/alpha');
    assert.match(third.prompt, /kind=reply .*thread=clone:north\/alpha .*hop=2\/3/);
    assert.match(third.prompt, /response from south\/beta/);
    const sessions = store.readListenerState('worker').thread_sessions;
    assert.equal(sessions['clone:north/alpha'].session_id, 'alpha');
    assert.equal(sessions['clone:south/beta'].session_id, 'beta');
  } finally {
    if (daemon.exitCode === null && daemon.kill('SIGTERM')) await once(daemon, 'exit');
  }
});

test('legacy bindings retain Discord fields, prune raw session keys and leave a tombstone', async t => {
  const { store, json } = fixture(t);
  store.ensureDirs();
  const binding = { agent: 'worker', parent_agent: 'north', channel_id: 'thread-a', thread_name: 'Review',
    private: true, label: 'discord:review', bot_token_ref: 'env:TEST_TOKEN' };
  fs.writeFileSync(store.dynamicBindingsFile, JSON.stringify({ version: 1, bindings: [binding] }));
  assert.equal(store.readDynamicBindings()[0].clone_id, 'north/review');
  await store.upsertClone({ owner: 'north', runtime_agent: 'worker', name: 'Review' });
  for (const [key, value] of Object.entries(binding)) assert.equal(store.readDynamicBindings()[0][key], value);
  store.writeListenerState('worker', { thread_sessions: { 'thread-a': {}, 'discord:thread:thread-a': {} } });
  await store.removeDynamicBindings({ channelId: 'thread-a' });
  assert.equal(store.readListenerState('worker').thread_sessions, undefined);
  assert.deepEqual(store.readDynamicBindings(), []);
  assert.equal(json('clones', 'list', '--all', '--status', 'archived').clones[0].clone_id, 'north/review');
});

test('human auto-reply prevents peer replies on the inbound thread only', t => {
  const { file } = fixture(t);
  const reply = thread => spawnSync(process.execPath, [cli, 'send', '--config', file, '--to', 'observer',
    '--kind', 'reply', '--thread', thread, '--body', 'test'], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, AGENT_RELAY_ACTOR: 'north', AGENT_RELAY_AUTO_REPLY: '1',
      AGENT_RELAY_INBOUND_THREAD: 'inbound', AGENT_RELAY_INBOUND_SOURCE: 'human' },
  });
  assert.match(reply('inbound').stderr, /auto_reply_duplicate_rejected/);
  assert.equal(reply('other').status, 0);
});

test('clone delivery respects cwd overrides and blocks raw-thread aliasing', async t => {
  const { config, store } = fixture(t);
  const c = await store.upsertClone({ owner: 'north', slug: 'review', agent: 'worker', cwd: '/project' });
  const send = args => sendPeerMessage({ config, store, fromAgent: 'north', toAgent: 'review', body: 'test', ...args });
  assert.equal((await send({ threadId: 'caller', meta: { runtime_overrides: { cwd: '/other' } } })).ok, true);
  const [item] = store.drain('worker');
  assert.equal(item.meta.runtime_overrides.cwd, '/other');
  assert.equal(item.thread_id, c.thread_id);
  assert.equal(item.meta.reply_thread_id, 'caller');
  assert.match((await send({ toAgent: 'worker', threadId: c.thread_id })).error, /clone_requires_owner_prefix/);
});

test('new slugs trim separators and legacy IDs survive disk rewrites', async t => {
  assert.equal(normalizeSlug('Discord Server 开发'), 'discord-server');
  assert.equal(normalizeSlug('a'.repeat(47) + '-xyz'), 'a'.repeat(47));
  const slug = normalizeSlug('重构方案讨论');
  assert.match(slug, /^task-[0-9a-f]{6}$/);
  assert.equal(normalizeSlug('', { fallbackSeed: '重构方案讨论' }), slug);
  assert.match(normalizeSlug(''), /^task-[0-9a-f]{6}$/);
  const { store } = fixture(t);
  store.ensureDirs();
  const clone_id = 'owner/legacy-slug-';
  fs.writeFileSync(store.dynamicBindingsFile, JSON.stringify({ bindings: [{ clone_id, agent: 'worker' }] }));
  assert.equal(store.readClones()[0].slug, 'legacy-slug-');
  await store.updateClone(clone_id, { status: 'done' });
  assert.equal(store.readClones()[0].clone_id, clone_id);
});

function pushTurn(store, clone, build) {
  const runtime = new PushRuntimeAdapter('test');
  runtime.buildCommand = build;
  const envelope = createEnvelope({ channel: 'test', target: clone.agent, thread_id: clone.thread_id, content: 'run' });
  return runtime.deliver(clone.agent, {}, envelope, store, { awaitCompletion: true });
}

const success = () => ({ bin: process.execPath, args: ['-e', 'console.log("ok")'] });

test('push queue, worker outcomes and manual completion control clone status', async t => {
  const { store, config, json } = fixture(t);
  config.agents.worker.runtime = 'codex-exec';
  const c = await store.upsertClone({ owner: 'north', agent: 'worker', slug: 'task' });
  const current = () => store.readClones()[0];
  assert.equal(current().status, 'waiting');
  await sendPeerMessage({ config, store, fromAgent: 'north', toAgent: c.clone_id, body: 'run', queuePush: true });
  assert.equal(current().status, 'queued');
  store.drain('worker');
  await pushTurn(store, c, async () => {
    assert.equal(current().status, 'running');
    assert.ok(current().last_run_at > 0);
    const ino = fs.statSync(store.dynamicBindingsFile).ino;
    await store.queueClone(c.thread_id, c.agent);
    assert.equal(fs.statSync(store.dynamicBindingsFile).ino, ino);
    return success();
  });
  assert.equal(current().status, 'waiting');
  await assert.rejects(pushTurn(store, c, () => ({ bin: process.execPath, args: ['-e', 'process.exit(1)'] })));
  assert.equal(current().status, 'failed');
  assert.ok(current().last_error);
  await pushTurn(store, c, () => {
    json('clones', 'update', '--id', c.clone_id, '--status', 'done');
    return success();
  });
  assert.equal(current().status, 'done');
  assert.equal(current().last_error, '');
});

test('switch isolates both engines and retries handoff until one successful turn', async t => {
  const { root, store, run, json } = fixture(t);
  const c = await store.upsertClone({ owner: 'north', agent: 'worker', slug: 'task', cwd: root, channel_id: 'topic' });
  const args = ['clones', 'switch', '--id', c.clone_id, '--to-runtime', 'observer'];
  assert.match(run(...args, '--mode', 'other').stderr, /invalid_switch_mode/);
  assert.match(run(...args.slice(0, -1), 'missing').stderr, /unknown_runtime_agent/);
  await store.updateClone(c.clone_id, { status: 'running' });
  assert.match(run(...args).stderr, /clone_busy/);
  await store.updateClone(c.clone_id, { status: 'failed', last_error: 'previous' });
  for (const agent of ['worker', 'observer']) {
    store.writeListenerState(agent, { thread_sessions: { [c.thread_id]: {}, topic: {}, other: {} } });
  }
  const file = path.join(root, 'handoff.md');
  fs.writeFileSync(file, 'notes');
  const next = json(...args);
  assert.equal(next.previous_runtime, 'worker');
  assert.equal(next.switch_mode, 'summary');
  assert.equal(next.agent, 'observer');
  assert.equal(next.runtime_agent, 'observer');
  assert.equal(next.status, 'waiting');
  assert.equal(next.last_error, '');
  assert.equal(next.handoff_path, file);
  assert.equal(next.pending_handoff, true);
  for (const agent of ['worker', 'observer']) {
    assert.deepEqual(store.readListenerState(agent).thread_sessions, { other: {} });
  }
  await assert.rejects(pushTurn(store, next, () => { throw new Error('x'.repeat(220)); }));
  assert.equal(store.readClones()[0].last_error.length, 200);
  assert.equal(store.readClones()[0].pending_handoff, true);
  await pushTurn(store, next, ({ prompt }) => {
    assert.match(prompt, /^\[CLONE_CTX\].*\n\[HANDOFF_CTX\]/);
    assert.equal(prompt.split('\n')[1], '[HANDOFF_CTX] Read ' + file + ' first to resume handoff context.');
    return success();
  });
  assert.equal(store.readClones()[0].pending_handoff, false);
  await pushTurn(store, next, ({ prompt }) => {
    assert.doesNotMatch(prompt, /HANDOFF_CTX/);
    return success();
  });
  assert.equal(json(...args, '--handoff', 'notes.md').handoff_path, path.resolve('notes.md'));
  const fresh = json(...args, '--mode', 'fresh', '--handoff', file);
  assert.equal(fresh.handoff_path, '');
  assert.equal(fresh.pending_handoff, false);
  await store.archiveClone(c.clone_id);
  assert.match(run(...args).stderr, /clone_archived/);
});
