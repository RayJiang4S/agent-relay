import { expandPath } from './config.mjs';
import path from 'node:path';
import fs from 'node:fs';

export const MAIN_SESSION_KEY = '__main__';
const clean = value => String(value || '').trim();

export function resolveSessionKey(e, { config = {}, agentCfg = {}, clone = null } = {}) {
  const meta = e?.meta || {};
  if (typeof meta.session_key === 'string' && meta.session_key.trim()) return meta.session_key.trim();
  if (clone?.thread_id) return clone.thread_id;
  if (/^discord:thread:\d+$/.test(e?.thread_id)) return e.thread_id;
  if (meta.inherited_from_parent === true && /^\d+$/.test(meta.discord_channel_id || '')) {
    return 'discord:thread:' + meta.discord_channel_id;
  }
  if (e?.source_type === 'human' && String(e.channel).startsWith('discord:')) return MAIN_SESSION_KEY;
  if (e?.source_type === 'agent' && !clone && meta.isolate_session !== true &&
      clean(agentCfg?.trust_domain) === 'personal' && !agentCfg.restricted && !agentCfg.generic_worker) {
    const sender = config?.agents?.[meta.from_actor || e.sender?.id] || config?.agents?.[meta.from_owner];
    if (clean(sender?.trust_domain || meta.from_trust_domain) === 'personal') return MAIN_SESSION_KEY;
  }
  return String(e?.thread_id || e?.id || MAIN_SESSION_KEY);
}

export function canonicalPath(raw) {
  const resolved = path.resolve(expandPath(String(raw)));
  let cur = resolved;
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function resolveMainSessionDecision(state = {}, {
  agentCfg = {}, effective = {}, opts = agentCfg.runtime_options || {}, resolveSandbox, resumeThread,
} = {}) {
  const fresh = { status: 'fresh', sessionId: '' };
  if (effective.ephemeral || opts.resume === false) return fresh;
  const domain = clean(agentCfg.trust_domain);
  const cwd = canonicalPath(effective.cwd || process.cwd());
  const pause = (reason, legacySessionId, hint) => ({
    status: 'pause', reason, legacySessionId,
    hint: hint || '⚠️ 主会话的来源、工作目录或权限与当前配置不符，已暂停并保留原状态。请核对信任域、目录和沙箱配置，确认会话归属后再恢复。',
  });
  const validate = (entry, prefix) => {
    const sessionId = clean(entry.session_id);
    const allowed = resumeThread
      ? resumeThread(entry, effective, opts, agentCfg.runtime, resolveSandbox)
      : (entry.sandbox === undefined || entry.sandbox === effective.sandbox) &&
        (effective.add_dirs || []).every(d => (entry.add_dirs || []).map(canonicalPath).includes(canonicalPath(d)));
    return allowed ? { status: 'resume', sessionId } : pause(prefix + '_permissions_mismatch', sessionId);
  };

  const main = state.main_session;
  if (clean(main?.session_id)) {
    const id = clean(main.session_id);
    if (clean(main.trust_domain) && domain && clean(main.trust_domain) !== domain) return pause('main_session_domain_mismatch', id);
    if (main.cwd && canonicalPath(main.cwd) !== cwd) return pause('main_session_cwd_mismatch', id);
    return validate(main, 'main_session');
  }
  const pinned = clean(opts.session_id) || clean(opts.conversation_id);
  const moved = state.session_cwd && canonicalPath(state.session_cwd) !== cwd;
  if (pinned) return moved ? pause('pinned_session_cwd_mismatch', pinned) : { status: 'resume', sessionId: pinned };

  const id = clean(state.session_id);
  if (!id || main) return fresh;
  if (clean(state.session_trust_domain) && clean(state.session_trust_domain) !== domain) {
    return pause('legacy_session_domain_mismatch', id);
  }
  if (moved) return pause('legacy_session_cwd_mismatch', id);
  const entries = Object.entries(state.thread_sessions || {});
  if (!entries.length) {
    return validate({ session_id: id, cwd: state.session_cwd || effective.baseCwd || process.cwd() }, 'legacy_session');
  }

  let latest;
  for (const [key, entry] of entries) {
    const isolated = /^discord:thread:\d+$/.test(key) || key.startsWith('clone:');
    const message = /^\d+$/.test(key);
    const peer = key.startsWith('rel_');
    if (!isolated && !message && !peer) return pause('legacy_session_conflict', id);
    if (clean(entry?.session_id) !== id) continue;
    if (isolated || (entry.cwd && canonicalPath(entry.cwd) !== cwd) ||
        (clean(entry.trust_domain) && domain && clean(entry.trust_domain) !== domain)) {
      return pause('legacy_session_conflict', id);
    }
    if (message && (!latest || Number(entry.updated_at || 0) >= Number(latest.updated_at || 0))) latest = entry;
  }
  if (!latest || !state.session_cwd) {
    return pause('unverified_legacy_main_session', id,
      `⚠️ 检测到未确认主频道归属的遗留会话 \`${id}\`（${latest ? '缺少工作目录记录' : '仅含协作/非主频道记录'}），为防串话已暂停自动新开并保留原状态；如需恢复请在 runtime_options 显式固定该 session_id/conversation_id，或清理该 listener 旧会话状态后重试。`);
  }
  return validate(latest, 'legacy_session');
}

export function resolveMainSessionEntry(state, options) {
  const decision = resolveMainSessionDecision(state, options);
  return decision.status === 'resume' ? decision.sessionId : '';
}
