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

export function resolveMainSessionEntry(state = {}, {
  agentCfg = {}, effective = {}, opts = agentCfg.runtime_options || {}, resolveSandbox,
  resumeThread,
} = {}) {
  if (effective.ephemeral || opts.resume === false) return '';
  const domain = clean(agentCfg.trust_domain);
  const main = state.main_session;
  const pinned = clean(opts.session_id || opts.conversation_id);
  const cwd = canonicalPath(effective.cwd || process.cwd());
  let entry = main;
  if (main && clean(main.session_id)) {
    if (clean(main.trust_domain) && domain && clean(main.trust_domain) !== domain) return '';
  } else {
    if (main && !pinned) return '';
    const threads = Object.values(state.thread_sessions || {});
    const id = pinned || clean(state.session_id);
    if (!id || (!pinned && (threads.some(t => clean(t?.session_id) === id) ||
        (state.session_trust_domain && clean(state.session_trust_domain) !== domain) ||
        (!state.session_cwd && threads.length)))) return '';
    entry = { session_id: id, cwd: state.session_cwd || effective.baseCwd || process.cwd() };
  }
  if (entry.cwd && canonicalPath(entry.cwd) !== cwd) return '';
  if (resumeThread) return resumeThread(entry, effective, opts, agentCfg.runtime, resolveSandbox);
  if (entry.sandbox !== undefined && entry.sandbox !== effective.sandbox) return '';
  if ((effective.add_dirs || []).some(d => !(entry.add_dirs || []).map(canonicalPath).includes(canonicalPath(d)))) return '';
  return clean(entry.session_id);
}
