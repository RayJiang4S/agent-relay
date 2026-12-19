import path from 'node:path';
import { canonicalPath } from './session-routing.mjs';
import { classifySwitchConfirmation, detectEmbeddedEffort, isEffortAllowed, isModelAllowed, isAgyOrchestratorModel } from './switch-catalog.mjs';

const pause = reason => ({ ok: false, action: 'pause', reason });
const options = cfg => cfg?.runtime_options || {};
const modelOf = cfg => options(cfg).model || cfg?.model || '';
const families = ['agy', 'claude', 'codex', 'grok'];

const effortNames = { 无: 'none', 低: 'low', 中: 'medium', 高: 'high', 极高: 'xhigh', 最大: 'max' };
const normalizeEffort = value => Object.hasOwn(effortNames, value) ? effortNames[value] : String(value).toLowerCase();

export function parseFirstMessageEngineDirective(text) {
  const input = String(text || '').trim();
  const miss = { matched: false };
  const bracket = input.match(/^\[(?:engine|引擎)[:：]\s*(codex|agy|claude|grok)(?=\s|\])\s*([^\]\n]*)\]/i);
  const match = bracket || input.match(/^(?:\/?use\s+|引擎[:：]\s*|(?:这个|当前|此|本)?(?:分身|线程|子区|thread|频道)?\s*(?:(?:请|先|默认|固定)\s+|(?:切换成|改为|改用|使用|用)\s*))(codex|agy|claude|grok)(?=\s|$|[：:,，。；;])/i);
  if (!match) return miss;
  const result = { matched: true, family: match[1].toLowerCase(), model: '', effort: '' };
  const after = input.slice(match[0].length).replace(/^[ \t]+/, '');
  let tail = bracket ? bracket[2] : after;
  const model = tail.match(/^([a-z0-9][\w.-]*)(?=$|\s|[,，。；;:：?？]|(?:思考)?强度)/i);
  if (model) {
    result.model = model[1].toLowerCase();
    tail = tail.slice(model[0].length);
  }
  const externalFlags = bracket && /^(?:--|[,，]?(?:思考)?强度)/.test(after);
  if (externalFlags) tail += ' ' + after;
  for (;;) {
    const flag = tail.match(/^[ \t,，;；]*(?:--(model|effort)(?:=|[ \t]+)|(?:思考)?强度[:：= \t]*)([\w.-]+|极高|最大|无|低|中|高)(?=$|\s|[,，。；;:：?？])/i);
    if (!flag) break;
    const key = flag[1]?.toLowerCase() || 'effort';
    if (result[key]) return { ...result, invalid: key };
    result[key] = key === 'effort' ? normalizeEffort(flag[2]) : flag[2].toLowerCase();
    tail = tail.slice(flag[0].length);
  }
  const directiveEnd = bracket && !externalFlags ? match[0].length : input.length - tail.length;
  const remainder = input.slice(directiveEnd);
  const taskBody = remainder.trim();
  const cues = /[?？]|还是|讨论|对比|比较|觉得|怎么样|是否|要不要|能不能|可不可以|能否|为什么|为何|之前|昨天|上次|刚才|哪个|跑过|失败了|吗/u;
  const continuation = !/^[ \t]*[,，;；\r\n]/.test(remainder);
  if (cues.test(input.slice(0, directiveEnd)) || (continuation && (
      /^(?:还是|或(?:者)?\s*(?:codex|agy|claude|grok)\b|怎么样|好不好|行不行|行吗|可不可以|值不值得|吗[?？!！。]?$|[?？]+$)/i.test(taskBody) ||
      /^(?:之前|昨天|上次|刚才|跑过|失败了|是否|要不要|能不能|能否|哪个)/.test(taskBody)))) return miss;
  const incomplete = tail.match(/^[ \t,，;；]*(--model|--effort|(?:思考)?强度)/i);
  if (incomplete) result.invalid = incomplete[1].toLowerCase() === '--model' ? 'model' : 'effort';
  return result;
}

const aliasFamilies = new Map(Object.entries({
  astra: 'codex', neon: 'agy', carbon: 'agy', sonnet: 'claude', opus: 'claude',
}));

function resolveModel(cfg, family, requested, effort) {
  const opts = options(cfg);
  const configured = modelOf(cfg);
  if (!requested) return configured;
  const alias = requested.toLowerCase();
  const allowed = Array.isArray(opts.allowed_models) ? opts.allowed_models : [];
  const pool = [configured, ...allowed].filter(id => id && !id.includes('*') && isModelAllowed(id, opts.allowed_models));
  if (!aliasFamilies.has(alias)) {
    return pool.find(id => id.toLowerCase() === alias) ||
      (allowed.length && isModelAllowed(requested, allowed) ? requested : '');
  }
  if (aliasFamilies.get(alias) !== family) return '';
  if (family === 'agy' && effort) {
    const variant = 'gemini-4-' + alias + '-' + effort;
    if (allowed.length && isModelAllowed(variant, allowed)) return variant;
  }
  return pool.find(id => {
    const name = id.toLowerCase();
    if (family === 'agy') return name.startsWith('gemini-4-' + alias + '-') &&
      (!effort || name.endsWith('-' + effort));
    return name.includes(alias) && (family !== 'claude' || name.startsWith('claude-'));
  }) || '';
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

function sandboxLevel(value) {
  if (['read-only', 'readonly', 'ro'].includes(value)) return 2;
  if (['workspace-write', 'sandboxed', 'enabled', 'on', true, 'true'].includes(value)) return 1;
  if (['danger-full-access', 'full-access', 'off', 'disabled', 'none', false, 'false'].includes(value)) return 0;
  return null;
}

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
  const parentLevel = sandboxLevel(po.sandbox);
  const candidateLevel = sandboxLevel(co.sandbox);
  if (parentLevel !== null ? candidateLevel === null || candidateLevel < parentLevel :
      po.sandbox && po.sandbox !== co.sandbox) return pause('sandbox_mismatch');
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
  if (directive.invalid) return pause(directive.invalid === 'model' ? 'model_mismatch' : 'effort_disallowed');
  const wanted = explicitModel || directive.model || '';
  const intensity = normalizeEffort(explicitEffort || directive.effort || '');
  const fallback = parentBinding?.thread_fallback_runtime || options(parentCfg).thread_fallback_runtime;
  const request = explicitEngine || directive.family || fallback || resolveOwnerEngineFamily(parentCfg);
  const byId = (explicitEngine || fallback) && !families.includes(request) && Object.hasOwn(agents, request);
  const staticBound = new Set((config.channels?.discord?.bindings || [])
    .filter(b => b && b.enabled !== false && b.agent).map(b => String(b.agent)));
  const forbidden = id => id !== ownerId && staticBound.has(id) && agents[id].thread_selectable !== true;
  if (byId && forbidden(request)) return pause('static_owner_forbidden');
  const family = byId ? resolveOwnerEngineFamily(agents[request]) : request;
  if (!families.includes(family)) return pause('no_matching_headless_runtime');
  if (!explicitEngine && !directive.matched && family !== resolveOwnerEngineFamily(parentCfg)) {
    return pause('no_matching_headless_runtime');
  }
  const isUnscopedLegacyPool = id => {
    const cfg = agents[id];
    const opts = options(cfg);
    return Boolean(cfg) && ['agy-cli', 'codex-exec', 'grok-cli'].includes(cfg.runtime) &&
      !String(cfg.trust_domain || '').trim() && !staticBound.has(id) &&
      !opts.system_prompt && !opts.system_prompt_file;
  };
  let mappedFrom = '';
  let matchExactId = byId;
  if (byId && String(parentCfg.trust_domain || '').trim() && isUnscopedLegacyPool(request)) {
    const directCheck = checkLeastPrivilegeInheritance({ parentId: ownerId, parentCfg, parentBinding,
      candidateId: request, candidateCfg: agents[request], requestedCwd });
    if (!directCheck.ok) {
      // Unscoped legacy pool cannot cross into a domain-scoped owner directly: map within the same engine family only.
      matchExactId = false;
      mappedFrom = request;
    }
  }
  const parentEffort = normalizeEffort(options(parentCfg).reasoning_effort || options(parentCfg).effort || '');
  const desiredEffort = intensity || (family === resolveOwnerEngineFamily(parentCfg) ? parentEffort : '');
  let failure, domainFailure;
  for (const id of new Set([ownerId, ...Object.keys(agents)])) {
    if (forbidden(id)) continue;
    const cfg = agents[id], opts = options(cfg);
    if (!['agy-cli', 'codex-exec', 'grok-cli'].includes(cfg.runtime) || cfg.enabled === false ||
        (matchExactId && id !== request) || resolveOwnerEngineFamily(cfg) !== family ||
        (!byId && family === 'agy' && isClaudePoolAgent(cfg)) ||
        (mappedFrom && !String(cfg.trust_domain || '').trim())) continue;
    const cwd = requestedCwd || parentBinding?.cwd || options(parentCfg).cwd || options(parentCfg).cd || parentCfg.cwd || opts.cwd || opts.cd || cfg.cwd || '';
    const guard = checkLeastPrivilegeInheritance({ parentId: ownerId, parentCfg, parentBinding,
      candidateId: id, candidateCfg: cfg, requestedCwd: cwd });
    if (!guard.ok) {
      if (guard.reason === 'trust_domain_mismatch') domainFailure ||= guard;
      else failure ||= guard;
      continue;
    }
    if (['single', 'none'].includes(opts.session_mode)) { failure ||= pause('thread_isolation_required'); continue; }
    const model = resolveModel(cfg, family, wanted, intensity);
    if ((wanted && !model) || !isModelAllowed(model, opts.allowed_models) ||
        (family === 'claude' && !/^claude-/i.test(model))) {
      failure = pause('model_mismatch');
      continue;
    }
    if (family === 'agy' && /^claude-/i.test(model) && !byId) return pause('model_family_mismatch');
    const embedded = detectEmbeddedEffort(model);
    const effort = desiredEffort || embedded || (isAgyOrchestratorModel(model) ? '' : opts.reasoning_effort || opts.effort || '');
    if ((embedded && effort !== embedded) || !isEffortAllowed(effort, opts.allowed_efforts) ||
        (intensity && (!/^(none|low|medium|high|xhigh|max|ultra|persistent)$/.test(intensity) ||
          (family === 'codex' && intensity === 'none') || isAgyOrchestratorModel(model)))) {
      failure = pause('effort_disallowed');
      continue;
    }
    const confirm = classifySwitchConfirmation({
      model,
      effort,
      orchestratorPlanner: opts.orchestrator_planner,
      agentCfg: cfg,
    });
    const warning = confirm.requiresConfirm ? confirm.reason : '';
    const route = { ...(isAgyOrchestratorModel(model) && opts.orchestrator_planner &&
      { orchestrator_planner: opts.orchestrator_planner }), runtime_agent: id, engine_family: family, model, effort, cwd,
      trust_domain: cfg.trust_domain || '', directive_matched: directive.matched,
      ...(mappedFrom ? { mapped_from: mappedFrom } : {}) };
    if (warning && !allowHighCost) {
      return { ...route, ok: false, action: 'confirm_high_cost', warning, is_high_cost: Boolean(confirm.isHighCost) };
    }
    return { ...route, ok: true, action: 'selected', warning: '' };
  }
  return failure || domainFailure || pause('no_matching_headless_runtime');
}

export function listAuthorizedThreadCandidates({
  config, store, ownerId, parentBinding = null, requestedCwd = '',
} = {}) {
  const candidates = [];
  const seenAgents = new Set();
  const specs = [
    { choice: 'default', explicitEngine: '' },
    { choice: 'agy', explicitEngine: 'agy' },
    { choice: 'codex', explicitEngine: 'codex' },
    { choice: 'grok', explicitEngine: 'grok' },
    { choice: 'claude', explicitEngine: 'claude' },
  ];
  for (const spec of specs) {
    const res = resolveThreadEngineSelection({
      config, store, ownerId, parentBinding, requestedCwd,
      explicitEngine: spec.explicitEngine, allowHighCost: false,
    });
    if (!res.ok || seenAgents.has(res.runtime_agent)) continue;
    seenAgents.add(res.runtime_agent);
    const cfg = config?.agents?.[res.runtime_agent] || {};
    candidates.push({
      choice: spec.choice,
      runtime_agent: res.runtime_agent,
      engine_family: res.engine_family,
      model: res.model || '',
      effort: res.effort || '',
      label: spec.choice === 'default'
        ? `默认（${cfg.name || res.runtime_agent}）`
        : (cfg.name || spec.choice.toUpperCase()),
    });
  }
  return candidates;
}

const pauseGuidance = {
  model_mismatch: '指定模型不可用或未获授权，请检查模型名称和白名单。',
  effort_disallowed: '指定强度与模型或授权范围不匹配，请重新选择。',
  no_matching_headless_runtime: '找不到可用的后台引擎。请配置同一信任域、权限受限的后台执行器，或指定可用引擎。',
  trust_domain_mismatch: '执行器的信任域缺失或不一致。请选择与父频道同域的执行器。',
  static_owner_forbidden: '该执行器已绑定其他业务频道。请选择专用的后台执行器。',
  prompt_restricted: '执行器未继承父频道的提示词限制。请先对齐系统提示词。',
  roles_restricted: '执行器允许的角色范围过大。请收紧角色权限。',
  peer_restricted: '协作权限不匹配。请核对允许和禁止协作的对象。',
  sandbox_mismatch: '沙箱配置不一致。请对齐父频道的沙箱限制。',
  permission_escalation: '执行器会扩大权限。请移除绕过权限检查的参数。',
  cwd_escalation: '执行器可访问的目录超出父频道范围。请缩小目录授权。',
  cwd_restricted: '当前工作目录未获授权。请选择双方均允许的目录。',
  locked_route_changed: '已锁定的引擎配置发生变化。请恢复原配置或新建子区。',
  confirm_high_cost: '所选模型或强度消耗较高。请先确认高耗额模式，或指定常规模型和强度。',
  thread_isolation_required: '该执行器不支持独立会话。请启用按子区隔离的会话模式。',
  model_family_mismatch: '模型与引擎不匹配。请选择该引擎支持的模型。',
};

export function formatThreadPauseNotice(route, { ownerId = '', ownerName = '', trustDomain = '' } = {}) {
  const safeDomain = trustDomain === 'family_restricted' ? '' : trustDomain;
  const label = [ownerName || ownerId, safeDomain].filter(Boolean).join(' · ');
  if (route?.action === 'confirm_high_cost' && route?.is_high_cost === false && route?.warning) {
    return `🧩 请确认子区编排配置${label ? '（' + label + '）' : ''}，消息未进入主会话。${route.warning}`;
  }
  const guidance = pauseGuidance[route.reason || route.action] || '请检查父频道的引擎和权限配置。';
  return `⚠️ 子区已暂停${label ? '（' + label + '）' : ''}，消息未进入主会话。${guidance}`;
}
