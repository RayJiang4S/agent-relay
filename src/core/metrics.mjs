import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './proc.mjs';

export const METRICS_FILE_NAME = 'metrics-daily.json';
export const DEFAULT_METRICS_RETENTION_DAYS = 30;
export const METRIC_KEYS = [
  'sla_alert',
  'peer_sent',
  'peer_rejected',
  'push_ok',
  'push_err',
  'push_timeout',
  'discord_in',
  'discord_out',
  'discord_ws_close',
  'discord_error',
  'discord_ws_err',
  'discord_rest_err',
  'outbox_ok',
  'outbox_err',
  'voice_premium',
  'voice_free',
  'voice_fallback',
  'voice_text_fallback',
  'slash_ok',
  'slash_denied',
  'slash_err',
  'watchdog_drop_alert',
  'watchdog_push_alert',
];

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMsSync(ms) {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function localDateKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyDoc() {
  return { version: 1, days: {} };
}

export function readDailyMetrics(stateDir) {
  if (!stateDir) return emptyDoc();
  const file = path.join(stateDir, METRICS_FILE_NAME);
  if (!fs.existsSync(file)) return emptyDoc();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.days && typeof parsed.days === 'object' && !Array.isArray(parsed.days)) {
      return { version: 1, days: parsed.days };
    }
  } catch {}
  return emptyDoc();
}

function pruneOldDays(daysObj, now, retentionDays) {
  const keepDays = Number.isInteger(retentionDays) && retentionDays > 0 ? retentionDays : DEFAULT_METRICS_RETENTION_DAYS;
  const cutoffMs = (now instanceof Date ? now.getTime() : Number(now)) - (keepDays - 1) * 86_400_000;
  const cutoffKey = localDateKey(cutoffMs);
  for (const k of Object.keys(daysObj)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || k < cutoffKey) {
      delete daysObj[k];
    }
  }
}

/**
 * Best-effort, lock-protected synchronous counter increment into `metrics-daily.json`.
 * Never throws so callers on hot delivery paths stay completely resilient.
 */
export function recordDailyMetric(
  stateDir,
  key,
  delta = 1,
  { agent = '', now = new Date(), retentionDays = DEFAULT_METRICS_RETENTION_DAYS } = {}
) {
  if (!stateDir || !key || !Number.isFinite(Number(delta)) || Number(delta) === 0) return false;
  const inc = Number(delta);
  const file = path.join(stateDir, METRICS_FILE_NAME);
  const lockPath = `${file}.lock`;
  let acquired = false;

  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        fs.closeSync(fd);
        fd = null;
        acquired = true;
        break;
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
        if (!err || err.code !== 'EEXIST') return false;
        let stale = false;
        try {
          const st = fs.statSync(lockPath);
          const pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
          if ((Number.isInteger(pid) && pid > 1 && !isPidAlive(pid)) || Date.now() - st.mtimeMs > 5000) {
            stale = true;
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') continue;
        }
        if (stale) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
        sleepMsSync(5);
      }
    }
    if (!acquired) return false;

    const doc = readDailyMetrics(stateDir);
    const dayKey = localDateKey(now);
    const bucket = doc.days[dayKey] && typeof doc.days[dayKey] === 'object' ? doc.days[dayKey] : { totals: {}, by_agent: {} };
    if (!bucket.totals || typeof bucket.totals !== 'object') bucket.totals = {};
    if (!bucket.by_agent || typeof bucket.by_agent !== 'object') bucket.by_agent = {};

    bucket.totals[key] = Number(bucket.totals[key] || 0) + inc;
    if (agent) {
      const aKey = String(agent).trim();
      if (aKey) {
        if (!bucket.by_agent[aKey] || typeof bucket.by_agent[aKey] !== 'object') bucket.by_agent[aKey] = {};
        bucket.by_agent[aKey][key] = Number(bucket.by_agent[aKey][key] || 0) + inc;
      }
    }
    doc.days[dayKey] = bucket;
    pruneOldDays(doc.days, now, retentionDays);

    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function scanHygiene({ config, store, staleThreadDays = 7, nowMs = Date.now() }) {
  const configuredAgents = new Set(Object.keys(config?.agents || {}));
  const staleListeners = [];
  const staleQueues = [];

  try {
    if (store?.listenerDir && fs.existsSync(store.listenerDir)) {
      for (const name of fs.readdirSync(store.listenerDir).sort()) {
        if (!name.endsWith('.json') || name.includes('.tmp.')) continue;
        const agent = name.slice(0, -5);
        if (!configuredAgents.has(agent)) {
          const st = store.readListenerState(agent) || {};
          staleListeners.push({
            agent,
            mode: st.mode || 'unknown',
            ...(st.last_run_at ? { last_run_at: st.last_run_at } : {}),
            ...(st.updated_at ? { updated_at: st.updated_at } : {}),
          });
        }
      }
    }
  } catch {}

  try {
    if (store?.queueDir && fs.existsSync(store.queueDir)) {
      for (const name of fs.readdirSync(store.queueDir).sort()) {
        if (!name.endsWith('.jsonl') || name.includes('.tmp.') || name.includes('.draining.')) continue;
        const agent = name.slice(0, -6);
        if (!configuredAgents.has(agent)) {
          staleQueues.push({ agent, pending: store.peekCount(agent) });
        }
      }
    }
  } catch {}

  const dynamicBindings = typeof store?.readDynamicBindings === 'function' ? store.readDynamicBindings() : [];
  const staleCutoffMs = Math.max(1, Number(staleThreadDays)) * 86_400_000;
  const staleDynamicThreads = [];
  for (const b of dynamicBindings) {
    const missingAgent = !configuredAgents.has(String(b.agent || ''));
    const refTs = Number(b.updated_at || b.created_at || 0);
    const ageMs = refTs > 0 ? Math.max(0, nowMs - refTs) : 0;
    const isOld = refTs > 0 && ageMs > staleCutoffMs;
    if (missingAgent || isOld) {
      staleDynamicThreads.push({
        channel_id: String(b.channel_id),
        agent: String(b.agent),
        reason: missingAgent ? 'unregistered_agent' : 'age_exceeded',
        age_days: Math.round((ageMs / 86_400_000) * 10) / 10,
      });
    }
  }

  let outboxPending = 0;
  try {
    if (store?.outboxDir && fs.existsSync(store.outboxDir)) {
      outboxPending = fs.readdirSync(store.outboxDir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.')).length;
    }
  } catch {}

  let relayLogBytes = 0;
  try {
    if (store?.logFile && fs.existsSync(store.logFile)) {
      relayLogBytes = fs.statSync(store.logFile).size;
    }
  } catch {}

  return {
    stale_listeners: staleListeners,
    stale_queues: staleQueues,
    dynamic_threads_total: dynamicBindings.length,
    stale_dynamic_threads: staleDynamicThreads,
    outbox_pending: outboxPending,
    relay_log_bytes: relayLogBytes,
  };
}

/**
 * Aggregate rolling daily counters plus zero-token state hygiene for `agent-relay stats`.
 */
export function collectStatsReport({
  config,
  store,
  days = 7,
  staleThreadDays = 7,
  now = new Date(),
} = {}) {
  const windowDays = Math.min(30, Math.max(1, Number(days || 7)));
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const doc = readDailyMetrics(store?.stateDir || config?.state_dir);

  const windowDates = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    windowDates.push(localDateKey(nowMs - i * 86_400_000));
  }

  const totals = {};
  for (const k of METRIC_KEYS) totals[k] = 0;
  const byAgent = {};
  const daily = [];

  for (const date of windowDates) {
    const bucket = doc.days?.[date];
    const dayTotals = bucket?.totals && typeof bucket.totals === 'object' ? bucket.totals : {};
    const daySummary = {};
    for (const [k, v] of Object.entries(dayTotals)) {
      const num = Number(v || 0);
      if (num !== 0) {
        totals[k] = Number(totals[k] || 0) + num;
        daySummary[k] = num;
      }
    }
    const dayByAgent = bucket?.by_agent && typeof bucket.by_agent === 'object' ? bucket.by_agent : {};
    for (const [agentId, metricsObj] of Object.entries(dayByAgent)) {
      if (!metricsObj || typeof metricsObj !== 'object') continue;
      if (!byAgent[agentId]) byAgent[agentId] = {};
      for (const [k, v] of Object.entries(metricsObj)) {
        const num = Number(v || 0);
        if (num !== 0) {
          byAgent[agentId][k] = Number(byAgent[agentId][k] || 0) + num;
        }
      }
    }
    if (Object.keys(daySummary).length > 0) {
      daily.push({ date, totals: daySummary });
    }
  }

  const pushTotal = Number(totals.push_ok || 0) + Number(totals.push_err || 0);
  const voiceTotal = Number(totals.voice_premium || 0) + Number(totals.voice_free || 0);

  return {
    checked_at: new Date(nowMs).toISOString(),
    window_days: windowDays,
    window_dates: windowDates,
    totals,
    rates: {
      push_total: pushTotal,
      push_success_rate: pushTotal > 0 ? Math.round((Number(totals.push_ok || 0) / pushTotal) * 1000) / 10 : null,
      voice_total: voiceTotal,
      voice_fallback_rate: voiceTotal > 0 ? Math.round((Number(totals.voice_fallback || 0) / voiceTotal) * 1000) / 10 : null,
    },
    by_agent: byAgent,
    daily,
    hygiene: scanHygiene({ config, store, staleThreadDays, nowMs }),
  };
}

export function formatStatsHuman(report) {
  const t = report.totals || {};
  const r = report.rates || {};
  const h = report.hygiene || {};
  const lines = [
    `Agent Relay Stats (last ${report.window_days}d · ${report.window_dates[0]}..${report.window_dates[report.window_dates.length - 1]})`,
    `Peer Bus: sent=${t.peer_sent || 0} rejected=${t.peer_rejected || 0}`,
    `Push Runs: ok=${t.push_ok || 0} err=${t.push_err || 0} timeout=${t.push_timeout || 0}${r.push_success_rate !== null ? ` (success=${r.push_success_rate}%)` : ''}`,
    `Discord: in=${t.discord_in || 0} out=${t.discord_out || 0} ws_close=${t.discord_ws_close || 0} err=${t.discord_error || 0} ws_err=${t.discord_ws_err || 0} rest_err=${t.discord_rest_err || 0} slash_ok=${t.slash_ok || 0} slash_denied=${t.slash_denied || 0}`,
    `Outbox & Voice: outbox_ok=${t.outbox_ok || 0} outbox_err=${t.outbox_err || 0} voice_premium=${t.voice_premium || 0} voice_free=${t.voice_free || 0} fallback=${t.voice_fallback || 0} text_fallback=${t.voice_text_fallback || 0}`,
    `Watchdog Alerts: drop=${t.watchdog_drop_alert || 0} push_fail=${t.watchdog_push_alert || 0}`,
    `Hygiene: stale_listeners=${(h.stale_listeners || []).length} stale_queues=${(h.stale_queues || []).length} dynamic_threads=${h.dynamic_threads_total || 0} stale_threads=${(h.stale_dynamic_threads || []).length} outbox_pending=${h.outbox_pending || 0} log_bytes=${h.relay_log_bytes || 0}`,
  ];
  const agentRows = Object.entries(report.by_agent || {});
  if (agentRows.length > 0) {
    lines.push('\nBy Agent:');
    for (const [id, m] of agentRows.sort((a, b) => a[0].localeCompare(b[0]))) {
      const parts = Object.entries(m)
        .filter(([, v]) => Number(v) > 0)
        .map(([k, v]) => `${k}=${v}`);
      if (parts.length > 0) lines.push(`  - ${id}: ${parts.join(', ')}`);
    }
  }
  return lines.join('\n');
}
