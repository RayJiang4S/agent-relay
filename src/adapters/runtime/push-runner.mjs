import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { expandPath } from '../../core/config.mjs';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { isPidAlive } from '../../core/proc.mjs';
import { RuntimeAdapter } from '../interfaces.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendTail(cur, chunk, maxBytes = 65536) {
  const next = cur + String(chunk || '');
  return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
}

const CLI_ERR_NOISE_RE = /^(for more information\b|usage:|try ['"`]?--help)/i;

/**
 * Extract a concise, informative error summary from multi-line CLI stderr/stdout,
 * preferring explicit `error:`/`fatal:` lines over trailing clap help hints.
 */
export function summarizeProcessError(stderr, stdout, exitCode = 1) {
  const raw = String(stderr || '').trim() || String(stdout || '').trim();
  if (!raw) return `exit_code=${exitCode}`;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return `exit_code=${exitCode}`;

  const errIdx = lines.findIndex((l) => /^(error|fatal|exception)\b[:\s]/i.test(l));
  if (errIdx >= 0) {
    const picked = [lines[errIdx]];
    if (errIdx + 1 < lines.length && !CLI_ERR_NOISE_RE.test(lines[errIdx + 1])) {
      picked.push(lines[errIdx + 1]);
    }
    return picked.join(' | ').slice(0, 200);
  }

  const meaningful = lines.filter((l) => !CLI_ERR_NOISE_RE.test(l));
  if (meaningful.length > 0) {
    return meaningful.slice(0, 2).join(' | ').slice(0, 200);
  }
  return lines[lines.length - 1].slice(0, 200);
}

function tryParseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractTextField(obj) {
  for (const key of ['result', 'response', 'text', 'output', 'message']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  if (typeof obj.content === 'string' && obj.content.trim()) {
    return obj.content.trim();
  }
  if (Array.isArray(obj.content)) {
    const joined = obj.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
    if (joined) return joined;
  }
  return '';
}

function extractSessionId(obj) {
  for (const key of ['session_id', 'conversation_id', 'conversationId', 'sessionId', 'thread_id', 'threadId']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return '';
}

function readNonEmptyOutputFile(outputFile) {
  if (!outputFile) return '';
  try {
    if (fs.existsSync(outputFile)) {
      const content = fs.readFileSync(outputFile, 'utf8').trim();
      if (content) return content;
    }
  } catch {}
  return '';
}

export const AUTO_REPLY_DIRECTIVE =
  '[RELAY_AUTO_REPLY]: Output ONLY your final reply text directly. Do NOT call agent-relay reply or send commands yourself (the daemon delivers text/voice automatically). If input_mode=voice, inspect the attached audio file first and answer concisely in natural spoken phrasing.';

/**
 * Extract reply text, resume session ID, and structured error from a headless CLI stdout payload.
 */
export function extractPushResult(stdout, outputFormat = '', outputFile = '') {
  const fileText = readNonEmptyOutputFile(outputFile);
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { replyText: fileText, sessionId: '', error: '' };

  if (outputFormat === 'json' || outputFormat === 'jsonl' || trimmed.startsWith('{')) {
    const obj = tryParseJsonObject(trimmed);
    if (obj) {
      let error = '';
      if (typeof obj.error === 'string' && obj.error.trim()) {
        error = obj.error.trim();
      } else if (typeof obj.status === 'string' && obj.status.trim().toUpperCase() === 'ERROR') {
        error = 'runtime returned status=ERROR';
      } else if (obj.is_error === true) {
        error =
          extractTextField(obj) ||
          (typeof obj.subtype === 'string' && obj.subtype.trim()) ||
          'runtime returned is_error=true';
      }
      return {
        replyText: fileText || extractTextField(obj),
        sessionId: extractSessionId(obj),
        error,
      };
    }

    const lines = trimmed.split(/\r?\n/);
    let sessionId = '';
    let replyText = '';
    let error = '';
    let parsedAny = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) continue;
      const item = tryParseJsonObject(line);
      if (!item) continue;
      parsedAny = true;

      if (item.type === 'thread.started' && typeof item.thread_id === 'string' && item.thread_id.trim()) {
        sessionId = item.thread_id.trim();
      } else {
        const sid = extractSessionId(item);
        if (sid) sessionId = sid;
      }

      if (item.type === 'item.completed' && item.item?.type === 'agent_message' && typeof item.item.text === 'string' && item.item.text.trim()) {
        replyText = item.item.text.trim();
      } else {
        const txt = extractTextField(item);
        if (txt) replyText = txt;
      }

      if (item.type === 'error') {
        const msg = typeof item.message === 'string' ? item.message : typeof item.error === 'string' ? item.error : '';
        if (msg.trim()) error = msg.trim();
      } else if (item.type === 'turn.failed') {
        const msg = typeof item.error?.message === 'string'
          ? item.error.message
          : typeof item.error === 'string'
            ? item.error
            : 'turn.failed';
        if (msg.trim()) error = msg.trim();
      } else if (typeof item.error === 'string' && item.error.trim()) {
        error = item.error.trim();
      } else if (typeof item.status === 'string' && item.status.trim().toUpperCase() === 'ERROR') {
        error = 'runtime returned status=ERROR';
      } else if (item.is_error === true && !error) {
        error =
          extractTextField(item) ||
          (typeof item.subtype === 'string' && item.subtype.trim()) ||
          'runtime returned is_error=true';
      }
    }

    if (parsedAny) {
      return {
        replyText: fileText || replyText,
        sessionId,
        error,
      };
    }
  }

  return { replyText: fileText || trimmed, sessionId: '', error: '' };
}

function buildSystemPromptPrefix(agentCfg) {
  const opts = agentCfg?.runtime_options || {};
  const parts = [];
  if (opts.system_prompt_file) {
    const p = expandPath(String(opts.system_prompt_file));
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8').trim();
      if (content) parts.push(content);
    }
  }
  if (opts.system_prompt_prefix) {
    const prefix = String(opts.system_prompt_prefix).trim();
    if (prefix) parts.push(prefix);
  }
  return parts.join('\n\n');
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
 * Base class for headless push RuntimeAdapters (`agy-cli`, `grok-cli`, `codex-queue`, `codex-exec`).
 * Enforces per-agent serial execution via a cross-process lockfile, merges rapid bursts,
 * cleans up temp prompt files, and records structured health telemetry in `listeners/<id>.json`.
 */
export class PushRuntimeAdapter extends RuntimeAdapter {
  constructor(name) {
    super(name, 'push');
    this._activeWorkers = new Set();
    this._onReplyByAgent = new Map();
    this._onErrorByAgent = new Map();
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
    if (typeof opts.onReply === 'function') {
      this._onReplyByAgent.set(agentId, opts.onReply);
    }
    if (typeof opts.onError === 'function') {
      this._onErrorByAgent.set(agentId, opts.onError);
    }
    const effectiveOnReply = typeof opts.onReply === 'function' ? opts.onReply : this._onReplyByAgent.get(agentId);
    const effectiveOnError = typeof opts.onError === 'function' ? opts.onError : this._onErrorByAgent.get(agentId);

    if (opts.awaitCompletion) {
      await this._drainWithLock(agentId, agentCfg, store, {
        debounceMs: 0,
        throwOnError: true,
        onReply: effectiveOnReply,
        onError: effectiveOnError,
      });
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

    this._launchBackgroundWorker(agentId, agentCfg, store, effectiveOnReply, effectiveOnError);
    return {
      delivered: 'dispatched',
      status: this.getStatus(agentId, agentCfg, store),
    };
  }

  triggerDrain(agentId, agentCfg, store, opts = {}) {
    if (typeof opts.onReply === 'function') {
      this._onReplyByAgent.set(agentId, opts.onReply);
    }
    if (typeof opts.onError === 'function') {
      this._onErrorByAgent.set(agentId, opts.onError);
    }
    if (store.peekCount(agentId) === 0 || this._activeWorkers.has(agentId)) {
      return false;
    }
    this._launchBackgroundWorker(
      agentId,
      agentCfg,
      store,
      typeof opts.onReply === 'function' ? opts.onReply : this._onReplyByAgent.get(agentId),
      typeof opts.onError === 'function' ? opts.onError : this._onErrorByAgent.get(agentId)
    );
    return true;
  }

  _launchBackgroundWorker(agentId, agentCfg, store, onReply, onError) {
    if (this._activeWorkers.has(agentId)) return;
    this._activeWorkers.add(agentId);
    const debounceMs = Number(agentCfg?.runtime_options?.debounce_ms ?? 250);
    this._drainWithLock(agentId, agentCfg, store, {
      debounceMs,
      throwOnError: false,
      onReply: typeof onReply === 'function' ? onReply : this._onReplyByAgent.get(agentId),
      onError: typeof onError === 'function' ? onError : this._onErrorByAgent.get(agentId),
    })
      .catch((err) => {
        store.log(`PUSH_WORKER_ERR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
      })
      .finally(() => {
        this._activeWorkers.delete(agentId);
        if (store.peekCount(agentId) > 0) {
          setImmediate(() =>
            this._launchBackgroundWorker(
              agentId,
              agentCfg,
              store,
              this._onReplyByAgent.get(agentId),
              this._onErrorByAgent.get(agentId)
            )
          );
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

  async _drainWithLock(agentId, agentCfg, store, { debounceMs = 0, throwOnError = false, onReply = null, onError = null } = {}) {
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

        const batchText = formatInboundBatch(items);
        const sysPrefix = buildSystemPromptPrefix(agentCfg);
        const autoReplyPrefix = agentCfg?.runtime_options?.auto_reply === true ? AUTO_REPLY_DIRECTIVE : '';
        const prompt = [sysPrefix, autoReplyPrefix, batchText].filter(Boolean).join('\n\n');
        const startedAt = Date.now();
        const prev = store.readListenerState(agentId) || {};
        const lastThreadId =
          [...items]
            .reverse()
            .find((it) => it && typeof it.thread_id === 'string' && it.thread_id.trim())
            ?.thread_id.trim() || '';
        const effectiveOnError = typeof onError === 'function' ? onError : this._onErrorByAgent.get(agentId);
        let spec = null;
        let recordedResult = false;

        try {
          spec = await this.buildCommand({ agentId, agentCfg, prompt, items, store, prevState: prev });
          const timeoutMs = Number(spec.timeoutMs ?? agentCfg?.runtime_options?.timeout_ms ?? 300_000);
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
          const parsed =
            res.code === 0 && !res.timedOut
              ? extractPushResult(res.stdout, spec.outputFormat || agentCfg?.runtime_options?.output_format, spec.outputFile)
              : { replyText: '', sessionId: '', error: '' };
          const ok = res.code === 0 && !res.timedOut && !parsed.error;
          const errMsg = ok
            ? ''
            : res.timedOut
              ? `timeout(${timeoutMs}ms)`
              : parsed.error
                ? parsed.error.slice(0, 200)
                : summarizeProcessError(res.stderr, res.stdout, res.code);
          const isEphemeral = spec.ephemeral === true;
          const nextSessionId = isEphemeral ? (prev.session_id || '') : (parsed.sessionId || prev.session_id || '');
          let nextThreadSessions = prev.thread_sessions && typeof prev.thread_sessions === 'object' ? { ...prev.thread_sessions } : undefined;
          if (!isEphemeral && parsed.sessionId && lastThreadId) {
            nextThreadSessions = { ...(nextThreadSessions || {}) };
            nextThreadSessions[lastThreadId] = {
              session_id: parsed.sessionId,
              ...(spec.sessionMeta && typeof spec.sessionMeta === 'object' ? spec.sessionMeta : {}),
              updated_at: finishedAt,
            };
            const entries = Object.entries(nextThreadSessions);
            if (entries.length > 50) {
              entries.sort((a, b) => Number(a[1]?.updated_at || 0) - Number(b[1]?.updated_at || 0));
              for (let k = 0; k < entries.length - 50; k++) {
                delete nextThreadSessions[entries[k][0]];
              }
            }
          }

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
            ...(nextSessionId ? { session_id: nextSessionId } : {}),
            ...(nextThreadSessions ? { thread_sessions: nextThreadSessions } : {}),
            updated_at: finishedAt,
          });
          recordedResult = true;

          if (ok) {
            store.log(`PUSH_OK agent=${agentId} runtime=${this.name} items=${items.length} dur=${durationMs}ms`);
            const effectiveOnReply = typeof onReply === 'function' ? onReply : this._onReplyByAgent.get(agentId);
            if (
              agentCfg?.runtime_options?.auto_reply === true &&
              parsed.replyText &&
              parsed.replyText !== 'NO_REPLY' &&
              typeof effectiveOnReply === 'function'
            ) {
              try {
                await effectiveOnReply({
                  agentId,
                  agentCfg,
                  items,
                  replyText: parsed.replyText,
                  sessionId: parsed.sessionId || nextSessionId,
                  store,
                });
              } catch (replyErr) {
                store.log(`PUSH_AUTOREPLY_ERR agent=${agentId} ${replyErr?.message || replyErr}`);
              }
            }
          } else {
            store.log(`PUSH_ERROR agent=${agentId} runtime=${this.name} code=${res.code} dur=${durationMs}ms err=${errMsg}`);
            if (agentCfg?.runtime_options?.auto_reply === true && typeof effectiveOnError === 'function') {
              try {
                await effectiveOnError({
                  agentId,
                  agentCfg,
                  items,
                  error: errMsg,
                  code: Number.isInteger(res.code) ? res.code : 1,
                  timedOut: Boolean(res.timedOut),
                  store,
                });
              } catch (errCbErr) {
                store.log(`PUSH_AUTOERROR_ERR agent=${agentId} ${errCbErr?.message || errCbErr}`);
              }
            }
            if (throwOnError) {
              throw new Error(`${this.name} failed (${errMsg})`);
            }
          }
        } catch (err) {
          if (!recordedResult) {
            const finishedAt = Date.now();
            const curPrev = store.readListenerState(agentId) || prev;
            const errMsg = String(err?.message || err).slice(0, 200);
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
              last_error: errMsg,
              ...(curPrev.session_id ? { session_id: curPrev.session_id } : {}),
              ...(curPrev.thread_sessions ? { thread_sessions: curPrev.thread_sessions } : {}),
              updated_at: finishedAt,
            });
            store.log(`PUSH_ERROR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
            if (agentCfg?.runtime_options?.auto_reply === true && typeof effectiveOnError === 'function') {
              try {
                await effectiveOnError({
                  agentId,
                  agentCfg,
                  items,
                  error: errMsg,
                  code: 1,
                  timedOut: false,
                  store,
                });
              } catch (errCbErr) {
                store.log(`PUSH_AUTOERROR_ERR agent=${agentId} ${errCbErr?.message || errCbErr}`);
              }
            }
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

      child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk, 65536); });
      child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk, 8192); });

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
