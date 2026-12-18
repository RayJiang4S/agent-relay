import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expandPath } from './config.mjs';

const VALID_ENGINES = ['agy', 'codex', 'grok'];
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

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
  const used = Number(win.used_percent);
  const remaining = Number.isFinite(used) ? Math.max(0, Math.round((100 - used) * 10) / 10) : null;
  const resetsAtSec = Number(win.resets_at);
  const resetMs = Number.isFinite(resetsAtSec) ? resetsAtSec * 1000 : NaN;
  const windowMinutes = Number.isFinite(Number(win.window_minutes)) ? Number(win.window_minutes) : null;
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
    used_percent: Number.isFinite(used) ? used : null,
    remaining_percent: remaining,
    reset_time: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
    ...pacing,
  };
}

export async function collectCodexQuota({ codexHome, now = Date.now() } = {}) {
  const source = 'local:codex-sessions';
  const homeDir = expandPath(String(codexHome || process.env.CODEX_HOME || '~/.codex'));
  const sessionsDir = path.join(homeDir, 'sessions');
  const files = walkFiles(sessionsDir, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'), 5);
  if (files.length === 0) {
    return { status: 'unavailable', source, note: 'no codex rollout rate_limits found yet' };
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
    return { status: 'unavailable', source, note: 'no codex rollout rate_limits found yet' };
  }

  const rl = best.rateLimits;
  const windows = [
    mapCodexWindow('primary', rl.primary, now),
    mapCodexWindow('secondary', rl.secondary, now),
  ].filter(Boolean);

  return {
    status: 'ok',
    source,
    observed_at: new Date(best.observedMs).toISOString(),
    age_seconds: Math.max(0, Math.round((now - best.observedMs) / 1000)),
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

export async function collectGrokQuota({
  grokBin = 'grok',
  grokHome,
  cacheFile,
  cacheMaxAgeSeconds = 86_400,
  timeoutMs = 10_000,
  now = Date.now(),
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
  if (!livePlan && cacheFile) {
    cached = readExternalQuotaCache(cacheFile, { now, maxAgeSeconds: cacheMaxAgeSeconds });
  }

  const hasCachedPlan = Boolean(cached && cached.ok);
  const status = livePlan || hasCachedPlan || parsedAnyFile ? 'ok' : 'unavailable';
  const sources = [];
  if (livePlan) sources.push('cli:grok usage --json');
  if (hasCachedPlan) sources.push('cache:file');
  if (parsedAnyFile) sources.push('local:grok-sessions');
  const note =
    !livePlan && !hasCachedPlan
      ? liveStatus === 'unsupported'
        ? 'grok plan remaining % requires interactive /usage (or quota.cache_files.grok); local session telemetry reported'
        : liveStatus === 'unavailable'
          ? 'grok binary not found'
          : undefined
      : undefined;

  return {
    status,
    source: sources.join('+') || 'local:grok-sessions',
    plan_remaining_available: Boolean(livePlan || hasCachedPlan),
    live_status: liveStatus,
    ...(livePlan ? { live_plan: livePlan, plan_source: 'cli' } : {}),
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
  grokBin = 'grok',
  codexHome,
  grokHome,
  cacheFiles = {},
  cacheMaxAgeSeconds = 86_400,
  now = Date.now(),
  timeoutMs = 10_000,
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
        const res = await collectCodexQuota({ codexHome, now });
        results.codex = applyGenericCacheFallback(res, 'codex');
      } else if (name === 'grok') {
        results.grok = await collectGrokQuota({
          grokBin,
          grokHome,
          cacheFile: safeCacheFiles.grok,
          cacheMaxAgeSeconds,
          timeoutMs,
          now,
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
      lines.push(
        `[codex] ok${c.source === 'cache:file' ? ' (cache:file)' : ''} plan=${c.plan_type || '-'} observed=${formatAge(c.age_seconds)} (${c.observed_at})${staleTag}`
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
      const planMeta = g.plan_source === 'cache_file'
        ? ` plan=${g.plan_type || '-'} plan_observed=${formatAge(g.plan_age_seconds)} (${g.plan_observed_at})${g.stale ? ` [STALE: ${g.stale_reason}]` : ''}`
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
