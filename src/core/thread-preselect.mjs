import path from 'node:path';
import { canonicalPath } from './session-routing.mjs';
import { getHighCostWarning } from './switch-catalog.mjs';

const pause = reason => ({ ok: false, action: 'pause', reason });
const options = cfg => cfg?.runtime_options || {};
const modelOf = cfg => options(cfg).model || cfg?.model || '';
const families = ['agy', 'claude', 'codex', 'grok'];

export function parseFirstMessageEngineDirective(text) {
  const input = String(text || '').trimStart();
  const match = input.match(/^(?:\/use\s+|用\s*|引擎[:：]\s*)(codex|agy|claude|grok)(?=\s|$|[：:,，])/i)
    || input.match(/^\[(?:engine|引擎)[:：]\s*(codex|agy|claude|grok)\s*\]/i);
  if (!match) return { matched: false };
  const result = { matched: true, family: match[1].toLowerCase(), model: '', effort: '' };
  let tail = input.slice(match[0].length);
  for (;;) {
    const flag = tail.match(/^[ \t]+--(model|effort)(?:=|[ \t]+)([\w.-]+)/i);
    if (!flag) break;
    result[flag[1].toLowerCase()] = flag[2];
    tail = tail.slice(flag[0].length);
  }
  return result;
}

export function isClaudePoolAgent(cfg) {
  return cfg?.runtime === 'agy-cli' && /^claude-/i.test(modelOf(cfg));
}

export function resolveOwnerEngineFamily(cfg = {}) {
  const opts = options(cfg);
  const explicit = cfg.engine_family || opts.engine_family;
  if (explicit) return String(explicit).trim().toLowerCase();
  switch (cfg.runtime || 'wait-queue') {
    case 'codex-exec': case 'codex-queue': return 'codex';
    case 'grok-cli': return 'grok';
    case 'agy-cli': return isClaudePoolAgent(cfg) ? 'claude' : 'agy';
    case 'wait-queue': return String(cfg.desktop_engine || opts.desktop_engine || cfg.engine || opts.engine || 'agy').toLowerCase();
    default: return '';
  }
}

function within(dir, roots) {
  return roots.some(root => !/^\.\.(?:\/|$)/.test(path.relative(canonicalPath(root), canonicalPath(dir))));
}
const rootsOf = cfg => [options(cfg).cwd || options(cfg).cd, cfg.cwd,
  ...[options(cfg).allowed_cwds || cfg.allowed_cwds].flat()].filter(Boolean);

export function checkLeastPrivilegeInheritance({
  parentId, parentCfg: p, parentBinding: binding, candidateId, candidateCfg: c, requestedCwd,
}) {
  if (!p || !c || String(p.trust_domain || '').trim() !== String(c.trust_domain || '').trim()) return pause('trust_domain_mismatch');
  const po = options(p), co = options(c);
  const denied = p.deny_peer_to || [];
  if (parentId !== candidateId && (denied.includes('*') || denied.includes(candidateId) ||
      denied.includes('domain:' + (c.trust_domain || 'default')) ||
      denied.some(id => !c.deny_peer_to?.includes(id)))) return pause('peer_restricted');
  if (p.allow_peer_to?.length && !p.allow_peer_to.includes('*') && (!c.allow_peer_to?.length ||
      c.allow_peer_to.some(rule => !p.allow_peer_to.includes(rule)))) return pause('peer_restricted');
  for (const key of ['system_prompt', 'system_prompt_file']) {
    if (po[key] && po[key] !== co[key]) return pause('prompt_restricted');
  }
  for (const roles of [p.allowed_roles, ...(p === c ? [] : [binding?.allowed_roles])]) {
    if (roles?.length && !roles.includes('*') && (!c.allowed_roles?.length ||
        c.allowed_roles.some(role => !roles.includes(role)))) return pause('roles_restricted');
  }
  if (po.sandbox && po.sandbox !== co.sandbox) return pause('sandbox_mismatch');
  if (co.extra_args?.includes('--dangerously-skip-permissions') && !po.extra_args?.includes('--dangerously-skip-permissions')) {
    return pause('permission_escalation');
  }
  const parentRoots = rootsOf(p), childRoots = rootsOf(c);
  if (parentRoots.length && (!childRoots.length || childRoots.some(dir => !within(dir, parentRoots)))) return pause('cwd_escalation');
  if (parentRoots.length && [co.add_dirs || []].flat().some(dir =>
    !within(dir, parentRoots) && ![po.add_dirs || []].flat().includes(dir))) return pause('cwd_escalation');
  if (requestedCwd && ((parentRoots.length && !within(requestedCwd, parentRoots)) ||
      !childRoots.length || !within(requestedCwd, childRoots))) return pause('cwd_restricted');
  return { ok: true };
}

export function resolveThreadEngineSelection({
  config, store, ownerId, parentBinding = null, threadId = '', existingClone, existingRoute,
  firstMessageText = '', explicitEngine = '', explicitModel = '', explicitEffort = '',
  requestedCwd = '', allowHighCost = false,
}) {
  const agents = config.agents || {};
  const locked = existingClone || existingRoute || (threadId &&
    (store?.findCloneByThread?.(threadId) || store?.readThreadRoute?.(threadId)));
  if (locked) {
    const cfg = agents[locked.runtime_agent];
    return { ok: true, action: 'reuse_locked', locked: true, runtime_agent: locked.runtime_agent,
      engine_family: locked.engine_family || resolveOwnerEngineFamily(cfg),
      model: locked.model || modelOf(cfg), effort: locked.effort || locked.reasoning_effort || options(cfg).reasoning_effort || '',
      cwd: locked.cwd || '', trust_domain: locked.trust_domain || cfg?.trust_domain || '',
      directive_matched: Boolean(locked.directive_matched), warning: '' };
  }
  const parentCfg = Object.hasOwn(agents, ownerId) && agents[ownerId];
  if (!parentCfg) return pause('unknown_owner');
  const directive = parseFirstMessageEngineDirective(firstMessageText);
  const fallback = parentBinding?.thread_fallback_runtime || options(parentCfg).thread_fallback_runtime;
  const request = explicitEngine || directive.family || fallback || resolveOwnerEngineFamily(parentCfg);
  const byId = (explicitEngine || fallback) && !families.includes(request) && Object.hasOwn(agents, request);
  const family = byId ? resolveOwnerEngineFamily(agents[request]) : request;
  if (!families.includes(family)) return pause('no_matching_headless_runtime');
  if (!explicitEngine && !directive.matched && family !== resolveOwnerEngineFamily(parentCfg)) {
    return pause('no_matching_headless_runtime');
  }
  let failure;
  for (const id of new Set([ownerId, ...Object.keys(agents)])) {
    const cfg = agents[id], opts = options(cfg);
    if (!['agy-cli', 'codex-exec', 'grok-cli'].includes(cfg.runtime) || cfg.enabled === false ||
        (byId && id !== request) || resolveOwnerEngineFamily(cfg) !== family ||
        (!byId && family === 'agy' && isClaudePoolAgent(cfg))) continue;
    const cwd = requestedCwd || parentBinding?.cwd || options(parentCfg).cwd || options(parentCfg).cd || parentCfg.cwd || opts.cwd || opts.cd || cfg.cwd || '';
    const guard = checkLeastPrivilegeInheritance({ parentId: ownerId, parentCfg, parentBinding,
      candidateId: id, candidateCfg: cfg, requestedCwd: cwd });
    if (!guard.ok) { failure ||= guard; continue; }
    if (['single', 'none'].includes(opts.session_mode)) { failure ||= pause('thread_isolation_required'); continue; }
    const model = explicitModel || directive.model || modelOf(cfg);
    if (family === 'agy' && /^claude-/i.test(model) && !byId) return pause('model_family_mismatch');
    const effort = explicitEffort || directive.effort || opts.reasoning_effort || opts.effort || '';
    const warning = getHighCostWarning({ model, effort, agentCfg: cfg });
    const route = { runtime_agent: id, engine_family: family, model, effort, cwd,
      trust_domain: cfg.trust_domain || '', directive_matched: directive.matched };
    if (warning && !allowHighCost) return { ...route, ok: false, action: 'confirm_high_cost', warning };
    return { ...route, ok: true, action: 'selected', warning: '' };
  }
  return failure || pause('no_matching_headless_runtime');
}
