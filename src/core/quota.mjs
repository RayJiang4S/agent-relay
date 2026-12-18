import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandPath } from './config.mjs';

const VALID_ENGINES = ['agy', 'codex', 'grok'];
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const inFlightProbes = new Map();

function finiteNumber(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
}

export function runSingleFlight(key, fn) {
  if (inFlightProbes.has(key)) return inFlightProbes.get(key);
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (inFlightProbes.get(key) === promise) inFlightProbes.delete(key);
    });
  inFlightProbes.set(key, promise);
  return promise;
}

export function killProcessGroup(child) {
  if (!child?.pid) return () => {};
  const tryKill = (sig) => {
    if (process.platform !== 'win32') {
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch {}
    }
    try {
      child.kill(sig);
      return true;
    } catch {}
    return false;
  };
  tryKill('SIGTERM');
  const hardTimer = setTimeout(() => tryKill('SIGKILL'), 1000);
  hardTimer.unref?.();
  return () => clearTimeout(hardTimer);
}

function isExecutableFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function expandHomeRef(raw, homeDir) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(homeDir, s.slice(2));
  return s;
}

function findInDirs(cmdName, dirs) {
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, cmdName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return '';
}

function resolveExecutable(explicit, agentBin, defaultName, fallbackPaths, { env = process.env, homeDir } = {}) {
  const resolvedHome = homeDir || env?.HOME || os.homedir();
  const pathDirs = String(env?.PATH || '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const candidateRaw of [explicit, agentBin]) {
    const trimmed = typeof candidateRaw === 'string' ? candidateRaw.trim() : '';
    if (!trimmed) continue;
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.startsWith('~')) {
      return expandHomeRef(trimmed, resolvedHome);
    }
    const onPath = findInDirs(trimmed, pathDirs);
    if (onPath) return onPath;
    if (trimmed === defaultName) {
      for (const fallback of fallbackPaths) {
        const expanded = expandHomeRef(fallback, resolvedHome);
        if (isExecutableFile(expanded)) return expanded;
      }
    }
    return trimmed;
  }

  const onDefaultPath = findInDirs(defaultName, pathDirs);
  if (onDefaultPath) return onDefaultPath;
  for (const fallback of fallbackPaths) {
    const expanded = expandHomeRef(fallback, resolvedHome);
    if (isExecutableFile(expanded)) return expanded;
  }
  return defaultName;
}

export function resolveQuotaBins(config = {}, { env = process.env, homeDir } = {}) {
  const bins = config?.quota?.bins || {};
  const agents = Object.values(config?.agents || {});
  const findRuntimeBin = (runtimeName) => {
    for (const agent of agents) {
      if (agent?.runtime === runtimeName && typeof agent?.runtime_options?.bin === 'string' && agent.runtime_options.bin.trim()) {
        return agent.runtime_options.bin.trim();
      }
    }
    return '';
  };
  const opts = { env, homeDir };
  return {
    agyBin: resolveExecutable(bins.agy, findRuntimeBin('agy-cli'), 'agy', [
      '~/.local/bin/agy',
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
    ], opts),
    codexBin: resolveExecutable(bins.codex, findRuntimeBin('codex-exec'), 'codex', [
      '~/.local/bin/codex',
      '~/.codex/bin/codex',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ], opts),
    grokBin: resolveExecutable(bins.grok, findRuntimeBin('grok-cli'), 'grok', [
      '~/.grok/bin/grok',
      '~/.local/bin/grok',
      '/opt/homebrew/bin/grok',
      '/usr/local/bin/grok',
    ], opts),
  };
}

export function readQuotaHint(config, { nowMs = Date.now() } = {}) {
  const quota = config?.quota;
  if (!quota?.hint_file) return '';
  try {
    const filePath = expandPath(quota.hint_file);
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const ageLimit = Number(quota.hint_max_age_sec);
    const maxAgeSec = Number.isFinite(ageLimit) && ageLimit > 0 ? ageLimit : 86400;
    const updated = doc.updated_at;
    const tsMs = updated == null ? fs.statSync(filePath).mtimeMs
      : typeof updated === 'string' ? Date.parse(updated) : updated;
    if (!Number.isFinite(tsMs) || nowMs - tsMs > maxAgeSec * 1000) return '';

    const mode = typeof doc.mode === 'string' ? doc.mode.trim().toLowerCase() : '';
    if (mode === 'normal' && !doc.hint_line) return '';
    const hintLine = typeof doc.hint_line === 'string' ? doc.hint_line.replace(/[\r\n]+/g, ' ').trim() : '';
    return hintLine ? `[QUOTA_HINT] ${hintLine}` : '';
  } catch {
    return '';
  }
}

export function inferWindowSeconds(windowLabel) {
  const s = String(windowLabel || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'weekly' || s === 'week' || s === '1w') return 7 * 24 * 3600;
  if (s === 'daily' || s === 'day' || s === '24h' || s === '1d') return 24 * 3600;
  const m = s.match(/^(\d+)\s*([mhdw])$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : m[2] === 'd' ? 86400 : 604800;
  return n * unit;
}

/**
 * Compute purely objective time-remaining and mathematical pace metrics for a quota window.
 * No subjective status labels or routing thresholds are attached.
 */
export function computeWindowPacing({ remainingPercent, resetMs, windowSeconds, now = Date.now() }) {
  const hasReset = Number.isFinite(resetMs);
  const resetPassed = hasReset ? resetMs <= now : false;
  const resetsInSeconds = hasReset ? Math.max(0, Math.round((resetMs - now) / 1000)) : null;
  const validWindow = Number.isFinite(windowSeconds) && windowSeconds > 0 ? Math.round(windowSeconds) : null;

  let windowRemainingPercent = null;
  if (hasReset && validWindow) {
    if (resetPassed || resetsInSeconds === 0) {
      windowRemainingPercent = 0;
    } else {
      windowRemainingPercent = Math.round(Math.min(100, Math.max(0, (resetsInSeconds / validWindow) * 100)) * 10) / 10;
    }
  }

  let paceRatio = null;
  if (
    hasReset &&
    validWindow &&
    !resetPassed &&
    Number.isFinite(remainingPercent) &&
    windowRemainingPercent !== null &&
    windowRemainingPercent > 0
  ) {
    paceRatio = Math.round((remainingPercent / windowRemainingPercent) * 100) / 100;
  }

  return {
    resets_in_seconds: resetsInSeconds,
    window_seconds: validWindow,
    window_remaining_percent: windowRemainingPercent,
    pace_ratio: paceRatio,
    reset_passed: resetPassed,
  };
}

function runCliCommand(bin, args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          errnoCode: err && typeof err.code === 'string' ? err.code : '',
          error: err ? err.message : '',
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function walkFiles(dir, matchFn, maxDepth, out = [], depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const fullPath = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(fullPath, matchFn, maxDepth, out, depth + 1);
    } else if (ent.isFile() && matchFn(ent.name, fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function readTailOrFull(filePath, fileSize, maxTailBytes = 262_144) {
  if (fileSize <= maxTailBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const start = Math.max(0, fileSize - maxTailBytes);
    const len = fileSize - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const raw = buf.toString('utf8');
    const nlIdx = raw.indexOf('\n');
    return nlIdx >= 0 ? raw.slice(nlIdx + 1) : raw;
  } finally {
    fs.closeSync(fd);
  }
}

export async function collectAgyQuota({ agyBin = 'agy', timeoutMs = 10_000, now = Date.now() } = {}) {
  const source = 'cli:agy usage --json';
  const res = await runCliCommand(agyBin, ['usage', '--json'], timeoutMs);
  if (res.errnoCode === 'ENOENT') {
    return { status: 'unavailable', source, error: 'agy binary not found' };
  }
  if (!res.ok) {
    const detail = (res.stderr || res.stdout || res.error || `exit=${res.code}`).trim().slice(0, 200);
    return { status: 'error', source, error: detail };
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch (err) {
    return { status: 'error', source, error: `invalid JSON from agy usage: ${err.message}` };
  }
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    return { status: 'error', source, error: 'unexpected agy usage JSON structure' };
  }

  const groups = rawGroups.map((g) => ({
    name: String(g?.name || ''),
    buckets: (Array.isArray(g?.buckets) ? g.buckets : []).map((b) => {
      const frac = Number(b?.remaining_fraction);
      const pct = Number.isFinite(frac) ? Math.round(frac * 1000) / 10 : null;
      const resetTime = b?.reset_time ? String(b.reset_time) : null;
      const resetMs = resetTime ? Date.parse(resetTime) : NaN;
      const windowLabel = String(b?.window || '');
      const pacing = computeWindowPacing({
        remainingPercent: pct,
        resetMs,
        windowSeconds: inferWindowSeconds(windowLabel),
        now,
      });
      return {
        id: String(b?.id || ''),
        name: String(b?.name || ''),
        window: windowLabel,
        remaining_percent: pct,
        remaining_fraction: Number.isFinite(frac) ? frac : null,
        reset_time: resetTime,
        ...pacing,
      };
    }),
  }));

  return {
    status: 'ok',
    source,
    observed_at: new Date(now).toISOString(),
    groups,
  };
}

function extractLatestRateLimitFromText(text, fallbackMs) {
  const lines = text.split(/\r?\n/);
  let latest = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('rate_limits') || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === 'event_msg' && obj?.payload?.type === 'token_count' && obj?.payload?.rate_limits) {
      const parsedMs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      const observedMs = Number.isFinite(parsedMs) ? parsedMs : fallbackMs;
      if (!latest || observedMs > latest.observedMs) {
        latest = { observedMs, rateLimits: obj.payload.rate_limits };
      }
    }
  }
  return latest;
}

function mapCodexWindow(id, win, now) {
  if (!win || typeof win !== 'object') return null;
  const used = finiteNumber(win.usedPercent ?? win.used_percent);
  const remaining = used !== null ? Math.max(0, Math.round((100 - used) * 10) / 10) : null;
  const resetsAtSec = finiteNumber(win.resetsAt ?? win.resets_at);
  const resetMs = resetsAtSec !== null ? (resetsAtSec > 1e12 ? resetsAtSec : resetsAtSec * 1000) : NaN;
  const windowMinutes = finiteNumber(win.windowDurationMins ?? win.window_minutes);
  const windowSeconds = windowMinutes && windowMinutes > 0 ? Math.round(windowMinutes * 60) : null;
  const pacing = computeWindowPacing({
    remainingPercent: remaining,
    resetMs,
    windowSeconds,
    now,
  });
  return {
    id,
    window_minutes: windowMinutes,
    used_percent: used,
    remaining_percent: remaining,
    reset_time: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
    ...pacing,
  };
}

export async function collectCodexAppServerQuota({
  codexBin = 'codex',
  timeoutMs = 8_000,
  now = Date.now(),
} = {}) {
  const source = 'cli:codex app-server';
  const bin = String(codexBin || '').trim();
  if (!bin) return { status: 'unavailable', source, live_status: 'unavailable', error: 'missing codex binary' };

  return runSingleFlight(`codex:${bin}`, () => new Promise((resolve) => {
    const budget = Math.max(1000, Number(timeoutMs) || 8_000);
    let child;
    let settled = false;
    let buffer = '';
    let sentRead = false;
    let clearHardKill = () => {};

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin?.end(); } catch {}
      clearHardKill = killProcessGroup(child);
      resolve(payload);
    };

    try {
      child = spawn(bin, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ status: 'error', source, live_status: 'error', error: err?.message || String(err) });
      return;
    }

    const timer = setTimeout(() => {
      finish({ status: 'error', source, live_status: 'timeout', error: `codex app-server timed out after ${budget}ms` });
    }, budget);
    timer.unref?.();

    const writeMsg = (obj) => {
      if (!settled && child.stdin?.writable) {
        try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
      }
    };

    child.on('error', (err) => {
      finish({
        status: err?.code === 'ENOENT' ? 'unavailable' : 'error',
        source,
        live_status: err?.code === 'ENOENT' ? 'unavailable' : 'error',
        error: err?.code === 'ENOENT' ? 'codex binary not found' : err?.message || String(err),
      });
    });

    child.on('close', (code) => {
      clearHardKill();
      if (!settled) {
        finish({ status: 'error', source, live_status: 'error', error: `codex app-server exited (${code ?? 'null'}) before rateLimits response` });
      }
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && !sentRead) {
          if (msg.error) {
            finish({ status: 'error', source, live_status: 'error', error: msg.error.message || 'initialize failed' });
            return;
          }
          sentRead = true;
          writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });
          writeMsg({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ status: 'error', source, live_status: 'error', error: msg.error.message || 'account/rateLimits/read failed' });
            return;
          }
          const result = msg.result || {};
          const rl = result.rateLimits || (result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object'
            ? Object.values(result.rateLimitsByLimitId)[0]
            : null);
          if (!rl || typeof rl !== 'object') {
            finish({ status: 'error', source, live_status: 'error', error: 'codex app-server returned empty rateLimits' });
            return;
          }
          const windows = [
            mapCodexWindow('primary', rl.primary, now),
            mapCodexWindow('secondary', rl.secondary, now),
          ].filter(Boolean);
          if (windows.length === 0) {
            finish({ status: 'error', source, live_status: 'error', error: 'codex app-server returned no quota windows' });
            return;
          }
          const stale = windows.every((w) => w.reset_passed === true);
          const credits = rl.credits
            ? {
                has_credits: Boolean(rl.credits.hasCredits ?? rl.credits.has_credits),
                unlimited: Boolean(rl.credits.unlimited),
                balance: rl.credits.balance ?? null,
              }
            : null;
          finish({
            status: 'ok',
            source,
            live_status: 'ok',
            observed_at: new Date(now).toISOString(),
            age_seconds: 0,
            stale,
            ...(stale ? { stale_reason: 'reset_passed' } : {}),
            plan_type: (rl.planType || rl.plan_type) ? String(rl.planType || rl.plan_type) : null,
            limit_id: (rl.limitId || rl.limit_id) ? String(rl.limitId || rl.limit_id) : null,
            windows,
            credits,
          });
          return;
        }
      }
    });

    writeMsg({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-relay', version: '0.1' } } });
  }));
}

export async function collectCodexQuota({
  codexBin = 'codex',
  codexHome,
  timeoutMs = 8_000,
  cacheMaxAgeSeconds = 86_400,
  now = Date.now(),
  disableLive = false,
} = {}) {
  let live = null;
  if (!disableLive && codexBin) {
    live = await collectCodexAppServerQuota({ codexBin, timeoutMs, now });
    if (live?.status === 'ok') return live;
  }

  const source = 'local:codex-sessions';
  const homeDir = expandPath(String(codexHome || process.env.CODEX_HOME || '~/.codex'));
  const sessionsDir = path.join(homeDir, 'sessions');
  const files = walkFiles(sessionsDir, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'), 5);
  if (files.length === 0) {
    return {
      status: 'unavailable',
      source,
      ...(live?.live_status ? { live_status: live.live_status } : {}),
      note: 'no codex rollout rate_limits found yet',
    };
  }

  const withStat = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      withStat.push({ path: f, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }
  withStat.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const candidates = withStat.slice(0, 20);

  let best = null;
  for (const item of candidates) {
    let found = null;
    try {
      const tail = readTailOrFull(item.path, item.size, 262_144);
      found = extractLatestRateLimitFromText(tail, item.mtimeMs);
      if (!found && item.size > 262_144) {
        const full = fs.readFileSync(item.path, 'utf8');
        found = extractLatestRateLimitFromText(full, item.mtimeMs);
      }
    } catch {
      continue;
    }
    if (found && (!best || found.observedMs > best.observedMs)) {
      best = found;
    }
  }

  if (!best) {
    return {
      status: 'unavailable',
      source,
      ...(live?.live_status ? { live_status: live.live_status } : {}),
      note: 'no codex rollout rate_limits found yet',
    };
  }

  const rl = best.rateLimits;
  const windows = [
    mapCodexWindow('primary', rl.primary, now),
    mapCodexWindow('secondary', rl.secondary, now),
  ].filter(Boolean);
  const ageSeconds = Math.max(0, Math.round((now - best.observedMs) / 1000));
  const rawMaxAge = Number(cacheMaxAgeSeconds);
  const effectiveMaxAge = Number.isFinite(rawMaxAge) && rawMaxAge > 0 ? rawMaxAge : 86_400;
  const anyResetPassed = windows.some((w) => w.reset_passed === true);
  let stale = false;
  let staleReason;
  if (anyResetPassed) {
    stale = true;
    staleReason = 'reset_passed';
  } else if (ageSeconds > effectiveMaxAge) {
    stale = true;
    staleReason = 'age_exceeded';
  }

  return {
    status: 'ok',
    source,
    ...(live?.live_status ? { live_status: live.live_status } : {}),
    observed_at: new Date(best.observedMs).toISOString(),
    age_seconds: ageSeconds,
    stale,
    ...(staleReason ? { stale_reason: staleReason } : {}),
    plan_type: rl.plan_type ? String(rl.plan_type) : null,
    limit_id: rl.limit_id ? String(rl.limit_id) : null,
    windows,
    credits: rl.credits
      ? {
          has_credits: Boolean(rl.credits.has_credits),
          unlimited: Boolean(rl.credits.unlimited),
          balance: rl.credits.balance ?? null,
        }
      : null,
  };
}

function createWindowBucket() {
  return {
    sessions: 0,
    turns: 0,
    model_calls: 0,
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_read_tokens: 0,
    reasoning_tokens: 0,
    cost_usd_ticks: 0,
    models: {},
  };
}

function accumulateModelUsage(bucket, modelUsage, fallbackModelId, fallbackTokens, fallbackCalls) {
  if (modelUsage && typeof modelUsage === 'object') {
    for (const [modelId, stats] of Object.entries(modelUsage)) {
      if (!modelId || !stats || typeof stats !== 'object') continue;
      if (!bucket.models[modelId]) {
        bucket.models[modelId] = { total_tokens: 0, model_calls: 0 };
      }
      bucket.models[modelId].total_tokens += Number(stats.totalTokens || 0);
      bucket.models[modelId].model_calls += Number(stats.modelCalls || 0);
    }
    return;
  }
  if (fallbackModelId) {
    if (!bucket.models[fallbackModelId]) {
      bucket.models[fallbackModelId] = { total_tokens: 0, model_calls: 0 };
    }
    bucket.models[fallbackModelId].total_tokens += Number(fallbackTokens || 0);
    bucket.models[fallbackModelId].model_calls += Number(fallbackCalls || 0);
  }
}

function addEntryToBucket(bucket, entry, isSessionFallback) {
  bucket.turns += isSessionFallback ? Number(entry?.turnCount || 1) : 1;
  bucket.model_calls += Number(entry?.modelCalls || 0);
  bucket.total_tokens += Number(entry?.totalTokens || 0);
  bucket.input_tokens += Number(entry?.inputTokens || 0);
  bucket.output_tokens += Number(entry?.outputTokens || 0);
  bucket.cached_read_tokens += Number(entry?.cachedReadTokens || 0);
  bucket.reasoning_tokens += Number(entry?.reasoningTokens || 0);
  bucket.cost_usd_ticks += Number(entry?.costUsdTicks || 0);
  accumulateModelUsage(bucket, entry?.modelUsage, entry?.primaryModelId, entry?.totalTokens, entry?.modelCalls);
}

function parseResetTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    return Date.parse(raw.trim());
  }
  return NaN;
}

function sanitizeByProduct(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const num = Number(v);
    if (k && Number.isFinite(num)) {
      out[String(k)] = Math.round(num * 100) / 100;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Read a standardized external quota cache JSON file (client-agnostic, zero-browser).
 * Supports both `{ windows: [...] }` and flat single-window shorthand.
 */
export function readExternalQuotaCache(filePath, { now = Date.now(), maxAgeSeconds = 86_400 } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: 'missing cache file path' };
  }
  const expanded = expandPath(filePath.trim());
  if (!fs.existsSync(expanded)) {
    return { ok: false, error: `cache file not found: ${expanded}` };
  }
  let stat;
  let data;
  try {
    stat = fs.statSync(expanded);
    data = JSON.parse(fs.readFileSync(expanded, 'utf8'));
  } catch (err) {
    return { ok: false, error: `invalid cache JSON (${err.message})` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'cache JSON must be an object' };
  }

  const parsedObservedMs = data.observed_at ? Date.parse(String(data.observed_at)) : NaN;
  const observedMs = Number.isFinite(parsedObservedMs) ? parsedObservedMs : stat.mtimeMs;
  const ageSeconds = Math.max(0, Math.round((now - observedMs) / 1000));
  const rawMaxAge = Number(maxAgeSeconds);
  const effectiveMaxAge = Number.isFinite(rawMaxAge) && rawMaxAge > 0 ? rawMaxAge : 86_400;

  const rawWindows = Array.isArray(data.windows)
    ? data.windows
    : data.remaining_percent !== undefined || data.used_percent !== undefined || data.reset_time !== undefined
      ? [data]
      : [];

  if (rawWindows.length === 0) {
    return { ok: false, error: 'cache JSON has no quota windows' };
  }

  const windows = rawWindows.map((w, idx) => {
    let remaining = Number.isFinite(Number(w?.remaining_percent)) ? Number(w.remaining_percent) : null;
    let used = Number.isFinite(Number(w?.used_percent)) ? Number(w.used_percent) : null;
    if (remaining === null && used !== null) remaining = 100 - used;
    if (used === null && remaining !== null) used = 100 - remaining;
    if (remaining !== null) remaining = Math.min(100, Math.max(0, Math.round(remaining * 100) / 100));
    if (used !== null) used = Math.min(100, Math.max(0, Math.round(used * 100) / 100));

    const resetMs = parseResetTimestampMs(w?.reset_time);
    const periodStartMs = w?.period_start ? Date.parse(String(w.period_start)) : NaN;
    const explicitWinSec = Number(w?.window_seconds);
    const explicitWinMin = Number(w?.window_minutes);
    let windowSeconds = null;
    if (Number.isFinite(explicitWinSec) && explicitWinSec > 0) {
      windowSeconds = Math.round(explicitWinSec);
    } else if (Number.isFinite(explicitWinMin) && explicitWinMin > 0) {
      windowSeconds = Math.round(explicitWinMin * 60);
    } else if (Number.isFinite(resetMs) && Number.isFinite(periodStartMs) && resetMs > periodStartMs) {
      windowSeconds = Math.round((resetMs - periodStartMs) / 1000);
    } else {
      windowSeconds = inferWindowSeconds(w?.window || w?.id);
    }

    const pacing = computeWindowPacing({
      remainingPercent: remaining,
      resetMs,
      windowSeconds,
      now,
    });
    const byProduct = sanitizeByProduct(w?.by_product ?? data.by_product);
    const windowMinutes = pacing.window_seconds ? Math.round((pacing.window_seconds / 60) * 10) / 10 : null;

    return {
      id: String(w?.id || w?.window || (idx === 0 ? 'primary' : `window_${idx + 1}`)),
      ...(w?.window ? { window: String(w.window) } : {}),
      window_minutes: windowMinutes,
      used_percent: used,
      remaining_percent: remaining,
      ...(Number.isFinite(periodStartMs) ? { period_start: new Date(periodStartMs).toISOString() } : {}),
      reset_time: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
      ...pacing,
      ...(byProduct ? { by_product: byProduct } : {}),
    };
  });

  const anyResetPassed = windows.some((w) => w.reset_passed === true);
  let stale = false;
  let staleReason = null;
  if (anyResetPassed) {
    stale = true;
    staleReason = 'reset_passed';
  } else if (ageSeconds > effectiveMaxAge) {
    stale = true;
    staleReason = 'age_exceeded';
  }

  return {
    ok: true,
    observed_at: new Date(observedMs).toISOString(),
    age_seconds: ageSeconds,
    stale,
    stale_reason: staleReason,
    plan_type: data.plan_type ? String(data.plan_type) : null,
    windows,
  };
}

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function parseGrokResetText(rawReset, now = Date.now()) {
  const cleaned = String(rawReset || '')
    .replace(/\b(?:Tab switch|Esc close|scroll)\b.*$/i, '')
    .replace(/[│┌┐└┘─]+.*$/, '')
    .trim();
  if (!cleaned) return NaN;

  const nowDate = new Date(now);
  const applyAmPm = (h, ampm) => {
    let hour = Number(h);
    const ap = String(ampm || '').toUpperCase();
    if (ap === 'PM' && hour < 12) hour += 12;
    else if (ap === 'AM' && hour === 12) hour = 0;
    return hour;
  };

  let m = cleaned.match(/\b([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon !== undefined) {
      const hasYear = Boolean(m[3]);
      let year = hasYear ? Number(m[3]) : nowDate.getFullYear();
      const day = Number(m[2]);
      const hour = applyAmPm(m[4], m[6]);
      const min = Number(m[5]);
      let ms = new Date(year, mon, day, hour, min, 0, 0).getTime();
      if (!hasYear && Number.isFinite(ms)) {
        if (ms < now - 30 * DAY_MS) {
          ms = new Date(year + 1, mon, day, hour, min, 0, 0).getTime();
        } else if (ms > now + 335 * DAY_MS) {
          ms = new Date(year - 1, mon, day, hour, min, 0, 0).getTime();
        }
      }
      return ms;
    }
  }

  m = cleaned.match(/\b(Today|Tomorrow)\b(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (m) {
    const dayOffset = m[1].toLowerCase() === 'tomorrow' ? 1 : 0;
    const hour = applyAmPm(m[2], m[4]);
    const min = Number(m[3]);
    return new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + dayOffset, hour, min, 0, 0).getTime();
  }

  m = cleaned.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (m) {
    const hour = applyAmPm(m[1], m[3]);
    const min = Number(m[2]);
    let ms = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hour, min, 0, 0).getTime();
    if (ms < now - 60_000) ms += DAY_MS;
    return ms;
  }

  const fallback = Date.parse(cleaned);
  return Number.isFinite(fallback) ? fallback : NaN;
}

export function stripAnsiForTui(rawText) {
  return String(rawText || '')
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.min(20, Number(n || 1))))
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '\n');
}

export function parseGrokUsageTuiOutput(rawText, { now = Date.now() } = {}) {
  const clean = stripAnsiForTui(rawText).replace(/[│╭╮╯╰─┌┐└┘]+/g, ' ');
  if (/Usage limits are managed by your team\./i.test(clean)) {
    return { ok: false, reason: 'team_managed', error: 'usage limits are managed by team' };
  }

  const windowRe = /\b(Weekly|Monthly)\s+limit(?:\s*\(([^)]+)\))?[^\n%]*?([█░]{10,})?\s*(\d+(?:\.\d+)?)%(?:\s*(used|remaining|left))?/gi;
  const latestByKind = new Map();
  for (const match of clean.matchAll(windowRe)) {
    const kind = match[1].toLowerCase();
    const after = clean.slice(match.index + match[0].length, match.index + match[0].length + 220);
    const resetMatch = after.match(/Resets:\s*([^\n]+)/i);
    latestByKind.set(kind, {
      kind,
      planName: match[2]?.trim() || null,
      barStr: match[3] || '',
      pct: Number(match[4]),
      explicitUnit: (match[5] || '').toLowerCase(),
      resetRaw: resetMatch ? resetMatch[1].trim() : '',
    });
  }

  if (latestByKind.size === 0) {
    if (/No billing data available\.|Couldn't load usage/i.test(clean)) {
      return { ok: false, reason: 'unavailable', error: 'no billing data available in grok /usage' };
    }
    return { ok: false, reason: 'parse_failed', error: 'unable to locate quota window in grok /usage output' };
  }

  let planType = null;
  const windows = [];
  for (const entry of latestByKind.values()) {
    if (entry.planName) planType = entry.planName;
    if (!Number.isFinite(entry.pct) || entry.pct < 0 || entry.pct > 100) continue;

    let semantics = 'unknown';
    let usedPercent = null;
    let remainingPercent = null;
    if (entry.explicitUnit === 'remaining' || entry.explicitUnit === 'left') {
      semantics = 'remaining';
      remainingPercent = Math.round(entry.pct * 100) / 100;
      usedPercent = Math.round((100 - remainingPercent) * 100) / 100;
    } else if (entry.explicitUnit === 'used') {
      semantics = 'used';
      usedPercent = Math.round(entry.pct * 100) / 100;
      remainingPercent = Math.round((100 - usedPercent) * 100) / 100;
    } else if (entry.barStr.length >= 10) {
      const filled = (entry.barStr.match(/█/g) || []).length;
      const fillRatio = filled / entry.barStr.length;
      const pctRatio = entry.pct / 100;
      // Grok TUI fills █ left-to-right for used quota against ░ unused capacity.
      if (Math.abs(fillRatio - pctRatio) <= 0.15) {
        semantics = 'used';
        usedPercent = Math.round(entry.pct * 100) / 100;
        remainingPercent = Math.round((100 - usedPercent) * 100) / 100;
      }
    }

    const resetMs = parseGrokResetText(entry.resetRaw, now);
    const windowMinutes = entry.kind === 'monthly' ? 43_200 : 10_080;
    const windowSeconds = entry.kind === 'monthly' ? 30 * 86_400 : 7 * 86_400;
    const pacing = computeWindowPacing({
      remainingPercent,
      resetMs,
      windowSeconds,
      now,
    });

    windows.push({
      id: entry.kind,
      window: entry.kind,
      window_minutes: windowMinutes,
      used_percent: usedPercent,
      remaining_percent: remainingPercent,
      ...(semantics === 'unknown' ? { raw_percent: entry.pct } : {}),
      semantics,
      reset_time: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
      ...pacing,
    });
  }

  if (windows.length === 0) {
    return { ok: false, reason: 'parse_failed', error: 'no valid quota percentages in grok /usage output' };
  }

  return {
    ok: true,
    plan_type: planType,
    windows,
    semantics_confirmed: windows.every((w) => w.semantics !== 'unknown'),
  };
}

const GROK_PTY_SCRIPT = `
import fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, time

grok_bin = sys.argv[1]
work_dir = sys.argv[2]
timeout_sec = max(3.0, float(sys.argv[3]) / 1000.0)

ansi_re = re.compile(r'\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]')
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
env = dict(os.environ)
env.setdefault('TERM', 'xterm-256color')
env.setdefault('COLORTERM', 'truecolor')
env['COLUMNS'] = '120'
env['LINES'] = '40'

proc = subprocess.Popen(
    [grok_bin, '--no-memory', '--no-alt-screen', '--cwd', work_dir, '--leader-socket', os.path.join(work_dir, 'leader.sock')],
    stdin=slave, stdout=slave, stderr=slave, cwd=work_dir, env=env,
    start_new_session=True, close_fds=True
)
os.close(slave)

chunks = []
sent_usage = False
found_at = 0.0
start = time.time()
ready_prompt = ('\\u276f', 'Help improve Grok', 'Grok')

try:
    while time.time() - start < timeout_sec:
        r, _, _ = select.select([master], [], [], 0.15)
        if r:
            try:
                data = os.read(master, 65536).decode('utf-8', 'replace')
            except OSError:
                break
            if not data:
                break
            chunks.append(data)
            clean = ansi_re.sub('', ''.join(chunks))
            if not sent_usage and any(tok in clean for tok in ready_prompt):
                os.write(master, b'/usage\\r')
                sent_usage = True
            if sent_usage:
                has_window = ('Weekly limit' in clean or 'Monthly limit' in clean)
                has_done = ('Resets:' in clean or '%' in clean)
                has_terminal_notice = (
                    'Usage limits are managed by your team.' in clean
                    or 'No billing data available.' in clean
                    or "Couldn't load usage" in clean
                )
                if (has_window and has_done) or has_terminal_notice:
                    if not found_at:
                        found_at = time.time()
                    elif time.time() - found_at >= 0.35:
                        break
        elif not sent_usage and time.time() - start >= 1.5:
            os.write(master, b'/usage\\r')
            sent_usage = True
        if found_at and time.time() - found_at >= 0.35:
            break
    if found_at:
        drain_end = time.time() + 0.15
        while time.time() < drain_end:
            r, _, _ = select.select([master], [], [], 0.05)
            if not r:
                break
            try:
                data = os.read(master, 65536).decode('utf-8', 'replace')
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
finally:
    try:
        os.write(master, b'\\x1b\\x03')
    except OSError:
        pass
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        proc.wait(timeout=1.5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        os.close(master)
    except OSError:
        pass

sys.stdout.write(''.join(chunks))
`;

export async function collectGrokPtyQuota({
  grokBin = 'grok',
  grokHome,
  pythonBin = 'python3',
  timeoutMs = 10_000,
  now = Date.now(),
} = {}) {
  const bin = String(grokBin || '').trim();
  if (!bin) return { ok: false, reason: 'unavailable', error: 'missing grok binary' };

  return runSingleFlight(`grok-pty:${bin}`, () => new Promise((resolve) => {
    const budget = Math.max(3000, Number(timeoutMs) || 10_000);
    const homeDir = expandPath(String(grokHome || process.env.GROK_HOME || '~/.grok'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-grok-usage-'));
    let realTmpDir = tmpDir;
    try { realTmpDir = fs.realpathSync(tmpDir); } catch {}
    const cleanup = () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      const encoded = encodeURIComponent(realTmpDir);
      const sessDir = path.join(homeDir, 'sessions', encoded);
      try { fs.rmSync(sessDir, { recursive: true, force: true }); } catch {}
    };

    let child;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let clearHardKill = () => {};

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearHardKill();
      cleanup();
      resolve(payload);
    };

    try {
      child = spawn(pythonBin, ['-c', GROK_PTY_SCRIPT, bin, realTmpDir, String(budget)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      cleanup();
      resolve({ ok: false, reason: 'error', error: err?.message || String(err) });
      return;
    }

    const timer = setTimeout(() => {
      clearHardKill = killProcessGroup(child);
      finish({ ok: false, reason: 'timeout', error: `grok /usage PTY timed out after ${budget}ms` });
    }, budget + 1500);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      clearHardKill = killProcessGroup(child);
      finish({ ok: false, reason: err?.code === 'ENOENT' ? 'unavailable' : 'error', error: err?.message || String(err) });
    });

    child.on('close', () => {
      clearHardKill();
      if (settled) return;
      const parsed = parseGrokUsageTuiOutput(stdout, { now });
      if (parsed.ok) {
        finish(parsed);
      } else {
        const msg = parsed.error || stderr.trim() || 'grok /usage PTY failed';
        finish({ ok: false, reason: parsed.reason || 'error', error: msg });
      }
    });
  }));
}

export async function collectGrokQuota({
  grokBin = 'grok',
  grokHome,
  pythonBin = 'python3',
  cacheFile,
  cacheMaxAgeSeconds = 86_400,
  timeoutMs = 10_000,
  now = Date.now(),
  disablePty = false,
} = {}) {
  const res = await runCliCommand(grokBin, ['usage', '--json'], timeoutMs);
  let livePlan = null;
  let liveStatus = 'error';
  const combined = `${res.stdout}\n${res.stderr}`.trim();

  if (res.errnoCode === 'ENOENT') {
    liveStatus = 'unavailable';
  } else if (res.ok && res.stdout.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(res.stdout.trim());
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && !obj.error) {
        livePlan = obj;
        liveStatus = 'ok';
      }
    } catch {}
  }
  if (!livePlan && liveStatus === 'error') {
    if (/can't show|\/usage/i.test(combined)) {
      liveStatus = 'unsupported';
    }
  }

  let ptyPlan = null;
  let ptyError = null;
  if (!livePlan && liveStatus !== 'unavailable' && !disablePty) {
    const ptyRes = await collectGrokPtyQuota({ grokBin, grokHome, pythonBin, timeoutMs, now });
    if (ptyRes?.ok) {
      ptyPlan = ptyRes;
      liveStatus = 'ok';
    } else if (ptyRes?.reason === 'team_managed') {
      liveStatus = 'team_managed';
      ptyError = ptyRes.error;
    } else if (ptyRes?.error) {
      ptyError = ptyRes.error;
    }
  }

  const homeDir = expandPath(String(grokHome || process.env.GROK_HOME || '~/.grok'));
  const sessionsDir = path.join(homeDir, 'sessions');
  const files = walkFiles(sessionsDir, (name) => name === 'usage.json', 4);

  const last24h = createWindowBucket();
  const last7d = createWindowBucket();
  const cutoff24h = now - DAY_MS;
  const cutoff7d = now - WEEK_MS;
  let latestMs = 0;
  let parsedAnyFile = false;

  for (const filePath of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object') continue;
    parsedAnyFile = true;

    const updatedMs = data.updatedAt ? Date.parse(data.updatedAt) : NaN;
    if (Number.isFinite(updatedMs) && updatedMs > latestMs) {
      latestMs = updatedMs;
    }

    if (Array.isArray(data.turns) && data.turns.length > 0) {
      let counted24h = false;
      let counted7d = false;
      for (const turn of data.turns) {
        const turnMs = turn?.endedAt ? Date.parse(turn.endedAt) : updatedMs;
        if (Number.isFinite(turnMs) && turnMs > latestMs) {
          latestMs = turnMs;
        }
        if (!Number.isFinite(turnMs) || turnMs < cutoff7d) continue;
        if (!counted7d) {
          last7d.sessions += 1;
          counted7d = true;
        }
        addEntryToBucket(last7d, turn, false);
        if (turnMs >= cutoff24h) {
          if (!counted24h) {
            last24h.sessions += 1;
            counted24h = true;
          }
          addEntryToBucket(last24h, turn, false);
        }
      }
    } else if (data.session && typeof data.session === 'object' && Number.isFinite(updatedMs) && updatedMs >= cutoff7d) {
      last7d.sessions += 1;
      addEntryToBucket(last7d, data.session, true);
      if (updatedMs >= cutoff24h) {
        last24h.sessions += 1;
        addEntryToBucket(last24h, data.session, true);
      }
    }
  }

  let cached = null;
  if (!livePlan && !ptyPlan && cacheFile) {
    cached = readExternalQuotaCache(cacheFile, { now, maxAgeSeconds: cacheMaxAgeSeconds });
  }

  const hasCachedPlan = Boolean(cached && cached.ok);
  const status = livePlan || ptyPlan || hasCachedPlan || parsedAnyFile ? 'ok' : 'unavailable';
  const sources = [];
  if (livePlan) sources.push('cli:grok usage --json');
  else if (ptyPlan) sources.push('cli:grok /usage (pty)');
  if (hasCachedPlan) sources.push('cache:file');
  if (parsedAnyFile) sources.push('local:grok-sessions');
  const note =
    !livePlan && !ptyPlan && !hasCachedPlan
      ? liveStatus === 'team_managed'
        ? 'usage limits are managed by your team'
        : liveStatus === 'unsupported'
          ? 'grok plan remaining % requires interactive /usage (or quota.cache_files.grok); local session telemetry reported'
          : liveStatus === 'unavailable'
            ? 'grok binary not found'
            : ptyError || undefined
      : undefined;

  const ptyStale = ptyPlan ? ptyPlan.windows.length > 0 && ptyPlan.windows.every((w) => w.reset_passed === true) : false;

  return {
    status,
    source: sources.join('+') || 'local:grok-sessions',
    plan_remaining_available: Boolean(livePlan || ptyPlan?.semantics_confirmed || hasCachedPlan),
    live_status: liveStatus,
    ...(livePlan ? { live_plan: livePlan, plan_source: 'cli' } : {}),
    ...(ptyPlan
      ? {
          plan_source: 'pty_tui',
          plan_type: ptyPlan.plan_type,
          plan_observed_at: new Date(now).toISOString(),
          plan_age_seconds: 0,
          stale: ptyStale,
          ...(ptyStale ? { stale_reason: 'reset_passed' } : {}),
          semantics_confirmed: ptyPlan.semantics_confirmed,
          windows: ptyPlan.windows,
        }
      : {}),
    ...(hasCachedPlan
      ? {
          plan_source: 'cache_file',
          plan_type: cached.plan_type,
          plan_observed_at: cached.observed_at,
          plan_age_seconds: cached.age_seconds,
          stale: cached.stale,
          ...(cached.stale_reason ? { stale_reason: cached.stale_reason } : {}),
          windows: cached.windows,
        }
      : {}),
    ...(cacheFile && cached && !cached.ok ? { cache_error: cached.error } : {}),
    ...(note ? { note } : {}),
    ...(latestMs > 0 ? { observed_at: new Date(latestMs).toISOString() } : {}),
    last_24h: last24h,
    last_7d: last7d,
  };
}

export async function collectQuota({
  engines,
  agyBin = 'agy',
  codexBin = 'codex',
  grokBin = 'grok',
  pythonBin = 'python3',
  codexHome,
  grokHome,
  cacheFiles = {},
  cacheMaxAgeSeconds = 86_400,
  now = Date.now(),
  timeoutMs = 10_000,
  disableCodexLive = false,
  disableGrokPty = false,
} = {}) {
  let selected = VALID_ENGINES;
  if (engines !== undefined && engines !== null && engines !== '') {
    const rawList = Array.isArray(engines) ? engines : String(engines).split(',');
    const normalized = rawList.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    if (normalized.length > 0) {
      for (const name of normalized) {
        if (!VALID_ENGINES.includes(name)) {
          throw new Error(`unknown quota engine "${name}" (expected: ${VALID_ENGINES.join(', ')})`);
        }
      }
      selected = [...new Set(normalized)];
    }
  }

  const safeCacheFiles = cacheFiles && typeof cacheFiles === 'object' ? cacheFiles : {};
  const applyGenericCacheFallback = (primary, engineName) => {
    const pathRef = safeCacheFiles[engineName];
    if (primary.status === 'ok' || !pathRef) return primary;
    const cached = readExternalQuotaCache(pathRef, { now, maxAgeSeconds: cacheMaxAgeSeconds });
    if (!cached.ok) {
      return { ...primary, cache_error: cached.error };
    }
    return {
      status: 'ok',
      source: 'cache:file',
      plan_type: cached.plan_type,
      observed_at: cached.observed_at,
      age_seconds: cached.age_seconds,
      stale: cached.stale,
      ...(cached.stale_reason ? { stale_reason: cached.stale_reason } : {}),
      windows: cached.windows,
    };
  };

  const results = {};
  await Promise.all(
    selected.map(async (name) => {
      if (name === 'agy') {
        const res = await collectAgyQuota({ agyBin, timeoutMs, now });
        results.agy = applyGenericCacheFallback(res, 'agy');
      } else if (name === 'codex') {
        const res = await collectCodexQuota({
          codexBin,
          codexHome,
          timeoutMs,
          cacheMaxAgeSeconds,
          now,
          disableLive: disableCodexLive,
        });
        results.codex = applyGenericCacheFallback(res, 'codex');
      } else if (name === 'grok') {
        results.grok = await collectGrokQuota({
          grokBin,
          grokHome,
          pythonBin,
          cacheFile: safeCacheFiles.grok,
          cacheMaxAgeSeconds,
          timeoutMs,
          now,
          disablePty: disableGrokPty,
        });
      }
    })
  );

  return {
    checked_at: new Date(now).toISOString(),
    engines: results,
  };
}

function formatAge(ageSeconds) {
  if (!Number.isFinite(ageSeconds)) return '-';
  if (ageSeconds < 60) return `${ageSeconds}s ago`;
  const mins = Math.round(ageSeconds / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round((ageSeconds / 3600) * 10) / 10;
  return `${hrs}h ago`;
}

function formatDurationCountdown(seconds) {
  if (!Number.isFinite(seconds)) return '-';
  if (seconds <= 0) return '0s';
  const totalMins = Math.floor(seconds / 60);
  if (totalMins < 1) return `${Math.round(seconds)}s`;
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function formatLocalDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatResetSummary(item) {
  if (!item?.reset_time) return '';
  const local = formatLocalDateTime(item.reset_time);
  const timeDetail = local ? `local ${local} | ${item.reset_time}` : item.reset_time;
  const countdown = item.reset_passed ? 'passed' : formatDurationCountdown(item.resets_in_seconds);
  const paceStr = item.pace_ratio !== null && item.pace_ratio !== undefined ? `, pace=${item.pace_ratio}x` : '';
  return `resets_in=${countdown} (${timeDetail})${paceStr}`;
}

function formatWindowsLines(lines, windows) {
  for (const w of windows || []) {
    const winLabel = w.window_minutes ? `${w.window_minutes}m` : w.window || w.id;
    const resetInfo = formatResetSummary(w);
    if (w.semantics === 'unknown' && w.raw_percent !== undefined) {
      lines.push(`  - ${w.id} (${winLabel}): raw=${w.raw_percent}% (semantics unknown${resetInfo ? `, ${resetInfo}` : ''})`);
      continue;
    }
    const pct = w.remaining_percent !== null && w.remaining_percent !== undefined ? `${w.remaining_percent}%` : '?';
    const usedPart = w.used_percent !== null && w.used_percent !== undefined ? `${w.used_percent}% used` : '';
    const paren = [usedPart, resetInfo].filter(Boolean).join(', ');
    lines.push(`  - ${w.id} (${winLabel}): ${pct} remaining${paren ? ` (${paren})` : ''}`);
    if (w.by_product && typeof w.by_product === 'object') {
      const prodStr = Object.entries(w.by_product)
        .map(([k, v]) => `${k}=${v}%`)
        .join(', ');
      if (prodStr) lines.push(`    by_product: ${prodStr}`);
    }
  }
}

export function formatQuotaHuman(report) {
  const lines = [`Quota Summary (${report.checked_at})`];
  const eng = report.engines || {};

  if (eng.agy) {
    const a = eng.agy;
    if (a.status !== 'ok') {
      lines.push(`[agy] ${a.status}: ${a.error || a.note || '-'}`);
    } else if (Array.isArray(a.windows)) {
      const staleTag = a.stale ? ` [STALE: ${a.stale_reason}]` : '';
      lines.push(
        `[agy] ok (${a.source}) plan=${a.plan_type || '-'} observed=${formatAge(a.age_seconds)} (${a.observed_at})${staleTag}`
      );
      formatWindowsLines(lines, a.windows);
    } else {
      lines.push(`[agy] ok (${a.source})`);
      for (const g of a.groups || []) {
        const parts = (g.buckets || []).map((b) => {
          const pct = b.remaining_percent !== null ? `${b.remaining_percent}%` : '?';
          const resetInfo = formatResetSummary(b);
          return `${b.window || b.name}=${pct}${resetInfo ? ` (${resetInfo})` : ''}`;
        });
        lines.push(`  - ${g.name}: ${parts.join(', ')}`);
      }
    }
  }

  if (eng.codex) {
    const c = eng.codex;
    if (c.status !== 'ok') {
      lines.push(`[codex] ${c.status}: ${c.note || c.error || '-'}`);
    } else {
      const staleTag = c.stale ? ` [STALE: ${c.stale_reason}]` : '';
      const srcTag = c.source && !c.source.startsWith('local:') ? ` (${c.source})` : '';
      lines.push(
        `[codex] ok${srcTag} plan=${c.plan_type || '-'} observed=${formatAge(c.age_seconds)} (${c.observed_at})${staleTag}`
      );
      formatWindowsLines(lines, c.windows);
      if (c.credits) {
        lines.push(
          `  - credits: balance=${c.credits.balance ?? '-'} has_credits=${c.credits.has_credits} unlimited=${c.credits.unlimited}`
        );
      }
    }
  }

  if (eng.grok) {
    const g = eng.grok;
    if (g.status !== 'ok') {
      lines.push(`[grok] ${g.status}: ${g.note || g.error || '-'}`);
    } else {
      const planMeta = g.plan_source === 'cache_file' || g.plan_source === 'pty_tui'
        ? ` plan=${g.plan_type || '-'} plan_observed=${formatAge(g.plan_age_seconds)} (${g.plan_observed_at}) plan_source=${g.plan_source}${g.stale ? ` [STALE: ${g.stale_reason}]` : ''}`
        : '';
      lines.push(
        `[grok] ok live=${g.live_status} plan_remaining_available=${g.plan_remaining_available}${planMeta}${g.observed_at ? ` telemetry_observed=${g.observed_at}` : ''}`
      );
      if (Array.isArray(g.windows)) {
        formatWindowsLines(lines, g.windows);
      }
      for (const [label, bucket] of [
        ['24h', g.last_24h],
        ['7d', g.last_7d],
      ]) {
        if (!bucket) continue;
        lines.push(
          `  - ${label}: sessions=${bucket.sessions} turns=${bucket.turns} calls=${bucket.model_calls} tokens=${bucket.total_tokens} cost_usd_ticks=${bucket.cost_usd_ticks}`
        );
      }
      if (g.note) lines.push(`  - note: ${g.note}`);
    }
  }

  return lines.join('\n');
}
