import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { runDoctor } from './doctor.mjs';
import { collectStatusSummary } from './status.mjs';
import { isAgentRelayProcess, isPidAlive } from './proc.mjs';
import { RelayStateStore } from './state.mjs';

export async function poll(check, interval, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = check();
    if (result) return result;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await delay(Math.min(interval, left));
  }
}

const bin = path.resolve(import.meta.dirname, '../../bin/agent-relay.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => { throw new Error(code); };

function atomic(file, data) {
  const tmp = file + '.tmp.' + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('AGENT_RELAY_') && !key.startsWith('GIT_')));
}

function run(cwd, command, args, extra = {}) {
  return execFileSync(command, args, { cwd, env: cleanEnv(), encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 16 << 20, ...extra }).trim();
}
const git = (repo, ...args) => run(repo, 'git', ['--no-optional-locks', '-C', repo, ...args]);
const resolve = (repo, ref) => git(repo, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}');

function checkTree({ repo, targetBranch }, expected) {
  if (git(repo, 'status', '--porcelain', '--untracked-files=all')) fail('dirty_worktree_blocked');
  if (git(repo, 'rev-parse', '--abbrev-ref', 'HEAD') !== targetBranch) fail('target_not_checked_out');
  if (resolve(repo, 'HEAD') !== expected) fail('baseline_moved');
}

// Resolve existing ancestors too, including symlinks above a missing backup directory.
function outside(repo, dir) {
  let parent = path.resolve(dir);
  while (!fs.existsSync(parent)) {
    if (fs.lstatSync(parent, { throwIfNoEntry: false }) || parent === path.dirname(parent)) fail('invalid_backup_dir');
    parent = path.dirname(parent);
  }
  const real = path.join(fs.realpathSync(parent), path.relative(parent, dir));
  const rel = path.relative(repo, real);
  if (rel !== '..' && !rel.startsWith('..' + path.sep)) fail('backup_inside_repo');
  if (!fs.statSync(parent).isDirectory()) fail('invalid_backup_dir');
  return real;
}

function preflight({ repo, candidateSha }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-preflight-'));
  try {
    const cwd = path.join(tmp, 'source');
    fs.mkdirSync(cwd);
    const archive = path.join(tmp, 'candidate.tar');
    git(repo, 'archive', '--output=' + archive, candidateSha);
    run(tmp, 'tar', ['-xf', archive, '-C', cwd]);
    // Let Node detect both module formats for extensionless test doubles.
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const env = { ...cleanEnv(), HOME: tmp, TMPDIR: tmp, npm_config_cache: path.join(tmp, 'cache') };
    const check = (cmd, ...args) => run(cwd, cmd, args, { env, timeout: 300000 });
    // The sanitizer enumerates tracked files. Give the export its own disposable index.
    check('git', 'init', '-q');
    check('git', 'add', '-f', '--all');
    for (const dir of ['bin', 'src', 'tests']) {
      if (!fs.existsSync(path.join(cwd, dir))) continue;
      for (const file of fs.readdirSync(path.join(cwd, dir), { recursive: true })) {
        if (/\.[cm]?js$/.test(file)) check(process.execPath, '--check', path.join(dir, file));
      }
    }
    check(process.execPath, 'bin/agent-relay.mjs', '--help');
    if (fs.existsSync(path.join(cwd, 'scripts/check-sanitized.mjs'))) check('npm', 'run', 'check:sanitized');
    check('npm', 'test');
  } catch (err) {
    throw Object.assign(new Error('preflight_failed'), { detail: err.message.slice(0, 500) });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function merge(base, patch) {
  if (!object(patch)) return patch;
  const result = object(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('invalid_config_patch');
    result[key] = merge(result[key], value);
  }
  return result;
}

function readPatch(file) {
  if (!file) return null;
  try {
    const patch = json(file);
    if (object(patch) && !Object.hasOwn(patch, 'state_dir')) return merge({}, patch);
  } catch { /* Never print config contents. */ }
  fail('invalid_config_patch');
}

function lockOwner(file) {
  try { return json(file); }
  catch (err) {
    if (err instanceof SyntaxError || ['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return null;
    throw err;
  }
}

function busy(owner) {
  return { ok: false, error: 'release_in_progress', active_release_id: owner?.releaseId || null,
    active_pid: owner?.pid || null };
}

// Serialize only lock transitions, including the gap between exclusive creation and writing JSON.
function releaseLock(store) {
  const file = path.join(store.stateDir, 'releases', 'release.lock');
  const change = fn => store._withStateLock(file, fn);
  return {
    active() {
      const owner = lockOwner(file);
      return isPidAlive(owner?.pid) ? busy(owner) : null;
    },
    acquire(releaseId) {
      return change(() => {
        const data = JSON.stringify({ releaseId, pid: process.pid, createdAt: new Date().toISOString() });
        for (let attempt = 0; ; attempt++) {
          try {
            fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
            return null;
          } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            const owner = lockOwner(file);
            if (attempt || isPidAlive(owner?.pid)) return busy(owner);
            fs.rmSync(file, { force: true });
          }
        }
      });
    },
    transfer(releaseId, pid) {
      change(() => {
        const owner = lockOwner(file);
        if (owner?.releaseId !== releaseId || owner.pid !== process.pid) fail('release_lock_lost');
        atomic(file, JSON.stringify({ ...owner, pid }));
      });
    },
    owns(releaseId) {
      const owner = lockOwner(file);
      return owner?.releaseId === releaseId && owner.pid === process.pid;
    },
    release(releaseId) {
      change(() => {
        if (this.owns(releaseId)) fs.unlinkSync(file);
      });
    },
  };
}

function prepare(flags, pids, config, store) {
  const repo = fs.realpathSync(flags.repo);
  if (git(repo, 'rev-parse', '--show-toplevel') !== repo) fail('repo_root_required');
  const targetBranch = flags['target-branch'] ?? 'main';
  const baselineSha = resolve(repo, 'refs/heads/' + targetBranch);
  checkTree({ repo, targetBranch }, baselineSha);
  const candidateSha = resolve(repo, flags.candidate ?? 'HEAD');
  try { git(repo, 'merge-base', '--is-ancestor', baselineSha, candidateSha); }
  catch { fail('non_fast_forward'); }

  const configPath = fs.realpathSync(config.configPath);
  // A tracked config could otherwise change implicitly during a fast-forward.
  const relative = path.relative(repo, configPath);
  if (!relative.startsWith('..' + path.sep) &&
      (git(repo, 'ls-files', '--', relative) || git(repo, 'ls-tree', candidateSha, '--', relative))) {
    fail('tracked_config_blocked');
  }
  const state = path.resolve(config.state_dir);
  const backup = outside(repo, flags['backup-dir'] ?? path.join(state, 'release-backups'));
  const releases = path.join(state, 'releases');
  outside(repo, releases);
  const allowConfigPatchPath = flags['allow-config-patch'] === undefined ? null : path.resolve(flags['allow-config-patch']);
  const patch = readPatch(allowConfigPatchPath);
  const seconds = (key, fallback = 300) => {
    const n = Number(flags[key] ?? fallback);
    if (!(n > 0 && Number.isFinite(n * 1000))) fail('invalid_timeout');
    return n;
  };
  const releaseId = randomUUID();
  const job = { releaseId, repo, targetBranch, baselineSha, candidateSha, configPath,
    backupPath: path.join(backup, 'config.json.bak.' + releaseId), allowConfigPatchPath, patch,
    waitTimeoutSec: seconds('wait-timeout'), timeoutSec: seconds('timeout'), respawnTimeoutSec: seconds('respawn-timeout', 15),
    verifyCmd: flags['verify-cmd'] || '', allowColdStart: !!flags['allow-cold-start'],
    journalPath: path.join(releases, releaseId + '.json') };
  const { alive, pid } = store.getDaemonStatus();
  const managed = alive && pid === Number(process.env.AGENT_RELAY_DAEMON_PID);
  const detached = managed || flags.detached;
  const agent = process.env.AGENT_RELAY_TURN_AGENT;
  if (detached && agent) {
    const listener = store.readListenerState(agent);
    pids.push(...(listener?.running_pids || []));
    if (listener?.running_pid) pids.push(listener.running_pid);
  }
  job.waitPids = [...new Set(pids.map(Number))];
  if (job.waitPids.some(n => !Number.isSafeInteger(n) || n <= 1)) fail('invalid_wait_pid');
  if (managed) {
    job.waitPids = job.waitPids.filter(isPidAlive);
    if (!job.waitPids.length) fail('managed_worker_pid_missing');
  }
  return { job, detached };
}

function storeFor(config) {
  return new RelayStateStore({ stateDir: config.state_dir, attachmentDir: config.attachment_dir,
    quietStdout: true, readOnly: true });
}

async function launch(args) {
  const child = spawn(process.execPath, [bin, 'daemon', ...args],
    { detached: true, env: cleanEnv(), stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return child.pid;
}

function live(store) {
  const st = store.getDaemonStatus();
  return st.alive && isAgentRelayProcess(st.pid) && st.pid;
}

async function restart(job, store) {
  const { configPath, timeoutSec, respawnTimeoutSec } = job;
  const pid = live(store);
  if (!pid) {
    if (!job.allowColdStart || store.getDaemonStatus().alive) fail('daemon_not_running');
    await launch(['--config', configPath]);
    const next = await poll(() => live(store), 100, respawnTimeoutSec * 1000);
    if (!next) fail('cold_start_failed');
    return { ok: true, old_pid: 0, new_pid: next };
  }
  let result;
  try {
    result = JSON.parse(run(process.cwd(), process.execPath, [bin, 'daemon', 'reload', '--drain',
      '--config', configPath, '--timeout', String(timeoutSec), '--respawn-timeout', String(respawnTimeoutSec),
      '--json'], { timeout: (timeoutSec + respawnTimeoutSec + 10) * 1000 }));
  } catch (err) {
    fail(err.stdout ? JSON.parse(err.stdout).error : 'reload_failed');
  }
  if (!result.ok || result.old_pid !== pid || result.new_pid === pid || live(store) !== result.new_pid) fail('reload_failed');
  return result;
}

async function health(job, store, listeners) {
  const config = loadConfig(job.configPath);
  const doctor = await runDoctor({ config, configPath: job.configPath, repoRoot: job.repo });
  const summary = collectStatusSummary({ config, store });
  const doctorOk = doctor.ok && doctor.summary.fail === 0;
  const ok = doctorOk && summary.daemon.alive && !!live(store) &&
    listeners.every(id => summary.agents.some(a => a.id === id && a.alive && a.listener !== 'offline'));
  return { doctorOk, ok };
}
function summary(job) {
  return { release_id: job.releaseId, baseline_sha: job.baselineSha, candidate_sha: job.candidateSha,
    journal_path: job.journalPath, backup_path: job.backupPath };
}

function record(job, fields) {
  const entry = { ...summary(job), ...fields, updated_at: new Date().toISOString() };
  atomic(job.journalPath, JSON.stringify(entry, null, 2));
  return entry;
}

async function rollback(job, store, listeners, checkpoint) {
  const result = { attempted: true, restored_config: false, restored_branch: false, post_rollback_doctor_ok: false };
  const errors = [];
  // Independent restores: a conflicting edit must not prevent recovery of the other resource.
  if (checkpoint.configPatched) {
    try {
      if (read(job.configPath) !== checkpoint.configPatched) fail('config_moved');
      atomic(job.configPath, fs.readFileSync(job.backupPath));
      result.restored_config = true;
    } catch (err) { errors.push(err.message); }
  }
  if (checkpoint.branchUpdated) {
    try {
      checkTree(job, job.candidateSha);
      git(job.repo, 'reset', '--merge', job.baselineSha);
      checkTree(job, job.baselineSha);
      result.restored_branch = true;
    } catch (err) { errors.push(err.message); }
  }
  const needsRecovery = checkpoint.branchUpdated || Boolean(checkpoint.configPatched) ||
    checkpoint.daemonWasAlive || job.allowColdStart;
  try {
    if (needsRecovery && !errors.length) {
      result.reload = await restart({ ...job, allowColdStart: checkpoint.daemonWasAlive || job.allowColdStart }, store);
    }
  } catch (err) { errors.push(err.message); }
  try {
    const report = await health(job, store, listeners);
    result.post_rollback_doctor_ok = report.doctorOk;
    if (!report.ok) errors.push('rollback_health_failed');
  } catch (err) { errors.push(err.message); }
  const ok = errors.length === 0 && (!needsRecovery || Boolean(result.reload?.ok && live(store)));
  return { ...result, ok, error: errors.join(', ') || null };
}

export async function executeReleaseJob(job) {
  const { repo, configPath, baselineSha, candidateSha } = job;
  const checkpoint = { branchUpdated: false, configPatched: false };
  let store, listeners, reload;
  try {
    record(job, { status: 'waiting', wait_pids: job.waitPids });
    if (!await poll(() => !job.waitPids.some(isPidAlive), 100, job.waitTimeoutSec * 1000)) fail('wait_pid_timeout');
    const config = loadConfig(configPath);
    if (path.dirname(job.journalPath) !== path.resolve(config.state_dir, 'releases')) fail('invalid_release_job');
    store = storeFor(config);
    listeners = collectStatusSummary({ config, store }).agents.filter(a => a.runtime === 'wait-queue' && a.alive).map(a => a.id);
    if (read(configPath) !== read(job.backupPath)) fail('config_moved');
    record(job, { status: 'updating' });
    checkTree(job, baselineSha);
    try {
      git(repo, 'merge', '--ff-only', '--no-overwrite-ignore', candidateSha);
      checkpoint.branchUpdated = true;
      checkTree(job, candidateSha);
      if (job.allowConfigPatchPath) {
        const original = read(job.backupPath);
        if (read(configPath) !== original) fail('config_moved');
        const data = JSON.stringify(merge(JSON.parse(original), job.patch), null, 2) + '\n';
        atomic(configPath, data);
        checkpoint.configPatched = data;
      }
      checkpoint.daemonWasAlive = Boolean(live(store));
      reload = await restart(job, store);
      if (!(await health(job, store, listeners)).ok) fail('health_check_failed');
      if (job.verifyCmd) {
        try { run(repo, '/bin/sh', ['-c', job.verifyCmd], { env: { ...cleanEnv(), AGENT_RELAY_CONFIG: configPath } }); }
        catch { fail('verify_failed'); }
      }
      return record(job, { ok: true, status: 'succeeded', reload });
    } catch (err) {
      const recovery = await rollback(job, store, listeners, checkpoint);
      return record(job, { ok: false, status: recovery.ok ? 'rolled_back' : 'rollback_failed', error: err.message, reload, rollback: recovery });
    }
  } catch (err) {
    return record(job, { ok: false, status: 'failed', error: err.message });
  }
}

async function internal(file) {
  const job = json(file);
  if (!/^[a-f0-9-]{36}$/.test(job.releaseId) || path.basename(file) !== job.releaseId + '.job.json' ||
    path.basename(path.dirname(file)) !== 'releases' || job.journalPath !== file.replace(/\.job\.json$/, '.json') ||
    json(job.journalPath).status !== 'scheduled') fail('invalid_release_job');
  // Use the scheduled state directory even if the config changed before startup.
  const lock = releaseLock(storeFor({ state_dir: path.dirname(path.dirname(file)) }));
  // A fast runner can start before the parent publishes its PID.
  if (!await poll(() => lock.owns(job.releaseId), 25, 5000)) fail('release_lock_lost');
  try { return await executeReleaseJob(job); }
  finally {
    lock.release(job.releaseId);
    fs.rmSync(file, { force: true });
  }
}

export async function release(flags, pids = []) {
  let cleanup;
  try {
    if (flags['internal-run']) return await internal(flags['internal-run']);
    if (!flags.repo) fail('repo_required');
    const config = loadConfig(flags.config);
    const store = storeFor(config);
    const lock = releaseLock(store);
    const active = !flags['dry-run'] && lock.active();
    if (active) return active;
    const { job, detached } = prepare(flags, [...pids], config, store);
    if (!flags['dry-run']) {
      fs.mkdirSync(path.dirname(job.journalPath), { recursive: true, mode: 0o700 });
      const conflict = lock.acquire(job.releaseId);
      if (conflict) return conflict;
      cleanup = () => lock.release(job.releaseId);
    }
    preflight(job);
    checkTree(job, job.baselineSha);
    if (flags['dry-run']) return { ok: true, status: 'dry_run', ...summary(job), journal_path: null, backup_path: null };
    const backup = path.dirname(job.backupPath);
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    outside(job.repo, backup);
    atomic(job.backupPath, fs.readFileSync(job.configPath));
    if (!detached) return await executeReleaseJob(job);
    const file = job.journalPath.replace(/\.json$/, '.job.json');
    record(job, { status: 'scheduled' });
    try {
      atomic(file, JSON.stringify(job));
      const runner_pid = await launch(['release', '--internal-run', file]);
      lock.transfer(job.releaseId, runner_pid);
      cleanup = null;
      return { ok: true, mode: 'scheduled_out_of_band', ...summary(job), runner_pid };
    } catch (err) {
      fs.rmSync(file, { force: true });
      return record(job, { ok: false, status: 'failed', error: err.message });
    }
  } catch (err) {
    return { ok: false, error: err.message, detail: err.detail };
  } finally {
    cleanup?.();
  }
}
