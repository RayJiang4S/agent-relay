import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { isPidAlive } from '../../core/proc.mjs';
import { RuntimeAdapter } from '../interfaces.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendTail(cur, chunk, maxBytes = 4096) {
  const next = cur + String(chunk || '');
  return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
}

function healthSummary(st) {
  if (!st || typeof st !== 'object') {
    return {
      runs_total: 0,
      consecutive_failures: 0,
    };
  }
  return {
    runs_total: Number(st.runs_total || 0),
    consecutive_failures: Number(st.consecutive_failures || 0),
    ...(st.last_run_at ? { last_run_at: st.last_run_at } : {}),
    ...(Number.isFinite(st.last_duration_ms) ? { last_duration_ms: st.last_duration_ms } : {}),
    ...(Number.isInteger(st.last_exit_code) ? { last_exit_code: st.last_exit_code } : {}),
    ...(st.last_error ? { last_error: st.last_error } : {}),
  };
}

/**
 * Base class for headless push RuntimeAdapters (`agy-cli`, `grok-cli`, `codex-queue`).
 * Enforces per-agent serial execution via a cross-process lockfile, merges rapid bursts,
 * cleans up temp prompt files, and records structured health telemetry in `listeners/<id>.json`.
 */
export class PushRuntimeAdapter extends RuntimeAdapter {
  constructor(name) {
    super(name, 'push');
    this._activeWorkers = new Set();
  }

  getStatus(agentId, _agentCfg, store) {
    const st = store.readListenerState(agentId);
    const health = healthSummary(st);
    if (st && Number.isInteger(st.running_pid) && st.running_pid > 1 && isPidAlive(st.running_pid)) {
      return {
        alive: true,
        mode: 'running',
        pid: st.running_pid,
        runtime_mode: 'push',
        ...health,
      };
    }
    return {
      alive: true,
      mode: health.consecutive_failures > 0 ? `degraded(${health.consecutive_failures})` : 'ready',
      runtime_mode: 'push',
      ...health,
    };
  }

  /**
   * Subclasses implement `buildCommand({ agentId, agentCfg, prompt, items, store })`
   * returning `{ bin, args, cwd, env?, stdinText?, cleanup? }`.
   */
  async buildCommand(_ctx) {
    throw new Error(`PushRuntimeAdapter(${this.name}).buildCommand() not implemented`);
  }

  async deliver(agentId, agentCfg, envelope, store, opts = {}) {
    store.enqueue(agentId, envelope);

    if (opts.awaitCompletion) {
      await this._drainWithLock(agentId, agentCfg, store, { debounceMs: 0, throwOnError: true });
      return {
        delivered: 'executed',
        status: this.getStatus(agentId, agentCfg, store),
      };
    }

    if (this._activeWorkers.has(agentId)) {
      return {
        delivered: 'queued',
        status: this.getStatus(agentId, agentCfg, store),
      };
    }

    this._launchBackgroundWorker(agentId, agentCfg, store);
    return {
      delivered: 'dispatched',
      status: this.getStatus(agentId, agentCfg, store),
    };
  }

  _launchBackgroundWorker(agentId, agentCfg, store) {
    if (this._activeWorkers.has(agentId)) return;
    this._activeWorkers.add(agentId);
    const debounceMs = Number(agentCfg?.runtime_options?.debounce_ms ?? 250);
    this._drainWithLock(agentId, agentCfg, store, { debounceMs, throwOnError: false })
      .catch((err) => {
        store.log(`PUSH_WORKER_ERR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
      })
      .finally(() => {
        this._activeWorkers.delete(agentId);
        if (store.peekCount(agentId) > 0) {
          setImmediate(() => this._launchBackgroundWorker(agentId, agentCfg, store));
        }
      });
  }

  async _acquireRunLock(agentId, store, { timeoutMs = 120_000, staleMs = 360_000 } = {}) {
    store.ensureDirs();
    // Reuse listenerPath validation so unsafe agentId is rejected cleanly
    const stateFile = store.listenerPath(agentId);
    const lockPath = `${path.dirname(stateFile)}/${path.basename(stateFile, '.json')}.run.lock`;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        fs.closeSync(fd);
        fd = null;
        return () => {
          try { fs.unlinkSync(lockPath); } catch {}
        };
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
        if (!err || err.code !== 'EEXIST') throw err;

        let stale = false;
        try {
          const stat = fs.statSync(lockPath);
          const ownerPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
          if ((Number.isInteger(ownerPid) && ownerPid > 1 && !isPidAlive(ownerPid)) || Date.now() - stat.mtimeMs > staleMs) {
            stale = true;
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') continue;
        }
        if (stale) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for push run lock: ${lockPath}`);
        }
        await sleep(25);
      }
    }
  }

  async _drainWithLock(agentId, agentCfg, store, { debounceMs = 0, throwOnError = false } = {}) {
    const release = await this._acquireRunLock(agentId, store);
    let firstRound = true;
    try {
      while (store.peekCount(agentId) > 0) {
        if (firstRound && debounceMs > 0) {
          await sleep(debounceMs);
        }
        firstRound = false;
        const items = store.drain(agentId);
        if (items.length === 0) break;

        const prompt = formatInboundBatch(items);
        const startedAt = Date.now();
        const prev = store.readListenerState(agentId) || {};
        let spec = null;
        let recordedResult = false;

        try {
          spec = await this.buildCommand({ agentId, agentCfg, prompt, items, store });
          const timeoutMs = Number(agentCfg?.runtime_options?.timeout_ms ?? 300_000);
          const res = await this._execCommand(spec, {
            timeoutMs,
            onSpawn: (pid) => {
              store.writeListenerState(agentId, {
                ...prev,
                mode: 'push',
                runtime: this.name,
                running_pid: pid,
                started_at: startedAt,
                updated_at: Date.now(),
              });
            },
          });

          const finishedAt = Date.now();
          const durationMs = finishedAt - startedAt;
          const ok = res.code === 0 && !res.timedOut;
          const errMsg = ok
            ? ''
            : (res.timedOut
                ? `timeout(${timeoutMs}ms)`
                : (res.stderr.trim() || res.stdout.trim() || `exit_code=${res.code}`).split(/\r?\n/).slice(-1)[0].slice(0, 200));

          store.writeListenerState(agentId, {
            ...prev,
            mode: 'push',
            runtime: this.name,
            running_pid: 0,
            last_run_at: finishedAt,
            last_duration_ms: durationMs,
            last_exit_code: Number.isInteger(res.code) ? res.code : 1,
            runs_total: Number(prev.runs_total || 0) + 1,
            consecutive_failures: ok ? 0 : Number(prev.consecutive_failures || 0) + 1,
            last_error: errMsg,
            updated_at: finishedAt,
          });
          recordedResult = true;

          if (ok) {
            store.log(`PUSH_OK agent=${agentId} runtime=${this.name} items=${items.length} dur=${durationMs}ms`);
          } else {
            store.log(`PUSH_ERROR agent=${agentId} runtime=${this.name} code=${res.code} dur=${durationMs}ms err=${errMsg}`);
            if (throwOnError) {
              throw new Error(`${this.name} failed (${errMsg})`);
            }
          }
        } catch (err) {
          if (!recordedResult) {
            const finishedAt = Date.now();
            const curPrev = store.readListenerState(agentId) || prev;
            store.writeListenerState(agentId, {
              ...curPrev,
              mode: 'push',
              runtime: this.name,
              running_pid: 0,
              last_run_at: finishedAt,
              last_duration_ms: finishedAt - startedAt,
              last_exit_code: 1,
              runs_total: Number(curPrev.runs_total || 0) + 1,
              consecutive_failures: Number(curPrev.consecutive_failures || 0) + 1,
              last_error: String(err?.message || err).slice(0, 200),
              updated_at: finishedAt,
            });
            store.log(`PUSH_ERROR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
          }
          if (throwOnError) throw err;
        } finally {
          if (spec && typeof spec.cleanup === 'function') {
            try { spec.cleanup(); } catch {}
          }
        }
      }
    } finally {
      release();
    }
  }

  _execCommand(spec, { timeoutMs = 300_000, onSpawn } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(spec.bin, spec.args, {
        cwd: spec.cwd || process.cwd(),
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (child.pid && typeof onSpawn === 'function') {
        try { onSpawn(child.pid); } catch {}
      }

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let killTimer = null;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 2000);
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
      child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve({ code: code ?? 1, stdout, stderr, timedOut });
      });

      child.stdin?.on('error', () => {});
      try {
        if (spec.stdinText !== undefined) {
          child.stdin?.end(String(spec.stdinText));
        } else {
          child.stdin?.end();
        }
      } catch {}
    });
  }
}
