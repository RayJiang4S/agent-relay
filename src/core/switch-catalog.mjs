import path from 'node:path';
import { canonicalPath } from './session-routing.mjs';
import { execFile, spawn } from 'node:child_process';
import {
  detectEmbeddedEffort,
  isAgyOrchestratorModel,
  isEffortAllowed,
  isModelAllowed,
  matchesModelPattern,
} from '../adapters/runtime/push-runner.mjs';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { expandPath } from './config.mjs';
import { killProcessGroup, resolveQuotaBins, runSingleFlight, stripAnsiForTui } from './quota.mjs';

export { detectEmbeddedEffort, isAgyOrchestratorModel, isEffortAllowed, isModelAllowed };
export const CODEX_VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
export const HIGH_COST_EFFORTS = new Set(['xhigh', 'max', 'ultra', 'persistent']);
const CATALOG_TTL_MS = 5 * 60 * 1000;
const catalogCache = new Map();

export const EFFORT_LABELS = {
  none: '无思考',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '极高（xhigh）',
  max: '最大（max）',
  ultra: 'Ultra（ultra）',
  persistent: '持久（persistent）',
};

export function clearSwitchCatalogCache() {
  catalogCache.clear();
}

export function isPushRuntime(agentCfg) {
  try {
    return getRuntimeAdapter(agentCfg?.runtime).mode === 'push';
  } catch {
    return false;
  }
}

export function sandboxLevel(value) {
  if (['read-only', 'readonly', 'ro'].includes(value)) return 2;
  if (['workspace-write', 'sandboxed', 'enabled', 'on', true, 'true'].includes(value)) return 1;
  if (['danger-full-access', 'full-access', 'off', 'disabled', 'none', false, 'false'].includes(value)) return 0;
  return null;
}

export function rootsOfAgent(cfg) {
  const opts = cfg?.runtime_options || {};
  return [opts.cwd || opts.cd, cfg?.cwd, ...[opts.allowed_cwds || cfg?.allowed_cwds].flat()].filter(Boolean);
}

export function withinRoots(dir, roots) {
  const target = canonicalPath(dir);
  return roots.some(root => {
    const rel = path.relative(canonicalPath(root), target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

function inheritsPrivileges(source, candidate, childRoots, { skipSandboxFloor = false } = {}) {
  const so = source.runtime_options || {};
  const co = candidate.runtime_options || {};
  for (const key of ['system_prompt', 'system_prompt_file']) {
    if (so[key] && so[key] !== co[key]) return false;
  }
  const peers = source.allow_peer_to;
  if (peers?.length && !peers.includes('*') && (!Array.isArray(candidate.allow_peer_to) ||
      !candidate.allow_peer_to.length || !candidate.allow_peer_to.every(rule => peers.includes(rule)))) return false;
  if (source.deny_peer_to?.some(rule => !candidate.deny_peer_to?.includes(rule))) return false;

  if (!skipSandboxFloor) {
    const sourceLevel = sandboxLevel(so.sandbox);
    const candidateLevel = sandboxLevel(co.sandbox);
    if (sourceLevel !== null ? candidateLevel === null || candidateLevel < sourceLevel :
        so.sandbox && so.sandbox !== co.sandbox) return false;
  }
  if (co.extra_args?.includes('--dangerously-skip-permissions') &&
      !so.extra_args?.includes('--dangerously-skip-permissions')) return false;

  const sourceRoots = rootsOfAgent(source);
  if (sourceRoots.length) {
    if (!childRoots.length || !childRoots.every(dir => withinRoots(dir, sourceRoots))) return false;
    if ([co.add_dirs || []].flat().some(dir =>
      !withinRoots(dir, sourceRoots) && ![so.add_dirs || []].flat().includes(dir))) return false;
  }
  return true;
}

export function listSwitchableAgents(cfg, clone, userId, { isOwner = false } = {}) {
  const agents = cfg?.agents || {};
  const bindings = Array.isArray(cfg?.channels?.discord?.bindings) ? cfg.channels.discord.bindings : [];
  const staticBound = new Set(bindings.filter((b) => b && b.enabled !== false && b.agent).map((b) => b.agent));
  const cloneDomain = String(clone?.trust_domain || agents?.[clone?.owner]?.trust_domain || '').trim() || 'default';
  const user = cfg?.users?.[String(userId || '')];
  const userAllowed = Array.isArray(user?.allowed_agents) && user.allowed_agents.length > 0
    ? user.allowed_agents
    : isOwner ? ['*'] : [];

  const currentAgent = agents?.[clone?.runtime_agent];
  const currentDomain = String(currentAgent?.trust_domain || '').trim();
  const ownerCfg = agents[clone?.owner];
  const sources = [...new Set([ownerCfg, currentAgent].filter(Boolean))];
  const ownerBinding = bindings.find(b => b && b.enabled !== false &&
    ((clone?.channel_id && String(b.channel_id) === String(clone.channel_id)) || b.agent === clone?.owner));
  const roleLimits = [...sources.map(s => s.allowed_roles), ownerBinding?.allowed_roles]
    .filter(roles => Array.isArray(roles) && roles.length && !roles.includes('*'));
  if (!isOwner && roleLimits.length) {
    const callerRole = String(user?.role || '').trim().toLowerCase();
    if (!callerRole || roleLimits.some(roles => !roles.map(r => String(r).toLowerCase()).includes(callerRole))) return [];
  }
  const promptLocked = sources.some(s => s.runtime_options?.system_prompt || s.runtime_options?.system_prompt_file);

  const isTargetPermitted = (id, agentCfg) => {
    if (!isPushRuntime(agentCfg)) return false;
    if (!userAllowed.includes('*') && !userAllowed.includes(id)) return false;
    if (id === clone?.runtime_agent) return true;
    if (agentCfg?.switchable === false) return false;
    const opts = agentCfg?.runtime_options || {};
    const owners = agentCfg.allowed_owners;
    if (Array.isArray(owners) && owners.length && !owners.includes('*') && !owners.includes(clone?.owner)) return false;
    if (agentCfg.switchable !== true) {
      if (id !== clone?.owner && staticBound.has(id)) return false;
      if (!promptLocked && (opts.system_prompt || opts.system_prompt_file)) return false;
    }
    for (const roles of roleLimits) {
      if (!Array.isArray(agentCfg.allowed_roles) || !agentCfg.allowed_roles.length ||
          !agentCfg.allowed_roles.every(role => roles.includes(role))) return false;
    }
    const targetDomain = String(agentCfg?.trust_domain || '').trim();
    if (currentDomain) {
      if (targetDomain !== currentDomain) return false;
    } else if (targetDomain && targetDomain !== 'default' && agentCfg?.switchable !== true) {
      return false;
    }
    if (targetDomain && targetDomain !== cloneDomain) return false;
    const denyTo = Array.isArray(agentCfg?.deny_peer_to) ? agentCfg.deny_peer_to : [];
    if (denyTo.includes(`domain:${cloneDomain}`) || denyTo.includes(clone?.owner) || denyTo.includes(clone?.clone_id)) {
      return false;
    }
    const cloneDeny = Array.isArray(clone?.deny_peer_to) ? clone.deny_peer_to : [];
    if (cloneDeny.includes(id) || (targetDomain && cloneDeny.includes(`domain:${targetDomain}`))) {
      return false;
    }
    const childRoots = rootsOfAgent(agentCfg);
    if (clone?.cwd && childRoots.length && !withinRoots(clone.cwd, childRoots)) return false;
    const returningToOwner = Boolean(isOwner && clone?.owner && id === clone.owner && agentCfg.switchable !== false);
    return sources.every(source => inheritsPrivileges(source, agentCfg, childRoots, {
      skipSandboxFloor: returningToOwner && source !== ownerCfg,
    }));
  };

  const eligible = Object.keys(agents).filter((id) => isTargetPermitted(id, agents[id])).sort();
  if (clone?.runtime_agent && eligible.includes(clone.runtime_agent)) {
    return [clone.runtime_agent, ...eligible.filter((id) => id !== clone.runtime_agent)];
  }
  return eligible;
}

function runCommandText(bin, args, timeoutMs = 5000, env) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err?.message || '' });
    });
  });
}

function probeCodexModelList(codexBin, timeoutMs = 5000, env) {
  return new Promise((resolve) => {
    const budget = Math.max(1000, Number(timeoutMs) || 5000);
    let child;
    let settled = false;
    let buffer = '';
    let sentList = false;
    let clearHardKill = () => {};

    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin?.end(); } catch {}
      clearHardKill = killProcessGroup(child);
      resolve(models);
    };

    try {
      child = spawn(codexBin, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        ...(env ? { env } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => finish(null), budget);
    timer.unref?.();

    const writeMsg = (obj) => {
      if (!settled && child.stdin?.writable) {
        try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
      }
    };

    child.on('error', () => finish(null));
    child.on('close', () => {
      clearHardKill();
      finish(null);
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
        if (msg.id === 1 && !sentList) {
          if (msg.error) return finish(null);
          sentList = true;
          writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });
          writeMsg({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} });
        } else if (msg.id === 2) {
          if (msg.error || !Array.isArray(msg.result?.data)) return finish(null);
          const models = msg.result.data
            .filter((m) => m && !m.hidden && (m.id || m.model))
            .map((m) => {
              const id = String(m.id || m.model).trim();
              const efforts = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
                .map((e) => String(e?.reasoningEffort || e || '').trim().toLowerCase())
                .filter((e) => CODEX_VALID_REASONING_EFFORTS.has(e));
              return {
                id,
                label: String(m.displayName || id).trim(),
                efforts: [...new Set(efforts)],
                defaultEffort: String(m.defaultReasoningEffort || '').trim().toLowerCase(),
                embeddedEffort: '',
                isDefault: Boolean(m.isDefault),
              };
            });
          return finish(models);
        }
      }
    });

    writeMsg({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-relay', version: '0.1' } } });
  });
}

export function parseAgyModelsOutput(raw) {
  const clean = stripAnsiForTui(raw);
  const models = [];
  const seen = new Set();
  for (const line of clean.split(/[\r\n]+/)) {
    const trimmed = line.trim();
    if (!trimmed || /fetching available models|usage:|error:/i.test(trimmed)) continue;
    const match = trimmed.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const embeddedEffort = detectEmbeddedEffort(id, label);
    models.push({
      id,
      label,
      efforts: [],
      defaultEffort: '',
      embeddedEffort,
      isDefault: false,
    });
  }
  return models;
}

export function parseGrokModelsOutput(raw) {
  const clean = stripAnsiForTui(raw);
  let defaultModel = '';
  const defMatch = clean.match(/Default model:\s*([a-z0-9._:\[\]=-]+)/i);
  if (defMatch) defaultModel = defMatch[1].trim();
  const models = [];
  const seen = new Set();
  for (const line of clean.split('\n')) {
    const match = line.match(/^\s*[*•-]\s+([a-z0-9][a-z0-9._:\[\]=-]*)/i);
    if (!match) continue;
    const id = match[1].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: id,
      efforts: [],
      defaultEffort: '',
      embeddedEffort: '',
      isDefault: id === defaultModel || /\(default\)/i.test(line),
    });
  }
  return { defaultModel, models };
}

function buildCatalogFallback(opts) {
  const ids = [];
  if (typeof opts?.model === 'string' && opts.model.trim()) ids.push(opts.model.trim());
  for (const pat of Array.isArray(opts?.allowed_models) ? opts.allowed_models : []) {
    const s = String(pat || '').trim();
    if (s && !s.includes('*') && !ids.includes(s)) ids.push(s);
  }
  return ids.map((id) => ({
    id,
    label: id,
    efforts: [],
    defaultEffort: '',
    embeddedEffort: detectEmbeddedEffort(id),
    isDefault: id === opts?.model,
  }));
}

function resolveCatalogCacheKey(agentCfg, { config = {}, env = process.env, homeDir } = {}) {
  const runtime = String(agentCfg?.runtime || '').trim();
  const opts = agentCfg?.runtime_options || {};
  const quotaBins = resolveQuotaBins(config, { env, homeDir });
  const bin = opts.command ? expandPath(String(opts.command))
    : opts.bin ? expandPath(String(opts.bin))
    : runtime === 'codex-exec' ? quotaBins.codexBin
    : runtime === 'agy-cli' ? quotaBins.agyBin
    : runtime === 'grok-cli' ? quotaBins.grokBin
    : '';
  return { runtime, opts, bin, cacheKey: `${runtime}:${bin}` };
}

function finalizeEngineCatalog(agentId, agentCfg, base) {
  const runtime = String(agentCfg?.runtime || '').trim();
  const opts = agentCfg?.runtime_options || {};
  const allowedModels = Array.isArray(opts.allowed_models) ? opts.allowed_models : null;
  const allowedEfforts = Array.isArray(opts.allowed_efforts) ? opts.allowed_efforts : null;
  let models = (base.models.length ? base.models : buildCatalogFallback(opts))
    .map((m) => {
      let efforts = [...(m.efforts || [])];
      if (!m.embeddedEffort && runtime === 'grok-cli') {
        if (Array.isArray(opts.model_efforts?.[m.id])) efforts = opts.model_efforts[m.id];
        else if (Array.isArray(opts.supported_efforts)) efforts = opts.supported_efforts;
      } else if (!m.embeddedEffort && runtime === 'agy-cli' && Array.isArray(opts.supported_efforts)) {
        efforts = opts.supported_efforts;
      }
      if (m.embeddedEffort) efforts = [];
      else efforts = efforts.filter((e) => isEffortAllowed(e, allowedEfforts));
      return { ...m, efforts };
    })
    .filter((m) => isModelAllowed(m.id, allowedModels));

  const configuredModel = typeof opts.model === 'string' ? opts.model.trim() : '';
  if (configuredModel && isModelAllowed(configuredModel, allowedModels) && !models.some((m) => m.id === configuredModel)) {
    models = [{
      id: configuredModel,
      label: configuredModel,
      efforts: Array.isArray(opts.supported_efforts) ? opts.supported_efforts.filter((e) => isEffortAllowed(e, allowedEfforts)) : [],
      defaultEffort: String(opts.reasoning_effort || opts.effort || '').trim().toLowerCase(),
      embeddedEffort: detectEmbeddedEffort(configuredModel),
      isDefault: true,
    }, ...models];
  }

  if (runtime === 'agy-cli') models = models.filter(m => isEffortAllowed(m.embeddedEffort, allowedEfforts));
  const defaultModel = configuredModel || models.find((m) => m.isDefault)?.id || models[0]?.id || '';
  return {
    agentId,
    runtime,
    source: base.source,
    defaultModel,
    models,
  };
}

export function peekCachedEngineCatalog(agentId, agentCfg, { config = {}, env = process.env, homeDir } = {}) {
  const { cacheKey } = resolveCatalogCacheKey(agentCfg, { config, env, homeDir });
  const cached = catalogCache.get(cacheKey);
  if (!cached || Date.now() - cached.at >= CATALOG_TTL_MS) return null;
  return finalizeEngineCatalog(agentId, agentCfg, cached.value);
}

export async function getEngineCatalog(agentId, agentCfg, {
  config = {},
  env = process.env,
  homeDir,
  timeoutMs = 5000,
  bypassCache = false,
} = {}) {
  const { runtime, bin, cacheKey } = resolveCatalogCacheKey(agentCfg, { config, env, homeDir });

  let base = null;
  if (!bypassCache) {
    const cached = catalogCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) {
      base = cached.value;
    }
  }

  if (!base) {
    base = await runSingleFlight(`catalog:${cacheKey}`, async () => {
      let models = null;
      let source = 'fallback';
      if (runtime === 'codex-exec' && bin) {
        models = await probeCodexModelList(bin, timeoutMs, env);
        if (models?.length) source = 'cli:codex app-server';
      } else if (runtime === 'agy-cli' && bin) {
        const res = await runCommandText(bin, ['models'], timeoutMs, env);
        const parsed = parseAgyModelsOutput(res.stdout);
        if (parsed.length) {
          models = parsed;
          source = 'cli:agy models';
        }
      } else if (runtime === 'grok-cli' && bin) {
        const res = await runCommandText(bin, ['models'], timeoutMs, env);
        const parsed = parseGrokModelsOutput(res.stdout);
        if (parsed.models.length) {
          models = parsed.models;
          source = 'cli:grok models';
        }
      }
      const value = { source, models: models || [] };
      if (source !== 'fallback') {
        catalogCache.set(cacheKey, { at: Date.now(), value });
      }
      return value;
    });
  }

  return finalizeEngineCatalog(agentId, agentCfg, base);
}

export function resolveEffectiveCloneSettings(clone, agentCfg, catalog) {
  const opts = agentCfg?.runtime_options || {};
  const cloneModel = String(clone?.model || '').trim();
  const cfgModel = String(opts.model || '').trim();
  const cliDefault = String(catalog?.defaultModel || '').trim();
  const modelValue = cloneModel || cfgModel || cliDefault;
  const modelSource = cloneModel ? 'clone' : cfgModel ? 'config_default' : cliDefault ? 'cli_default' : 'unknown';
  const entry = catalog?.models?.find((m) => m.id === modelValue) || null;
  const modelLabel = !modelValue
    ? '未知（默认）'
    : modelSource === 'clone'
      ? (entry?.label || modelValue)
      : `${entry?.label || modelValue}（默认）`;

  const embedded = entry?.embeddedEffort || detectEmbeddedEffort(modelValue);
  const cloneEffort = String(clone?.reasoning_effort || '').trim().toLowerCase();
  const cfgEffort = String(opts.reasoning_effort ?? opts.effort ?? '').trim().toLowerCase();
  const modelDefaultEffort = String(entry?.defaultEffort || '').trim().toLowerCase();

  let effort;
  if (isAgyOrchestratorModel(modelValue)) {
    effort = { value: '', source: 'planner', label: '由 Planner 决定' };
  } else if (embedded) {
    effort = { value: embedded, source: 'embedded', label: `${EFFORT_LABELS[embedded] || embedded}（模型内置）` };
  } else if (cloneEffort) {
    effort = { value: cloneEffort, source: 'clone', label: EFFORT_LABELS[cloneEffort] || cloneEffort };
  } else if (cfgEffort) {
    effort = { value: cfgEffort, source: 'config_default', label: `${EFFORT_LABELS[cfgEffort] || cfgEffort}（默认）` };
  } else if (modelDefaultEffort) {
    effort = { value: modelDefaultEffort, source: 'model_default', label: `${EFFORT_LABELS[modelDefaultEffort] || modelDefaultEffort}（默认）` };
  } else if (agentCfg?.runtime === 'grok-cli' && (!entry || entry.efforts.length === 0)) {
    effort = { value: '', source: 'unsupported', label: '未暴露（按模型默认）' };
  } else {
    effort = { value: '', source: 'unknown', label: '默认（未确认）' };
  }

  return {
    model: { value: modelValue, source: modelSource, label: modelLabel },
    effort,
    orchestratorPlanner: isAgyOrchestratorModel(modelValue)
      ? String(clone?.orchestrator_planner || opts.orchestrator_planner || '').trim() : '',
    modelEntry: entry,
  };
}

export function checkSameEngineOverrideCompatibility(runtimeName, { model = '', effort = '', orchestratorPlanner = '', catalog = null, agentCfg = null } = {}) {
  const opts = agentCfg?.runtime_options || {};
  if (model && !isModelAllowed(model, opts.allowed_models)) {
    return { ok: false, reason: `模型 \`${model}\` 不在当前 Relay 白名单（allowed_models）内。` };
  }
  const embedded = detectEmbeddedEffort(model);
  if (runtimeName === 'agy-cli') {
    if (!model && catalog) {
      return {
        ok: false,
        reason: catalog.models?.length
          ? '默认推荐组合不可用，请先在下方手选可用的 AGY 模型。'
          : '未找到可用的 AGY 模型。',
      };
    }
    if (isAgyOrchestratorModel(model)) {
      const planner = catalog && buildAgySwitchPresentation(catalog, opts).planners.find(p => p.model === model);
      if (effort || !planner?.variants.some(v => v.id === orchestratorPlanner)) {
        return { ok: false, reason: 'Planner 与编排模型不匹配或不在可用目录内，请重新选择。' };
      }
    } else if (orchestratorPlanner || (model && catalog && !catalog.models.some(m => m.id === model))
      || !isEffortAllowed(embedded, opts.allowed_efforts) || (embedded && effort && effort !== embedded)) {
      return { ok: false, reason: '模型与强度组合不可用，请重新选择。' };
    }
  }
  if (!embedded && effort && !isEffortAllowed(effort, opts.allowed_efforts)) {
    return { ok: false, reason: `强度 \`${effort}\` 不在当前 Relay 白名单（allowed_efforts）内。` };
  }
  const entry = model ? catalog?.models?.find((m) => m.id === model) : null;
  if (!embedded && effort) {
    if (runtimeName === 'codex-exec' && !CODEX_VALID_REASONING_EFFORTS.has(effort)) {
      return { ok: false, reason: `Codex 不支持思考强度 \`${effort}\`。` };
    }
    if (entry?.efforts?.length > 0 && !entry.efforts.includes(effort)) {
      return { ok: false, reason: `模型 \`${model}\` 不支持思考强度 \`${effort}\`。` };
    }
    if (runtimeName === 'grok-cli' && (!entry || entry.efforts.length === 0)) {
      return { ok: false, reason: `当前 Grok 模型 \`${model || '默认'}\` 未确认支持独立思考强度参数，已拦截以避免静默失效。` };
    }
  }
  return { ok: true };
}

export function classifySwitchConfirmation({
  model = '',
  effort = '',
  orchestratorPlanner = '',
  agentCfg = null,
} = {}) {
  const modelStr = String(model || '').trim();
  const plannerStr = String(orchestratorPlanner || '').trim();
  const orchestrated = isAgyOrchestratorModel(modelStr);
  const isVirtualOrchestrator = modelStr === AGY_ORCHESTRATOR_VIRTUAL_ID;
  const extraHighModels = Array.isArray(agentCfg?.runtime_options?.high_cost_models)
    ? agentCfg.runtime_options.high_cost_models
    : [];
  const effectiveEffort = (
    orchestrated
      ? (detectEmbeddedEffort(plannerStr) || String(effort || '').trim())
      : (detectEmbeddedEffort(modelStr) || String(effort || '').trim())
  ).toLowerCase();

  const reasons = [];
  if (HIGH_COST_EFFORTS.has(effectiveEffort)) {
    reasons.push(`高强度推理（${EFFORT_LABELS[effectiveEffort] || effectiveEffort}）`);
  }
  const highCostNameRe = /(?:^|[-_])(opus|ultra|max)(?:$|[-_])/i;
  if (!isVirtualOrchestrator) {
    if ((!orchestrated && highCostNameRe.test(modelStr))
      || (modelStr && extraHighModels.some((pat) => matchesModelPattern(modelStr, pat)))) {
      reasons.push(`高耗额模型（${modelStr}）`);
    }
    if (orchestrated && plannerStr
      && (highCostNameRe.test(plannerStr) || extraHighModels.some((pat) => matchesModelPattern(plannerStr, pat)))) {
      reasons.push(`高耗额模型（${plannerStr}）`);
    }
  }
  if (reasons.length > 0) {
    return {
      requiresConfirm: true,
      isHighCost: true,
      level: 'high_cost',
      reason: `所选配置包含${reasons.join('、')}，额度消耗显著更高。`,
    };
  }
  if (orchestrated) {
    return {
      requiresConfirm: true,
      isHighCost: false,
      level: 'confirm_orchestrator',
      reason: '自动编排的 Executor 模型由系统自动路由且不单独回传，额度占用取决于实际路由与执行轮次；启用前请确认编排配置。',
    };
  }
  return {
    requiresConfirm: false,
    isHighCost: false,
    level: 'none',
    reason: '',
  };
}

export function getHighCostWarning({ model = '', effort = '', orchestratorPlanner = '', agentCfg = null } = {}) {
  const res = classifySwitchConfirmation({ model, effort, orchestratorPlanner, agentCfg });
  return res.isHighCost ? res.reason : '';
}

export const AGY_ORCHESTRATOR_VIRTUAL_ID = '__orchestrator__';
export const DEFAULT_AGY_CROSS_MODEL = 'gemini-pro-orchestrator-neon';
export const DEFAULT_AGY_CROSS_PLANNER = 'gemini-4-neon-high';

export function pickCrossEngineDefaultSelection(agentCfg, catalog) {
  const runtime = String(agentCfg?.runtime || '').trim();
  const opts = agentCfg?.runtime_options || {};
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  if (runtime !== 'agy-cli') {
    const m = models.find(x => x.id === catalog?.defaultModel) || models[0];
    const cfgEff = String(opts.reasoning_effort ?? opts.effort ?? '').trim().toLowerCase();
    const effort = m?.embeddedEffort ? '' : (cfgEff && m?.efforts?.includes(cfgEff) ? cfgEff : (m?.defaultEffort || ''));
    return { model: m?.id || '', effort, orchestratorPlanner: '' };
  }
  const isDedicatedPool = Boolean(opts.system_prompt || opts.system_prompt_file);
  if (isDedicatedPool && typeof opts.model === 'string' && opts.model.trim()) {
    const cfgModel = opts.model.trim();
    const cfgPlanner = isAgyOrchestratorModel(cfgModel) ? String(opts.orchestrator_planner || '').trim() : '';
    const cfgEff = String(opts.reasoning_effort ?? opts.effort ?? '').trim().toLowerCase();
    const m = models.find(x => x.id === cfgModel);
    const eff = m?.embeddedEffort || isAgyOrchestratorModel(cfgModel)
      ? ''
      : (cfgEff && m?.efforts?.includes(cfgEff) ? cfgEff : (m?.defaultEffort || ''));
    if (m && checkSameEngineOverrideCompatibility('agy-cli', {
      model: cfgModel,
      effort: eff,
      orchestratorPlanner: cfgPlanner,
      catalog,
      agentCfg,
    }).ok) {
      return { model: cfgModel, effort: eff, orchestratorPlanner: cfgPlanner };
    }
  }
  const agy = buildAgySwitchPresentation(catalog || { models: [] }, opts);
  const neonPlanner = agy.planners.find(p => p.model === DEFAULT_AGY_CROSS_MODEL);
  const neonHigh = neonPlanner?.variants?.find(v => v.id === DEFAULT_AGY_CROSS_PLANNER);
  if (neonPlanner && neonHigh && checkSameEngineOverrideCompatibility('agy-cli', {
    model: DEFAULT_AGY_CROSS_MODEL,
    effort: '',
    orchestratorPlanner: DEFAULT_AGY_CROSS_PLANNER,
    catalog,
    agentCfg,
  }).ok) {
    return {
      model: DEFAULT_AGY_CROSS_MODEL,
      effort: '',
      orchestratorPlanner: DEFAULT_AGY_CROSS_PLANNER,
    };
  }
  return { model: '', effort: '', orchestratorPlanner: '' };
}

export function resolveAgyPlannerFamily(model) {
  if (!isAgyOrchestratorModel(model)) return '';
  return /-neon$/i.test(model) ? 'neon' : 'carbon';
}

export function inferAgyOrchestratorModelId(plannerModel) {
  const family = /^(?:gemini-4-)?(neon|carbon)(?:-|$)/i.exec(plannerModel)?.[1]?.toLowerCase();
  if (!family) return '';
  return family === 'neon' ? 'gemini-pro-orchestrator-neon' : 'gemini-pro-orchestrator';
}

// Menu keys never leave the UI. Keep the original catalogue IDs for execution.
export function buildAgySwitchPresentation(catalog, opts = {}) {
  const groups = new Map();
  const orchestrators = [];
  const ids = new Set(catalog.models.map(m => m.id));
  for (const entry of catalog.models) {
    const effort = detectEmbeddedEffort(entry.id);
    if (!isModelAllowed(entry.id, opts.allowed_models)
      || !isEffortAllowed(effort || entry.embeddedEffort, opts.allowed_efforts)) continue;
    if (isAgyOrchestratorModel(entry.id)) {
      orchestrators.push(entry);
      continue;
    }
    if (!effort) {
      groups.set(entry.id, entry);
      continue;
    }
    const base = entry.id.slice(0, -effort.length - 1);
    const id = ids.has(base) ? base + ':variants' : base;
    const label = { 'gemini-4-neon': 'Gemini Neon', 'gemini-4-carbon': 'Gemini Carbon' }[base]
      || (entry.label || base).replace(/\s*\([^()]+\)$/, '').replace(/-(low|medium|high|xhigh|max|none)$/i, '');
    const group = groups.get(id) || { id, label, variants: [], efforts: [] };
    group.variants.push({ id: entry.id, effort });
    group.efforts.push(effort);
    if (entry.isDefault || entry.id === catalog.defaultModel) group.isDefault = true;
    groups.set(id, group);
  }
  const models = [...groups.values()];
  const planners = [];
  for (const entry of orchestrators) {
    const family = resolveAgyPlannerFamily(entry.id);
    const base = 'gemini-4-' + family;
    const group = groups.get(base + ':variants') || groups.get(base);
    if (group?.variants) planners.push({ ...group, family, model: entry.id, name: family === 'neon' ? 'Neon' : 'Carbon' });
  }
  if (planners.length) models.unshift({ id: AGY_ORCHESTRATOR_VIRTUAL_ID, label: '🎭 Orchestrator（自动编排）' });
  const selected = model => isAgyOrchestratorModel(model)
    ? models.find(m => m.id === AGY_ORCHESTRATOR_VIRTUAL_ID)
    : models.find(m => m.id === model || m.variants?.some(v => v.id === model));
  return { models, planners, selected };
}
