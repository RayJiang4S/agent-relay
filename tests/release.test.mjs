import { pollUntil } from './helpers.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { RelayStateStore } from '../src/core/state.mjs';
import { isPidAlive } from '../src/core/proc.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';

const cli = path.resolve('bin/agent-relay.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function fixture(t, broken = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-release-'));
  const repo = path.join(root, 'repo');
  const cfg = path.join(root, 'config.json');
  const patch = path.join(root, 'patch.json');
  const calls = path.join(root, 'calls');
  const store = new RelayStateStore({ stateDir: path.join(root, 'state'), quietStdout: true });
  const env = { ...process.env, HOME: root, TMPDIR: root, PATH: root + path.delimiter + process.env.PATH };
  // Sandboxed test hosts can disallow ps. Only recognize this fixture's registered PID.
  if (spawnSync('ps', ['-p', String(process.pid)]).error?.code === 'EPERM') {
    fs.writeFileSync(path.join(root, 'ps'), `#!/bin/sh
grep -q '"pid":'$2, "$HOME/state/daemon.json" || exit 1
echo "agent-relay daemon"
`, { mode: 0o755 });
  }
  const command = path.join(root, 'worker.mjs');
  fs.writeFileSync(command, `#!/usr/bin/env node
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(calls)}, prompt + '\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'NO_REPLY');
`, { mode: 0o755 });
  const config = { state_dir: store.stateDir, attachment_dir: path.join(root, 'att'), voice: { enabled: false },
    agents: { chief: { runtime: 'wait-queue' }, worker: { runtime: 'codex-exec', trust_domain: 'personal',
      runtime_options: { command, cwd: root, debounce_ms: 0 } } } };
  write(cfg, config);
  write(patch, { agents: { worker: { name: 'Patched' } } });
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { env, cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Release Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  for (const dir of ['bin', 'src', 'tests', 'scripts']) fs.mkdirSync(path.join(repo, dir));
  fs.writeFileSync(path.join(repo, 'bin/agent-relay.mjs'), 'console.log("help")');
  fs.writeFileSync(path.join(repo, 'scripts/check-sanitized.mjs'), 'console.log("checked")');
  write(path.join(repo, 'package.json'), { scripts: { test: 'node tests/run.mjs', 'check:sanitized': 'node scripts/check-sanitized.mjs' } });
  const testFile = path.join(repo, 'tests/run.mjs');
  fs.writeFileSync(testFile, 'process.exit(0)');
  git('add', 'bin', 'scripts', 'package.json', 'tests');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'candidate');
  fs.writeFileSync(testFile, broken ? 'process.exit(1)' : 'console.log("ok")');
  git('commit', '-qam', 'candidate');
  const candidate = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');

  let stopping = false;
  const children = new Set();
  function start(supervise = false) {
    const child = spawn(process.execPath, [cli, 'daemon', '--config', cfg], { env, stdio: ['ignore','ignore','inherit'] });
    children.add(child);
    child.once('exit', code => {
      children.delete(child);
      if (!stopping && supervise && code === 0) start(true);
    });
    return child;
  }
  t.after(async () => {
    stopping = true;
    const { pid } = store.getDaemonStatus();
    if (pid && ![...children].some(c => c.pid === pid)) process.kill(pid, 'SIGTERM');
    await Promise.all([...children].map(c => { c.kill(); return once(c, 'exit'); }));
    if (pid) await pollUntil(() => !isPidAlive(pid));
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function release(...args) {
    const result = await promisify(execFile)(process.execPath, [cli, 'daemon', 'release', '--repo', repo,
      '--config', cfg, '--candidate', 'candidate', '--json', ...args], { env, timeout: 30000 }).catch(e => e);
    const data = JSON.parse(result.stdout || assert.fail(result.message));
    assert.equal(result.code || 0, data.ok ? 0 : 1);
    return data;
  }
  function doctor() {
    const report = JSON.parse(execFileSync(process.execPath, [cli, 'doctor', '--json', '--config', cfg], { env }));
    assert.ok(report.ok);
    assert.equal(report.summary.fail, 0);
  }
  async function online(supervise = true) {
    const child = start(supervise);
    await pollUntil(() => store.getDaemonStatus().pid === child.pid);
    return child;
  }
  const lock = path.join(store.stateDir, 'releases', 'release.lock');
  return { lock, root, repo, cfg, config, calls, patch, store, env, base, candidate, git, testFile, online, release, doctor };
}

test('tracked edits and untracked files independently block release', async t => {
  const f = fixture(t);
  for (const file of [path.join(f.repo, 'extra'), f.testFile]) {
    fs.writeFileSync(file, 'mine');
    assert.equal((await f.release()).error, 'dirty_worktree_blocked');
    assert.equal(read(file), 'mine');
    if (file !== f.testFile) fs.unlinkSync(file);
  }
});

test('candidate test failure leaves the live baseline intact', async t => {
  const f = fixture(t, true);
  const daemon = await f.online();
  const result = await f.release('--allow-config-patch', f.patch);
  assert.equal(result.error, 'preflight_failed');
  assert.match(result.detail, /npm test/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
  assert.equal(f.store.getDaemonStatus().pid, daemon.pid);
});

test('managed release returns while worker is alive and reloads once after natural exit', async t => {
  const f = fixture(t);
  const daemon = await f.online();
  const gate = path.join(f.root, 'finish');
  const worker = spawn(process.execPath, ['-e',
    'setInterval(() => {if(require("fs").existsSync(process.argv[1])) process.exit(0)}, 50)', gate], { timeout: 20000 });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  f.store.writeListenerState('worker', { running_pids: [worker.pid], running_pid: worker.pid });
  Object.assign(f.env, { AGENT_RELAY_DAEMON_PID: String(daemon.pid), AGENT_RELAY_TURN_AGENT: 'worker' });
  const result = await f.release('--allow-config-patch', f.patch, '--verify-cmd',
    'test -z "$AGENT_RELAY_DAEMON_PID$AGENT_RELAY_TURN_AGENT"');
  assert.equal(result.mode, 'scheduled_out_of_band', JSON.stringify(result));
  const journal = () => json(result.journal_path);
  await pollUntil(() => journal().status === 'waiting');
  assert.deepEqual(journal().wait_pids, [worker.pid]);
  assert.equal(json(f.lock).pid, result.runner_pid);
  assert.equal(json(f.lock).releaseId, result.release_id);
  assert.deepEqual(await f.release(), { ok: false, error: 'release_in_progress',
    active_release_id: result.release_id, active_pid: result.runner_pid });
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(f.store.getDaemonStatus().pid, daemon.pid);
  fs.writeFileSync(gate, '');
  assert.equal((await once(worker, 'exit'))[0], 0);
  await pollUntil(() => !isPidAlive(result.runner_pid), 15000);
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(journal().status, 'succeeded', JSON.stringify(journal()));
  assert.equal(journal().reload.old_pid, daemon.pid);
  assert.equal(journal().reload.new_pid, f.store.getDaemonStatus().pid);
  assert.equal(f.git('rev-parse', 'HEAD'), f.candidate);
  assert.equal(json(f.cfg).agents.worker.name, 'Patched');
  assert.equal(fs.statSync(result.backup_path).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(result.journal_path.replace(/\.json$/, '.job.json')), false);
  f.doctor();
});

test('failed verification restores bytes, branch and supervised daemon', async t => {
  const f = fixture(t);
  await f.online();
  const result = await f.release('--allow-config-patch', f.patch, '--verify-cmd', 'exit 1');
  assert.equal(result.error, 'verify_failed', JSON.stringify(result));
  const { rollback, status } = json(result.journal_path);
  assert.equal(status, 'rolled_back');
  assert.ok(rollback.ok && rollback.restored_config && rollback.restored_branch && rollback.post_rollback_doctor_ok);
  assert.equal(rollback.reload.old_pid, result.reload.new_pid);
  assert.equal(rollback.reload.new_pid, f.store.getDaemonStatus().pid);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
  assert.equal(read(f.cfg), read(result.backup_path));
  f.doctor();
});

test('invalid patch, nested backup, dry run and worker timeout leave configuration intact', async t => {
  const f = fixture(t);
  write(f.patch, []);
  assert.equal((await f.release('--detached', '--allow-config-patch', f.patch)).error, 'invalid_config_patch');
  const link = path.join(f.root, 'link');
  fs.symlinkSync(f.repo, link);
  assert.equal((await f.release('--backup-dir', path.join(link, 'new'))).error, 'backup_inside_repo');
  assert.equal((await f.release('--dry-run')).status, 'dry_run');
  assert.equal((await f.release('--wait-pid', String(process.pid), '--wait-timeout', '0.1')).error, 'wait_pid_timeout');
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  await f.online();
  assert.ok((await f.release()).ok);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
});

for (const viaRelease of [true, false]) {
  test('abrupt outage preserves queued work and durable routing on ' + (viaRelease ? 'release' : 'direct start'), async t => {
    const f = fixture(t);
    const { store } = f;
    const first = await f.online(false);
    first.kill('SIGKILL');
    await once(first, 'exit');
    assert.equal(json(store.daemonFile).pid, first.pid);
    assert.equal(store.getDaemonStatus().alive, false);
    await store.upsertClone({ owner: 'chief', slug: 'task', agent: 'worker', channel_id: '456' });
    store.updateSwitchDrafts(drafts => { drafts.task = { engine: 'worker', updatedAt: Date.now() }; });
    store.claimThreadRoute('456', () => ({ ok: true, runtime_agent: 'worker' }));
    store.writeListenerState('worker', { main_session: { session_id: 'sid-old', cwd: f.root, trust_domain: 'personal' } });
    const files = [store.dynamicBindingsFile, store.switchDraftsFile, store.threadRoutesFile];
    const before = files.map(read);
    store.enqueue('worker', { id: 'msg', target: 'worker', source_type: 'human', channel: 'local',
      sender: { id: 'human', role: 'owner' }, kind: 'request', content: 'human-offline' });
    const sent = await sendPeerMessage({ config: f.config, store, fromAgent: 'chief', toAgent: 'worker',
      kind: 'reply', threadId: 'topic', replyTo: 'rel_req_123', body: 'peer-offline', queuePush: true });
    assert.ok(sent.ok);
    assert.equal(JSON.parse(read(store.queuePath('worker')).trim().split('\n')[1]).meta.reply_to, 'rel_req_123');
    if (viaRelease) {
      const result = await f.release('--allow-cold-start');
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(result.reload.old_pid, 0);
    } else await f.online(false);
    await pollUntil(() => store.readListenerState('worker').runs_total === 2);
    const state = store.readListenerState('worker');
    assert.equal(store.peekCount('worker'), 0);
    assert.equal(state.main_session.session_id, 'sid-old');
    assert.equal(state.last_exit_code, 0);
    assert.match(read(f.calls), /human-offline/);
    assert.match(read(f.calls), /peer-offline/);
    assert.deepEqual(files.map(read), before);
    f.doctor();
  });
}

test('a diverged branch fails before scheduling', async t => {
  const f = fixture(t);
  f.git('commit', '--allow-empty', '-qm', 'diverge');
  assert.equal((await f.release('--detached')).error, 'non_fast_forward');
  assert.equal(fs.existsSync(path.join(f.store.stateDir, 'releases')), false);
});

test('rollback preserves unexpected work created during verification', async t => {
  const f = fixture(t);
  await f.online();
  const result = await f.release('--allow-config-patch', f.patch, '--verify-cmd', 'echo mine > extra && exit 1');
  assert.equal(result.status, 'rollback_failed');
  assert.equal(result.rollback.error, 'dirty_worktree_blocked');
  assert.equal(result.rollback.ok, false);
  assert.equal(result.rollback.restored_config, true);
  assert.equal(result.rollback.restored_branch, false);
  assert.equal(read(path.join(f.repo, 'extra')), 'mine\n');
  assert.equal(f.git('rev-parse', 'HEAD'), f.candidate);
});

test('a stopped daemon requires explicit cold start and rolls back the update', async t => {
  const f = fixture(t);
  const result = await f.release('--allow-config-patch', f.patch);
  assert.equal(result.error, 'daemon_not_running');
  assert.equal(result.status, 'rollback_failed');
  assert.equal(result.rollback.ok, false);
  assert.equal(result.rollback.restored_branch, true);
  assert.equal(result.rollback.restored_config, true);
  assert.equal(f.store.getDaemonStatus().alive, false);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
});

test('a moved baseline blocks delayed execution', async t => {
  const f = fixture(t);
  const worker = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { timeout: 15000 });
  try {
    const result = await f.release('--detached', '--wait-pid', String(worker.pid));
    assert.equal(result.mode, 'scheduled_out_of_band');
    await pollUntil(() => json(result.journal_path).status === 'waiting');
    const replacement = { ...json(f.lock), releaseId: 'replacement' };
    write(f.lock, replacement);
    f.git('commit', '-qm', 'move', '--allow-empty');
    const moved = f.git('rev-parse', 'HEAD');
    worker.stdin.end();
    await pollUntil(() => !isPidAlive(result.runner_pid));
    assert.deepEqual(json(f.lock), replacement);
    assert.equal(json(result.journal_path).error, 'baseline_moved');
    assert.equal(f.git('rev-parse', 'HEAD'), moved);
  } finally {
    worker.stdin.end();
  }
});

test('dry run preserves a live lock and active releases reclaim dead or corrupt locks', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.lock), { recursive: true });
  const active = { pid: process.pid, releaseId: 'active' };
  write(f.lock, active);
  assert.equal((await f.release('--dry-run')).status, 'dry_run');
  assert.deepEqual(json(f.lock), active);
  for (const data of [JSON.stringify({ pid: 2147483647, releaseId: 'dead' }), '{']) {
    fs.writeFileSync(f.lock, data);
    const result = await f.release('--wait-pid', String(process.pid), '--wait-timeout', '0.1');
    assert.equal(result.error, 'wait_pid_timeout');
    assert.equal(fs.existsSync(f.lock), false);
  }
});

test('managed turns require at least one live worker before scheduling', async t => {
  const f = fixture(t);
  const daemon = await f.online();
  f.env.AGENT_RELAY_DAEMON_PID = String(daemon.pid);
  for (const args of [[], ['--wait-pid', '2147483647']]) {
    assert.equal((await f.release(...args)).error, 'managed_worker_pid_missing');
  }
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(f.store.getDaemonStatus().pid, daemon.pid);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
});

test('rollback cold starts the restored service after an unsupervised reload stops it', async t => {
  const f = fixture(t);
  await f.online(false);
  const result = await f.release('--respawn-timeout', '2', '--allow-config-patch', f.patch);
  assert.equal(result.error, 'daemon_not_respawned', JSON.stringify(result));
  assert.equal(result.status, 'rolled_back', JSON.stringify(result));
  assert.ok(result.rollback.ok && result.rollback.reload.ok);
  assert.equal(result.rollback.reload.old_pid, 0);
  assert.equal(result.rollback.reload.new_pid, f.store.getDaemonStatus().pid);
  assert.ok(f.store.getDaemonStatus().alive);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(read(f.cfg), JSON.stringify(f.config));
  f.doctor();
});
