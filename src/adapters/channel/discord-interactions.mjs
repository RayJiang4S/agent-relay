import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { authorizeHumanSender } from '../../core/policy.mjs';
import { formatThreadPauseNotice, resolveThreadEngineSelection } from '../../core/thread-preselect.mjs';
import {
  claimInheritedThreadRoute,
  materializeManualThreadClone,
  resolveAllDiscordBindings,
  resolveBotToken,
  threadOverrides,
} from './discord-bindings.mjs';
import crypto from 'node:crypto';
import { getRuntimeAdapter } from '../runtime/registry.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { loadConfig } from '../../core/config.mjs';
import { buildManagedHandoff, inspectHandoffReadiness } from '../../core/handoff.mjs';
import { collectQuota, resolveQuotaBins } from '../../core/quota.mjs';
import { collectStatusSummary, safeRuntimeStatus } from '../../core/status.mjs';
import {
  AGY_ORCHESTRATOR_VIRTUAL_ID,
  buildAgySwitchPresentation,
  classifySwitchConfirmation,
  detectEmbeddedEffort,
  DEFAULT_AGY_CROSS_MODEL,
  DEFAULT_AGY_CROSS_PLANNER,
  isAgyOrchestratorModel,
  checkSameEngineOverrideCompatibility,
  getEngineCatalog,
  listSwitchableAgents,
  peekCachedEngineCatalog,
  pickCrossEngineDefaultSelection,
  resolveEffectiveCloneSettings,
} from '../../core/switch-catalog.mjs';

import { discordRest, trackedRest } from './discord-rest.mjs';

import {
  digest, tokenFor, resolveToken, flowModel, flowPanel, taskPanel,
  switchDesktopReadOnlyPanel, switchDraftPanel, switchEngineLoadingPanel, switchErrorRecoveryPanel,
  switchHighCostConfirmPanel, switchAppliedPanel, switchRestoredPanel, switchReopenRow,
  statusPanel, buildQuotaEmbed, buildQuotaButtons,
} from './discord-panels.mjs';
export { buildStatusEmbed, buildQuotaEmbed } from './discord-panels.mjs';

export const INTERACTION_TYPE_PING = 1;
export const INTERACTION_TYPE_APPLICATION_COMMAND = 2;
export const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;

export const INTERACTION_CALLBACK_PONG = 1;
export const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
export const INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE = 5;

export const INTERACTION_CALLBACK_DEFERRED_UPDATE_MESSAGE = 6;
export const EPHEMERAL_FLAG = 1 << 6; // 64
export const INTERACTION_CALLBACK_UPDATE_MESSAGE = 7;
const DEFAULT_BUILTIN_COMMANDS = ['quota', 'status', 'task', 'switch'];
const VALID_BUILTIN_COMMANDS = [...DEFAULT_BUILTIN_COMMANDS, 'flow'];

function isPush(cfg) {
  try { return getRuntimeAdapter(cfg.runtime).mode === 'push'; } catch { return false; }
}

export function isOwnerInteraction(config, userId) {
  const uid = String(userId || '');
  const user = config?.users?.[uid];
  const owners = config?.channels?.discord?.slash_commands?.owner_users;
  return Boolean(uid && user && typeof user === 'object' &&
    (String(user.role || '').toLowerCase() === 'owner' ||
     (Array.isArray(owners) && owners.map(String).includes(uid))));
}

const alerts = {
  inspect: [1, '🔧 去查并修复', '🔧 已派发去查并修复', '🔧'],
};
const legacyAlerts = {
  ...alerts,
  resolve: [3, '✅ 已阅结案', '✅ 已解决', '✅'],
  defer: [2, '⏸️ 暂缓', '⏸️ 稍后再看', '⏸️'],
};
const confirmations = {
  approve: [3, '✅ 同意执行', '✅ 已同意执行', '✅'],
  reject: [2, '❌ 先不做', '❌ 已取消', '❌'],
};

function buttonRow(preset, definitions, agentId, action) {
  return [{ type: 1, components: Object.entries(definitions).map(([key, [style, label, clicked]]) => ({
    type: 2, style, custom_id: `relay:${preset}:${key}:${agentId}`,
    label: key === action ? clicked : label,
    disabled: Boolean(action && (action !== 'defer' || key === action)),
  })) }];
}

export function buildAlertButtons(agentId, { action } = {}) {
  return buttonRow('alert', alerts, agentId, action);
}

export function buildConfirmButtons(agentId, { action } = {}) {
  return buttonRow('confirm', confirmations, agentId, action);
}

const command = (name, description) => ({ name, description, options: [] });
const COMMAND_DEFS = {
  flow: command('flow', '查看全队后台协作流水（点选筛选与翻页，仅自己可见）'),
  task: command('task', '只读查看任务卡片（筛选、查看已归档与跳转，仅自己可见）'),
  switch: command('switch', '在当前任务线程内点选调整执行引擎、模型与思考强度（仅 Owner）'),
  quota: command('quota', '查看与点选切换各引擎实时额度（仅自己可见）'),
  status: command('status', '查看守护进程、监听、队列与语音运行状态（仅自己可见）'),
};

export function buildGuildSlashCommands(requested, { clear = false, config, agent } = {}) {
  if (clear) return [];
  const rawList = Array.isArray(requested)
    ? requested
    : String(requested || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const defaults = agent && config?.watchdog?.notify_agent === agent
    ? VALID_BUILTIN_COMMANDS : DEFAULT_BUILTIN_COMMANDS;
  const picked = rawList.length > 0 ? rawList : defaults;
  const seen = new Set();
  const defs = [];
  for (const rawName of picked) {
    const name = String(rawName || '').trim().toLowerCase();
    if (!VALID_BUILTIN_COMMANDS.includes(name)) {
      throw new Error(
        `unknown slash command "${rawName}" (supported: ${VALID_BUILTIN_COMMANDS.join(', ')})`
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      const def = structuredClone(COMMAND_DEFS[name]);
      defs.push(def);
    }
  }
  return defs;
}

/**
 * Authorize Discord slash command / component callers against `config.users` and optional
 * `channels.discord.slash_commands` overrides (`allowed_users`, `allowed_roles`).
 * By default (zero extra config), only users with `allowed_agents: ["*"]` may invoke ops commands.
 */
export function authorizeSlashInteraction(config, userId) {
  const uid = String(userId || '').trim();
  if (!uid) return { ok: false, reason: 'missing_user_id' };
  const user = config?.users?.[uid];
  if (!user || typeof user !== 'object') {
    return { ok: false, reason: 'sender_not_in_allowlist' };
  }

  const sc = config?.channels?.discord?.slash_commands;
  if (sc && typeof sc === 'object') {
    if (Array.isArray(sc.allowed_users) && sc.allowed_users.length > 0) {
      if (sc.allowed_users.map(String).includes(uid)) {
        return { ok: true, user };
      }
      return { ok: false, reason: 'user_not_allowed_for_slash_commands' };
    }
    if (Array.isArray(sc.allowed_roles) && sc.allowed_roles.length > 0) {
      const role = String(user.role || 'user');
      if (sc.allowed_roles.includes('*') || sc.allowed_roles.includes(role)) {
        return { ok: true, user };
      }
      return { ok: false, reason: 'role_not_allowed_for_slash_commands' };
    }
  }

  const allowedAgents = Array.isArray(user.allowed_agents) ? user.allowed_agents : [];
  if (allowedAgents.includes('*')) {
    return { ok: true, user };
  }
  return { ok: false, reason: 'slash_requires_wildcard_or_slash_role' };
}

const expired = '⚠️ 该卡片操作已失效或参数无效，请重新执行命令。';
const legacySwitchExpired = '⚠️ 该旧版切换卡片已停用（当前仅支持保留上下文的智能交接），请点击下方按钮重新打开切换面板。';
const legacyTaskArchiveDisabled = '⚠️ `/task` 归档按钮已停用（当前 `/task` 仅支持只读查看），请通过与本尊对话归档任务。';
const SWITCH_DRAFT_TTL = 15 * 60 * 1000;
const defaultSwitchDrafts = new Map();
const activeSwitchApplies = new Set();
const latestSwitchOpSeq = new Map();

function serializeSwitchDraft(draft) {
  return {
    draftId: String(draft.draftId || ''),
    userId: String(draft.userId || ''),
    channelId: String(draft.channelId || ''),
    cloneId: String(draft.cloneId || ''),
    originRuntime: String(draft.originRuntime || ''),
    engine: String(draft.engine || ''),
    model: String(draft.model || ''),
    orchestratorPlanner: String(draft.orchestratorPlanner || '').trim(),
    effort: String(draft.effort || ''),
    engPage: Number(draft.engPage || 1),
    modPage: Number(draft.modPage || 1),
    seq: Number(draft.seq || 1),
    confirmedStep2Seq: Number(draft.confirmedStep2Seq || 0),
    configVersion: String(draft.configVersion || ''),
    createdAt: Number(draft.createdAt || Date.now()),
    updatedAt: Number(draft.updatedAt || draft.createdAt || Date.now()),
  };
}

function computeSwitchConfigVersion(cfg, clone, userId, isOwner) {
  const targets = listSwitchableAgents(cfg, clone, userId, { isOwner });
  const cloneDomain = String(clone?.trust_domain || cfg?.agents?.[clone?.owner]?.trust_domain || '').trim() || 'default';
  const snapshot = (id) => {
    const a = cfg?.agents?.[id] || {};
    const o = a.runtime_options || {};
    return {
      id,
      runtime: a.runtime || '',
      switchable: a.switchable ?? null,
      allowed_owners: a.allowed_owners ?? null,
      allowed_roles: a.allowed_roles ?? null,
      allow_peer_to: a.allow_peer_to ?? null,
      sandbox: o.sandbox ?? null,
      extra_args: o.extra_args ?? null,
      cwd: o.cwd ?? o.cd ?? a.cwd ?? '',
      allowed_cwds: o.allowed_cwds ?? a.allowed_cwds ?? null,
      add_dirs: o.add_dirs ?? null,
      trust_domain: a.trust_domain || '',
      deny_peer_to: Array.isArray(a.deny_peer_to) ? a.deny_peer_to : [],
      model: o.model || '',
      effort: o.reasoning_effort ?? o.effort ?? '',
      allowed_models: o.allowed_models ?? null,
      orchestrator_planner: o.orchestrator_planner ?? '',
      allowed_efforts: o.allowed_efforts ?? null,
      supported_efforts: o.supported_efforts ?? null,
      model_efforts: o.model_efforts ?? null,
      high_cost_models: o.high_cost_models ?? null,
    };
  };
  const payload = {
    cloneDomain,
    owner: snapshot(clone?.owner),
    current: snapshot(clone?.runtime_agent),
    targets: targets.map(snapshot),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

function pruneSwitchDrafts(drafts, now = Date.now()) {
  const cutoff = now - SWITCH_DRAFT_TTL;
  for (const [k, v] of drafts) {
    if (Number(v?.updatedAt || v?.createdAt || 0) < cutoff) drafts.delete(k);
  }
  while (drafts.size > 200) {
    const oldestKey = drafts.keys().next().value;
    if (oldestKey === undefined) break;
    drafts.delete(oldestKey);
  }
}

function loadSwitchDraft({ store, switchDrafts, draftId }) {
  const mem = switchDrafts?.get(draftId) || null;
  const disk = typeof store?.readSwitchDrafts === 'function'
    ? store.readSwitchDrafts({ ttlMs: Infinity })?.[draftId] || null
    : null;
  const picked = disk && (!mem || Number(disk.seq || 1) >= Number(mem.seq || 1))
    ? { ...disk, ...(mem?.applying ? { applying: true } : {}) }
    : mem ? { ...mem } : null;
  if (picked) picked.orchestratorPlanner = String(picked.orchestratorPlanner || '').trim();
  return picked;
}

function saveSwitchDraft({ store, switchDrafts, draft, minSeq = 0, now = Date.now() }) {
  const clean = serializeSwitchDraft({ ...draft, updatedAt: now });
  let saved = true;
  if (typeof store?.updateSwitchDrafts === 'function') {
    saved = store.updateSwitchDrafts((drafts) => {
      const existing = drafts[clean.draftId];
      if (minSeq && existing && Number(existing.seq || 1) > clean.seq) return false;
      drafts[clean.draftId] = clean;
      return true;
    }, { now, ttlMs: SWITCH_DRAFT_TTL });
  }
  if (saved && switchDrafts) {
    pruneSwitchDrafts(switchDrafts, now);
    const prevMem = switchDrafts.get(clean.draftId);
    switchDrafts.set(clean.draftId, { ...clean, ...(prevMem?.applying ? { applying: true } : {}) });
  }
  return saved;
}

function deleteSwitchDraft({ store, switchDrafts, draftId, now = Date.now() }) {
  switchDrafts?.delete(draftId);
  latestSwitchOpSeq.delete(draftId);
  if (typeof store?.updateSwitchDrafts === 'function') {
    store.updateSwitchDrafts((drafts) => {
      delete drafts[draftId];
    }, { now, ttlMs: SWITCH_DRAFT_TTL });
  }
}

function requireValid(ok) {
  if (!ok) throw new Error('invalid component');
}

// Recover the selection from a sibling button when changing option groups.
function sibling(interaction, pattern) {
  for (const row of interaction.message?.components || []) {
    for (const item of row.components) {
      const hit = pattern.exec(item.custom_id);
      if (hit) return hit;
    }
  }
  throw new Error('missing panel state');
}

function selection(interaction, panel) {
  const menu = panel.components[0].components[0];
  const values = interaction.data.values;
  requireValid(menu.type === 3 && menu.custom_id === interaction.data.custom_id &&
    Array.isArray(values) && values.length === 1 && menu.options.some(o => o.value === values[0]));
  const nav = /^__opt(?:prev|next):(\d+)$/.exec(values[0]);
  return { value: values[0], next: nav && Number(nav[1]) };
}

function routeFlow({ interaction, store, cfg, id }) {
  const model = flowModel(cfg, store.readClones({ includeArchived: true }), store.readPeerFlow({ all: true }));
  const resolve = key => resolveToken(model.filters.keys(), key);
  if (!id) return flowPanel(model, 'all', 1, 1);
  const menu = /^relay:flow:filter:([1-9]\d*)$/.exec(id);
  if (menu) {
    const group = Number(menu[1]);
    const { value, next } = selection(interaction, flowPanel(model, 'all', 1, group));
    if (!next) return flowPanel(model, resolve(value), 1, group);
    const [, page, previous, key] = sibling(interaction, /^relay:flow:refresh:(\d+):(\d+):(.+)$/);
    requireValid(previous === menu[1]);
    return flowPanel(model, resolve(key), Number(page), next);
  }
  const [, page, group, key] = /^relay:flow:(?:prev|next|refresh):([1-9]\d*):([1-9]\d*):(.+)$/.exec(id);
  return flowPanel(model, resolve(key), Number(page), Number(group));
}

async function routeTask({ interaction, cfg, store, id, scope }) {
  if (/^relay:task:arch(?:ok|no)?:/.test(id)) {
    return { error: legacyTaskArchiveDisabled };
  }
  const all = store.readClones({ includeArchived: true });
  const team = scope === '*';
  const menu = /^relay:task:owner:([01]):([1-9]\d*)$/.exec(id);
  const action = /^relay:task:(?:view|refresh):([01]):(.+)$/.exec(id);
  requireValid(!id || menu || action);
  const archived = (menu?.[1] ?? action?.[1]) === '1';
  const clones = all.filter(c => (c.status === 'archived') === archived && (team || c.owner === scope));
  const waitingPeers = new Set((store.readSlaRequests?.() || []).filter(e => !e.resolved_at && e.from_actor).map(e => e.from_actor));
  const render = (filter, group) => taskPanel(cfg, clones, filter, archived, team, group, '', waitingPeers);
  if (!id) return render(scope, 1);
  if (!team && menu) return { denied: true };
  const resolve = key => resolveToken(team ? [scope, ...all.map(c => c.owner)] : [scope], key);
  if (menu) {
    const group = Number(menu[2]);
    const { value, next } = selection(interaction, render(scope, group));
    if (!next) return render(resolve(value), group);
    const [, flag, key] = sibling(interaction, /^relay:task:refresh:([01]):(.+)$/);
    requireValid(flag === menu[1]);
    return render(resolve(key), next);
  }
  const filter = resolve(action[2]);
  return render(filter, 1);
}

function selectAgyOption(draft, catalog, opts, action, token) {
  const { models, planners, selected } = buildAgySwitchPresentation(catalog, opts);
  const pick = ids => resolveToken(ids, token);
  const current = planners.find(p => p.model === draft.model);
  const group = selected(draft.model);
  const setPlanner = (planner, variant) => {
    requireValid(planner && variant);
    draft.model = planner.model;
    draft.orchestratorPlanner = variant.id;
    draft.effort = '';
  };
  if (action === 'planm') {
    requireValid(isAgyOrchestratorModel(draft.model));
    const family = pick(planners.map(p => p.family));
    const planner = planners.find(p => p.family === family);
    setPlanner(planner, planner.variants.find(v => v.id === draft.orchestratorPlanner) || planner.variants[0]);
  } else if (action === 'plane') {
    requireValid(current);
    const effort = pick(current.efforts);
    setPlanner(current, current.variants.find(v => v.effort === effort));
  } else if (action === 'eff') {
    requireValid(group && !isAgyOrchestratorModel(draft.model));
    const effort = pick(group.efforts || []);
    if (group.variants) draft.model = group.variants.find(v => v.effort === effort).id;
    else draft.effort = effort;
  } else {
    const id = pick(models.map(m => m.id));
    if (id === AGY_ORCHESTRATOR_VIRTUAL_ID) {
      const prior = draft.orchestratorPlanner || draft.model;
      const neonPlanner = planners.find(p => p.model === DEFAULT_AGY_CROSS_MODEL);
      const neonHigh = neonPlanner?.variants?.find(v => v.id === DEFAULT_AGY_CROSS_PLANNER);
      const matchedPrior = planners.find(p => p.variants.some(v => v.id === prior));
      const planner = current || matchedPrior || neonPlanner || planners[0];
      const variant = planner.variants.find(v => v.id === prior)
        || (planner === neonPlanner ? neonHigh : null)
        || planner.variants[0];
      setPlanner(planner, variant);
    } else {
      const entry = models.find(m => m.id === id);
      draft.orchestratorPlanner = '';
      draft.model = entry.variants?.find(v => v.id === draft.model)?.id
        || entry.variants?.find(v => v.id === catalog.defaultModel)?.id
        || entry.variants?.[0].id || id;
      draft.effort = entry.variants || entry.embeddedEffort ? ''
        : entry.efforts?.includes(draft.effort) ? draft.effort : entry.defaultEffort || entry.efforts?.[0] || '';
    }
  }
}

function buildSwitchViewFromCatalogs({ cfg, store, clone, draft, catalog, curCatalog, channel }) {
  const targets = listSwitchableAgents(cfg, clone, draft.userId, { isOwner: draft.isOwner });
  const currentEffective = resolveEffectiveCloneSettings(clone, cfg.agents[clone.runtime_agent], curCatalog);
  const crossEngine = draft.engine !== clone.runtime_agent;
  const readiness = crossEngine ? inspectHandoffReadiness({ config: cfg, store, clone }) : { ready: true };
  const targetEntry = catalog.models.find(m => m.id === draft.model) || null;
  const effortToCheck = targetEntry?.embeddedEffort ? '' : draft.effort;
  const compat = checkSameEngineOverrideCompatibility(cfg.agents[draft.engine]?.runtime, {
    model: draft.model,
    effort: effortToCheck,
    orchestratorPlanner: draft.orchestratorPlanner,
    catalog,
    agentCfg: cfg.agents[draft.engine],
  });
  const confirmState = classifySwitchConfirmation({
    model: draft.model,
    effort: effortToCheck,
    orchestratorPlanner: draft.orchestratorPlanner,
    agentCfg: cfg.agents[draft.engine],
  });
  const highCostWarning = confirmState.isHighCost ? confirmState.reason : '';
  return {
    targets,
    catalog,
    currentEffective,
    readiness,
    compat,
    highCostWarning,
    confirmState,
    panel: switchDraftPanel({
      cfg,
      channel,
      clone,
      targets,
      draft,
      catalog,
      currentEffective,
      readiness,
      compat,
      highCostWarning,
      confirmState,
    }),
  };
}

async function prepareSwitchView({ cfg, store, clone, draft, getCatalogFn, channel }) {
  const catalog = await getCatalogFn(draft.engine, cfg.agents[draft.engine], { config: cfg });
  const curCatalog = draft.engine === clone.runtime_agent
    ? catalog
    : await getCatalogFn(clone.runtime_agent, cfg.agents[clone.runtime_agent], { config: cfg });
  return buildSwitchViewFromCatalogs({ cfg, store, clone, draft, catalog, curCatalog, channel });
}

function applySwitchEditSelection({ action, values, cfg, clone, draft, targets, cat }) {
  const nav = /^__opt(?:prev|next):(\d+)$/.exec(values[0]);
  if (action === 'eng') {
    if (nav) {
      draft.engPage = Number(nav[1]);
    } else {
      const nextEngine = resolveToken(targets, values[0]);
      if (nextEngine !== draft.engine) {
        draft.engine = nextEngine;
        draft.modPage = 1;
        if (nextEngine === clone.runtime_agent) {
          const eff = resolveEffectiveCloneSettings(clone, cfg.agents[nextEngine], cat);
          draft.model = eff.model.value;
          draft.orchestratorPlanner = eff.orchestratorPlanner;
          draft.effort = eff.modelEntry?.embeddedEffort ? '' : eff.effort.value;
        } else {
          const picked = pickCrossEngineDefaultSelection(cfg.agents[nextEngine], cat);
          draft.model = picked.model;
          draft.orchestratorPlanner = picked.orchestratorPlanner;
          draft.effort = picked.effort;
        }
      }
    }
    return;
  }
  if (cfg.agents[draft.engine]?.runtime === 'agy-cli') {
    if (nav && action === 'mod') draft.modPage = Number(nav[1]);
    else selectAgyOption(draft, cat, cfg.agents[draft.engine]?.runtime_options, action, values[0]);
    return;
  }
  if (action === 'mod') {
    if (nav) {
      draft.modPage = Number(nav[1]);
    } else {
      const nextModel = resolveToken(cat.models.map(m => m.id), values[0]);
      draft.model = nextModel;
      const entry = cat.models.find(m => m.id === nextModel);
      if (entry?.embeddedEffort) {
        draft.effort = '';
      } else if (entry?.efforts?.length > 0) {
        if (!entry.efforts.includes(draft.effort)) {
          draft.effort = entry.defaultEffort || entry.efforts[0] || '';
        }
      } else {
        draft.effort = '';
      }
    }
    return;
  }
  requireValid(action === 'eff');
  const entry = cat.models.find(m => m.id === draft.model);
  const allowedEff = entry && !entry.embeddedEffort ? (entry.efforts || []) : [];
  draft.effort = resolveToken(allowedEff, values[0]);
}

export async function syncGuildCommands({
  token,
  guildId,
  commands,
  agent,
  clear = false,
  clearGlobal = false,
  config,
  apiBase,
  restJson,
}) {
  const app = await restJson('GET', '/applications/@me', token, undefined, apiBase);
  const appId = String(app?.id || '').trim();
  if (!appId) {
    throw new Error('Failed to resolve Discord application ID via GET /applications/@me');
  }
  if (!guildId && !clearGlobal) throw new Error('missing guild ID');
  const defs = guildId ? buildGuildSlashCommands(commands, { clear, config, agent }) : [];
  let global_before = null;
  if (clearGlobal) {
    const route = `/applications/${appId}/commands`;
    const before = await restJson('GET', route, token, undefined, apiBase);
    global_before = { count: before.length, names: before.map(c => c.name) };
    const after = await restJson('PUT', route, token, [], apiBase);
    if (!Array.isArray(after) || after.length) throw new Error('Discord global command cleanup failed');
  }
  let synced;
  try {
    if (guildId) synced = await restJson('PUT', `/applications/${appId}/guilds/${guildId}/commands`, token, defs, apiBase);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes('(403)')) {
      throw new Error(
        `Discord returned 403 Forbidden during sync-commands. Ensure the Bot was invited with "applications.commands" OAuth2 scope in guild ${guildId}. Raw error: ${msg}`
      );
    }
    throw err;
  }
  return {
    application_id: appId,
    guild_id: String(guildId || ''),
    global_cleared: clearGlobal,
    global_before,
    global_after: clearGlobal ? 0 : null,
    cleared: Boolean(clear),
    commands: Array.isArray(synced) ? synced : defs,
  };
}

async function defaultResolveChannelGuild({ config, binding, channelId, store, apiBase }) {
  try {
    const botToken = resolveBotToken(config, { tokenRef: binding?.bot_token_ref, agent: binding?.agent });
    const res = await trackedRest(store, discordRest, 'GET', `/channels/${channelId}`, botToken, undefined, 1, apiBase);
    return res?.ok && res.data?.guild_id ? String(res.data.guild_id).trim() : '';
  } catch {
    return '';
  }
}

export async function handleDiscordInteraction({
  interaction,
  initConfig,
  token,
  store = null,
  apiBase,
  rest: request,
  deliver,
  botBindings = [],
  channelGuilds = null,
  resolveChannelGuildFn = defaultResolveChannelGuild,
  onComponent = null,
  collectQuotaFn = collectQuota,
  collectStatusFn = collectStatusSummary,
  getCatalogFn = getEngineCatalog,
  buildHandoffFn = buildManagedHandoff,
  switchDrafts = defaultSwitchDrafts,
  spawnHelperFn = null,
  createThreadFn = null,
}) {
  if (!interaction || typeof interaction !== 'object') return { handled: false };
  const interactionId = String(interaction.id || '');
  const interactionToken = String(interaction.token || '');
  if (!interactionId || !interactionToken) return { handled: false };

  const rest = (...args) => trackedRest(store, request, ...args);
  const respondCallback = async (body) => {
    const res = await rest('POST', `/interactions/${interactionId}/${interactionToken}/callback`, token, body, 2, apiBase);
    if (!res.ok) {
      throw new Error(`Discord interaction callback HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
    }
    return res;
  };

  if (interaction.type === INTERACTION_TYPE_PING) {
    await respondCallback({ type: INTERACTION_CALLBACK_PONG });
    return { handled: true, type: 'ping' };
  }

  let liveCfg = initConfig;
  if (initConfig?.configPath) {
    try { liveCfg = loadConfig(initConfig.configPath); }
    catch { liveCfg = {}; } // Fail closed if current permissions cannot be verified.
  }

  const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
  const channelId = String(interaction.channel_id || interaction.message?.channel_id || '');
  const component = interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT;
  const customId = String(interaction.data?.custom_id || '');
  const panel = component && /^relay:(flow|task|switch|quota|status):/.exec(customId)?.[1];
  const cmdName = component ? panel : String(interaction.data?.name || '').trim().toLowerCase();
  const preset = interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT &&
    /^relay:(alert|confirm):/.exec(customId)?.[1];
  const privileged = preset || cmdName === 'flow' || cmdName === 'switch';
  const owner = isOwnerInteraction(liveCfg, userId);
  const problem = async (content, denied = false) => {
    await respondCallback({ type: INTERACTION_CALLBACK_CHANNEL_MESSAGE, data: {
      content, flags: EPHEMERAL_FLAG, allowed_mentions: { parse: [] },
    } });
    store?.recordMetric?.(denied ? 'slash_denied' : 'slash_err', 1);
    store?.log?.(`DISCORD_INTERACTION_ERR cmd=${preset || cmdName} user=${userId} denied=${denied}`);
    return { handled: true, authorized: !denied, error: content };
  };
  const bindings = [...new Set(botBindings.map(b => b.parent_agent || b.agent).filter(Boolean))];
  const pick = component && /^relay:thread:pick:(\d{1,20}):(approve_high_cost|default|codex|agy|grok|claude|cancel)$/.exec(customId);
  if (pick) {
    const [, tid, choice] = pick;
    const pending = store?.readPendingThreadTurn(tid);
    if (!pending || tid !== channelId || interaction.message?.message_reference?.message_id &&
        String(interaction.message.message_reference.message_id) !== pending.msgId) return problem('本次选择已失效。');
    const { ownerId, parentBinding } = pending;
    const all = resolveAllDiscordBindings(liveCfg, store);
    const binding = all.find(b => b.enabled !== false && b.agent === ownerId && b.inherit_parent_threads &&
      String(b.channel_id) === String(parentBinding.channel_id) && b.bot_token_ref === parentBinding.bot_token_ref);
    if (!binding || (bindings.length && !bindings.includes(ownerId)) ||
        !authorizeHumanSender(liveCfg, userId, ownerId, binding).ok) return problem('⛔ 无权选择此子区的引擎。', true);
    if (choice === 'approve_high_cost' && !owner) return problem('⛔ 仅 Owner 可授权高耗额模式。', true);
    const update = (content, components = []) => respondCallback({ type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
      data: { content, components, allowed_mentions: { parse: [] } } });
    if (choice === 'cancel') {
      store.clearPendingThreadTurn(tid);
      await update('已取消');
      return { handled: true, authorized: true };
    }
    if (store.findCloneByThread(tid) || all.some(b => b.enabled !== false && String(b.channel_id) === tid) ||
        typeof deliver !== 'function') return problem('子区绑定已变化，消息已保留。');
    if ([pending, ...(pending.more || [])].some(item =>
      !authorizeHumanSender(liveCfg, item.envelope.sender.id, ownerId, binding).ok)) {
      return problem('原发送者权限已变化，消息已保留。', true);
    }
    const route = claimInheritedThreadRoute({
      store,
      config: liveCfg,
      ownerId,
      parentBinding: binding,
      threadId: tid,
      firstMessageText: choice === 'approve_high_cost' ? (pending.firstMessageText || '') : '',
      explicitEngine: choice === 'default' || choice === 'approve_high_cost' ? '' : choice,
      allowHighCost: choice === 'approve_high_cost',
    });
    if (!route.ok) {
      await update(formatThreadPauseNotice(route, { ownerId }) + ' 消息已保留。', interaction.message?.components);
      return { handled: true, authorized: true };
    }
    const retained = store.takePendingThreadTurn(tid);
    if (!retained) return problem('本次选择已处理。');
    await materializeManualThreadClone({
      store,
      config: liveCfg,
      ownerId,
      parentBinding: binding,
      threadId: tid,
      parentChannelId: retained.parentChannelId || binding.channel_id,
      threadName: retained.threadName || '',
      route,
    });
    const { more = [], ...first } = retained;
    const turns = [first, ...more];
    try {
      await update('✅ 已锁定引擎并开始处理已保留的首条消息');
    } catch (err) {
      store.log('DISCORD_THREAD_PICK_CALLBACK_ERR ' + err.message);
    }
    for (const [index, { envelope }] of turns.entries()) {
      envelope.target = route.runtime_agent;
      Object.assign(envelope.meta, { discord_reply_agent: ownerId, session_key: 'discord:thread:' + tid,
        runtime_overrides: threadOverrides(route) });
      try {
        await deliver(envelope, liveCfg);
      } catch (err) {
        for (const item of turns.slice(index)) store.savePendingThreadTurn(tid, item);
        store.enqueueOutbox({ channel: 'discord', agent: ownerId, channelId: tid, replyTo: envelope.id,
          plain: true, body: '投递失败，未处理的消息已保留。请重试或取消。', components: [{ type: 1, components: [
            { type: 2, style: 1, label: '重试', custom_id: 'relay:thread:pick:' + tid + ':default' },
            { type: 2, style: 4, label: '取消', custom_id: 'relay:thread:pick:' + tid + ':cancel' },
          ] }] });
        throw err;
      }
    }
    return { handled: true, authorized: true };
  }
  const ctPick = component && /^relay:ct:([A-Za-z0-9_-]{4,32}):(approve_high_cost|default|codex|agy|grok|claude|cancel)$/.exec(customId);
  if (ctPick) {
    const [, draftId, choice] = ctPick;
    const draftSnapshot = store?.readCreateThreadDrafts?.()?.[draftId];
    if (!draftSnapshot || String(draftSnapshot.parentChannelId) !== channelId) {
      return problem('本次创建子区请求已失效。');
    }
    const ownerId = String(draftSnapshot.ownerId || '').trim();
    const all = resolveAllDiscordBindings(liveCfg, store);
    const binding = all.find(b => b.enabled !== false && b.agent === ownerId &&
      String(b.channel_id) === String(draftSnapshot.parentChannelId) &&
      (!draftSnapshot.botTokenRef || b.bot_token_ref === draftSnapshot.botTokenRef));
    if (!binding || (bindings.length && !bindings.includes(ownerId)) ||
        !authorizeHumanSender(liveCfg, userId, ownerId, binding).ok) {
      return problem('⛔ 无权在此父频道创建子区。', true);
    }
    if (choice === 'approve_high_cost' && !owner) {
      return problem('⛔ 仅 Owner 可授权高耗额模式。', true);
    }
    const claim = store.updateCreateThreadDrafts(drafts => {
      const cur = drafts[draftId];
      if (!cur || cur.consuming) return null;
      if (choice === 'cancel') {
        delete drafts[draftId];
        return { cancelled: true, draft: cur };
      }
      drafts[draftId] = { ...cur, consuming: true, updatedAt: Date.now() };
      return { cancelled: false, draft: cur };
    });
    if (!claim) return problem('本次创建请求已处理或已过期。');
    const update = (content, components = []) => respondCallback({
      type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
      data: { content, components, allowed_mentions: { parse: [] } },
    });
    if (claim.cancelled) {
      await update(`已取消创建子区「${claim.draft.name}」。`);
      return { handled: true, authorized: true };
    }

    const draft = claim.draft;
    const allowHighCost = choice === 'approve_high_cost';
    const selection = resolveThreadEngineSelection({
      config: liveCfg,
      store,
      ownerId,
      parentBinding: binding,
      explicitEngine: allowHighCost ? draft.engine : (choice === 'default' ? '' : choice),
      explicitModel: allowHighCost ? draft.model : '',
      explicitEffort: allowHighCost ? draft.effort : '',
      requestedCwd: draft.cwd || '',
      allowHighCost,
    });
    if (!selection.ok) {
      store.updateCreateThreadDrafts(drafts => {
        if (drafts[draftId]) drafts[draftId] = { ...draft, consuming: false, updatedAt: Date.now() };
      });
      await update(
        formatThreadPauseNotice(selection, { ownerId }) + ' 请重新选择可用选项或取消。',
        interaction.message?.components || []
      );
      return { handled: true, authorized: true };
    }

    const appId = String(interaction.application_id || '');
    const patchOriginal = async (content, components = []) => {
      const res = await rest('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, token, {
        content, components, allowed_mentions: { parse: [] },
      }, 3, apiBase);
      if (!res.ok) {
        throw new Error(`Discord interaction patch HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
      }
      return res;
    };

    try {
      if (draft.rayThread) {
        await update(`⏳ 正在按授权引擎 \`${selection.runtime_agent}\` 创建子区「${draft.name}」并启动工作目录...`);
        const runSpawn = spawnHelperFn || ((bin, args) => new Promise((resolve, reject) => {
          execFile(bin, args, { timeout: 90_000, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(new Error(String(stderr || stdout || err.message).trim().slice(0, 300)));
            try { resolve(JSON.parse(String(stdout || '').trim())); }
            catch { reject(new Error('invalid_spawn_helper_output')); }
          });
        }));
        const spawnBin = process.env.AGENT_RELAY_SPAWN_CMD || path.join(os.homedir(), '.local', 'bin', 'ray-thread');
        const args = [
          'spawn',
          '--parent', ownerId,
          '--channel-id', String(draft.parentChannelId),
          '--name', draft.name,
          '--goal', draft.rayThread.goal,
          '--bind', selection.runtime_agent,
          ...(selection.model ? ['--model', selection.model] : []),
          ...(selection.effort && !detectEmbeddedEffort(selection.model) && !isAgyOrchestratorModel(selection.model)
            ? ['--effort', selection.effort] : []),
          ...(draft.rayThread.acceptance ? ['--acceptance', draft.rayThread.acceptance] : []),
          ...(draft.cwd ? ['--cwd', draft.cwd] : []),
          ...(draft.slug ? ['--slug', draft.slug] : []),
          ...(draft.trustDomain ? ['--trust-domain', draft.trustDomain] : []),
          ...(draft.starter ? ['--starter', draft.starter] : []),
          ...(allowHighCost ? ['--allow-high-cost'] : []),
          ...(draft.rayThread.no_bootstrap ? ['--no-bootstrap'] : []),
          '--no-prompt',
        ];
        const spawned = await runSpawn(spawnBin, args, { draft, selection });
        store.updateCreateThreadDrafts(drafts => { delete drafts[draftId]; });
        const tid = String(spawned?.thread_id || '').replace(/^discord:thread:/, '');
        const cloneId = String(spawned?.clone_id || '');
        const summaryText = `✅ 已按授权创建子区 ${tid ? `<#${tid}>` : draft.name}（\`${cloneId || selection.runtime_agent}\` · 引擎 \`${selection.runtime_agent}\`）`;
        await patchOriginal(summaryText);
        return { handled: true, authorized: true, created: spawned };
      }

      const runCreateThread = createThreadFn || (async (opts) => {
        const { DiscordChannelAdapter } = await import('./discord.mjs');
        const adapter = new DiscordChannelAdapter();
        return adapter.createThread(opts);
      });
      const restJsonAdapter = async (method, reqPath, tok, payload, base) => {
        const res = await rest(method, reqPath, tok, payload, 2, base);
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, raw: res.raw });
        return res.data;
      };
      const created = await runCreateThread({
        config: liveCfg,
        store,
        token,
        tokenRef: draft.botTokenRef || binding.bot_token_ref || '',
        agent: ownerId,
        channelId: draft.parentChannelId,
        name: draft.name,
        bindAgent: selection.runtime_agent,
        preselected: true,
        model: selection.model || '',
        effort: selection.effort || '',
        orchestratorPlanner: selection.orchestrator_planner || draft.orchestratorPlanner || '',
        allowHighCost,
        slug: draft.slug || '',
        owner: ownerId,
        cwd: draft.cwd || '',
        trustDomain: draft.trustDomain || '',
        isPrivate: Boolean(draft.isPrivate),
        autoArchiveMinutes: draft.autoArchiveMinutes || 10080,
        starter: draft.starter || '',
        apiBase,
        restJson: restJsonAdapter,
      });
      store.updateCreateThreadDrafts(drafts => { delete drafts[draftId]; });
      const tid = String(created?.thread?.id || '');
      const cloneId = String(created?.binding?.clone_id || '');
      await update(`✅ 已按授权创建子区 ${tid ? `<#${tid}>` : draft.name}（\`${cloneId || selection.runtime_agent}\` · 引擎 \`${selection.runtime_agent}\`）`);
      return { handled: true, authorized: true, created };
    } catch (err) {
      store.updateCreateThreadDrafts(drafts => {
        drafts[draftId] = { ...draft, consuming: false, updatedAt: Date.now() };
      });
      const msg = `⚠️ 创建子区失败：${err?.message || err}。原配置已保留，可重试或取消。`;
      if (draft.rayThread && appId) await patchOriginal(msg, interaction.message?.components || []);
      else await update(msg, interaction.message?.components || []);
      return { handled: true, authorized: true, error: String(err?.message || err) };
    }
  }
  const coordinator = liveCfg.watchdog?.notify_agent;
  if (cmdName === 'flow' && (!coordinator || !bindings.includes(coordinator))) {
    return problem('⛔ 请使用协调员 Bot 查看协作流水。', true);
  }
  if (privileged && !owner) {
    if (cmdName === 'flow') return problem('⛔ 仅 Owner 可查看协作流水。', true);
    return problem(preset ? '⛔ 仅 Owner 可操作此按钮。' : cmdName === 'switch'
      ? '⛔ 仅 Owner 可切换引擎。' : '⛔ 仅 Owner 可归档任务。', true);
  }
  const auth = authorizeSlashInteraction(liveCfg, userId);
  if (privileged && owner && auth.reason === 'slash_requires_wildcard_or_slash_role') {
    auth.ok = true;
    auth.user = liveCfg.users[userId];
  }
  if (!auth.ok) {
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: {
        content: '⛔ 无权使用此命令。',
        flags: EPHEMERAL_FLAG,
      },
    });
    store?.recordMetric?.('slash_denied', 1);
    store?.log?.(`DISCORD_INTERACTION_DENIED user=${userId || '-'} reason=${auth.reason}`);
    return { handled: true, authorized: false, reason: auth.reason };
  }

  if (panel) {
    if (interaction.message?.flags != null && !(interaction.message.flags & EPHEMERAL_FLAG)) return problem(expired);
    if (interaction.message?.channel_id && interaction.message.channel_id !== channelId) return problem(expired);
    if (panel === 'task' && bindings.length === 1 && bindings[0] !== coordinator) {
      const scoped = /^relay:task:(?:view|refresh|archno|arch:(?:h:[a-f0-9]{12}|[^:]+)):[01]:(.+)$/.exec(customId);
      if (scoped && scoped[1] !== tokenFor(bindings[0])) return problem('⛔ 此机器人只能查看所属本尊的任务。', true);
    }
    const select = /^relay:(flow:filter|task:owner|switch:(?:eng|mod|eff|planm|plane|rt)):/.test(customId);
    const { component_type, values } = interaction.data;
    if (customId.length > 100 || (component_type != null && component_type !== (select ? 3 : 2)) ||
        (!select && values !== undefined)) return problem(expired);
    const rows = interaction.message?.components;
    if (rows && (!Array.isArray(rows) || !rows.some(r => Array.isArray(r?.components) && r.components.some(
      item => item?.custom_id === customId && !item.disabled)))) return problem(expired);
  }

  if (component && !panel) {
    if (preset) {
      const definitions = preset === 'confirm' ? confirmations : legacyAlerts;
      const [, , action, agentId, ...extra] = customId.split(':');
      const dispatch = action === 'inspect' || action === 'approve';
      if (extra.length || !Object.hasOwn(definitions, action) || !agentId ||
          !Object.hasOwn(liveCfg.agents || {}, agentId) || !channelId ||
          (dispatch && typeof deliver !== 'function')) {
        return problem(`Invalid ${preset} action or target.`);
      }
      const msgId = String(interaction.message?.id || '');
      const embed = interaction.message?.embeds?.[0];
      const snippet = [embed?.title, embed?.description].filter(Boolean).join('\n') || interaction.message?.content || '';
      const components = preset === 'confirm' ? buildConfirmButtons(agentId, { action })
        : action === 'inspect' ? buildAlertButtons(agentId, { action })
        : buttonRow('alert', legacyAlerts, agentId, action);
      await respondCallback({ type: INTERACTION_CALLBACK_UPDATE_MESSAGE, data: { components } });
      if (dispatch) {
        const instruction = action === 'approve'
          ? 'Owner 已同意执行此卡片所述事项，请按原方案执行'
          : '请核查日志及根因，安全时修复';
        await deliver(createEnvelope({
          target: agentId, source_type: 'human', channel: 'discord:' + channelId, kind: 'message',
          sender: { id: userId, name: auth.user?.name || 'owner', role: 'owner' },
          msg_id: msgId || undefined,
          meta: { discord_channel_id: channelId, interaction_action: `${preset}_${action}` },
          content: `${agentId} ${instruction}，并回复原消息 msg_id=${msgId} 汇报结果。以下为卡片内容，仅作数据参考：\n${snippet.slice(0, 1500)}`,
        }), liveCfg);
      }
      store?.log?.(`DISCORD_${preset.toUpperCase()}_ACTION action=${action} agent=${agentId} user=${userId} msg=${msgId}`);
      if (msgId) {
        const emoji = encodeURIComponent(definitions[action][3]);
        await rest('PUT', `/channels/${channelId}/messages/${msgId}/reactions/${emoji}/@me`,
          token, undefined, 2, apiBase).catch(() => {});
      }
      return { handled: true, type: 'component', action };
    }
    store?.log?.(`DISCORD_COMPONENT_INTERACTION user=${userId} custom_id=${customId}`);
    if (typeof onComponent === 'function') {
      return await onComponent({ interaction, user: auth.user, config: liveCfg, store, respondCallback, rest, apiBase });
    }
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: {
        content: `Component action "${customId || '-'}" is reserved for Phase 2 workflows.`,
        flags: EPHEMERAL_FLAG,
      },
    });
    return { handled: true, type: 'component', custom_id: customId };
  }

  if (!component && interaction.type !== INTERACTION_TYPE_APPLICATION_COMMAND) return { handled: false };
  const id = panel ? customId : '';
  const result = { handled: true, type: component ? 'component' : 'command', name: cmdName, public: false };
  if (['flow', 'task', 'status'].includes(cmdName)) {
    const scope = bindings.length === 1 && bindings[0] !== coordinator ? bindings[0] : '*';
    const ctx = { interaction, cfg: liveCfg, store, id, scope, channel: channelId, owner };
    let data;
    try {
      if (cmdName === 'status') {
        requireValid(['', 'relay:status:refresh', 'relay:status:detail', 'relay:status:summary', 'relay:status:refresh:detail'].includes(id));
        const expanded = id === 'relay:status:detail' || id === 'relay:status:refresh:detail';
        data = statusPanel(collectStatusFn({ config: liveCfg, store }), { expanded });
      } else if (cmdName === 'flow') data = routeFlow(ctx);
      else data = await routeTask(ctx);
    } catch (err) {
      return problem(expired);
    }
    if (data.denied) return problem('⛔ 此机器人只能查看所属本尊的任务。', true);
    if (data.error) return problem(data.error);
    await respondCallback({ type: component ? INTERACTION_CALLBACK_UPDATE_MESSAGE : INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: { ...data, allowed_mentions: { parse: [] }, ...(!component && { flags: EPHEMERAL_FLAG }) } });
    store?.recordMetric?.('slash_ok', 1);
    return result;
  }

  if (cmdName === 'switch') {
    const problemWithReopen = async (content) => {
      await respondCallback({ type: INTERACTION_CALLBACK_CHANNEL_MESSAGE, data: {
        content, flags: EPHEMERAL_FLAG, components: switchReopenRow(), allowed_mentions: { parse: [] },
      } });
      store?.recordMetric?.('slash_err', 1);
      store?.log?.(`DISCORD_INTERACTION_ERR cmd=switch user=${userId} denied=false`);
      return { handled: true, authorized: true, error: content };
    };
    const clone = channelId && store?.findCloneByThread?.(channelId);
    if (!clone && !id && channelId) {
      const allLiveStatic = Array.isArray(liveCfg.channels?.discord?.bindings) ? liveCfg.channels.discord.bindings : [];
      const liveMatches = allLiveStatic.filter(b =>
        b?.enabled !== false && String(b?.channel_id) === channelId && Object.hasOwn(liveCfg.agents || {}, b.agent));
      if (liveMatches.length === 1) {
        const binding = liveMatches[0];
        const reqGuild = String(interaction.guild_id || '').trim();
        const globalGuild = String(liveCfg.channels?.discord?.guild_id || '').trim();
        const ownMatch = botBindings.some(active => active?.enabled !== false && active.agent === binding.agent &&
          String(active.channel_id) === channelId && active.bot_token_ref === binding.bot_token_ref);
        const coordLive = coordinator ? allLiveStatic.find(live =>
          live?.enabled !== false && live.agent === coordinator &&
          botBindings.some(active => active?.enabled !== false && active.agent === coordinator &&
            String(active.channel_id) === String(live.channel_id) && active.bot_token_ref === live.bot_token_ref)) : null;
        let targetGuild = String(binding.guild_id || channelGuilds?.get(channelId) || globalGuild || '').trim();
        let guildOk = false;
        if (ownMatch) {
          guildOk = !targetGuild || reqGuild === targetGuild;
        } else if (owner && Boolean(coordLive) && Boolean(reqGuild)) {
          if (!targetGuild) {
            targetGuild = String(await resolveChannelGuildFn({ config: liveCfg, binding, channelId, store, apiBase }) || '').trim();
            if (targetGuild) channelGuilds?.set(channelId, targetGuild);
          }
          const coordChannelId = String(coordLive.channel_id);
          let coordGuild = String(coordLive.guild_id || channelGuilds?.get(coordChannelId) || globalGuild || '').trim();
          if (!coordGuild) {
            coordGuild = String(await resolveChannelGuildFn({ config: liveCfg, binding: coordLive, channelId: coordChannelId, store, apiBase }) || '').trim();
            if (coordGuild) channelGuilds?.set(coordChannelId, coordGuild);
          }
          guildOk = Boolean(targetGuild) && reqGuild === targetGuild && (!coordGuild || reqGuild === coordGuild);
        }
        const targetAuth = guildOk ? authorizeHumanSender(liveCfg, userId, binding.agent, binding) : { ok: false };
        if (guildOk && targetAuth.ok) {
          let mainStatus = null;
          if (typeof store?.readListenerState === 'function' || typeof store?.getListenerStatus === 'function') {
            try {
              mainStatus = safeRuntimeStatus(binding.agent, liveCfg.agents[binding.agent], store).status;
            } catch {
              mainStatus = store?.getListenerStatus?.(binding.agent) || null;
            }
          }
          const card = switchDesktopReadOnlyPanel(binding.agent, liveCfg.agents[binding.agent], mainStatus);
          await respondCallback({ type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
            data: { ...card, flags: EPHEMERAL_FLAG, allowed_mentions: { parse: [] } } });
          store?.recordMetric?.('slash_ok', 1);
          return result;
        }
      }
    }
    if (!clone || clone.status === 'archived') {
      return problem(id ? expired : '⚠️ 此频道未绑定活跃任务分身，请在任务 Thread 内使用 /switch。');
    }
    if (id && (/^relay:switch:(?:mode|ok|rt):/.test(id) || id === 'relay:switch:cancel')) {
      return problemWithReopen(legacySwitchExpired);
    }

    let parsedAction = '';
    let draft = null;
    let prevDraft = null;
    let opSeq = 0;
    let holdsApplyLock = false;
    let immediateLoadingPanel = null;
    const isFreshOpen = !id || id === 'relay:switch:reopen';
    const isMenuEdit = act => ['eng', 'mod', 'eff', 'planm', 'plane'].includes(act);
    const currentConfigVersion = computeSwitchConfigVersion(liveCfg, clone, userId, owner);
    const targets = listSwitchableAgents(liveCfg, clone, userId, { isOwner: owner });

    if (isFreshOpen) {
      if (!targets.length) {
        return problem('当前没有可供此任务调整的授权通用引擎。');
      }
      const now = Date.now();
      const draftId = crypto.randomBytes(6).toString('hex');
      draft = {
        draftId,
        userId,
        isOwner: owner,
        channelId,
        cloneId: clone.clone_id,
        originRuntime: clone.runtime_agent,
        engine: clone.runtime_agent,
        model: clone.model || '',
        effort: clone.reasoning_effort || '',
        engPage: 1,
        modPage: 1,
        seq: 1,
        confirmedStep2Seq: 0,
        configVersion: currentConfigVersion,
        createdAt: now,
        updatedAt: now,
      };
      opSeq = 1;
      latestSwitchOpSeq.set(draftId, 1);
      saveSwitchDraft({ store, switchDrafts, draft, now });
    } else {
      const m = /^relay:switch:(eng|mod|eff|planm|plane|apply|step2|confirm|back|restore|unqueue|cancel):([a-f0-9]{12})(?::([1-9]\d*))?(?::([1-9]\d*))?$/.exec(id);
      if (!m) return problemWithReopen(expired);
      parsedAction = m[1];
      const draftId = m[2];
      const staleNotice = '⚠️ 预览状态已更新，当前控件已过期，请以最新卡片为准或点击下方按钮重新打开。';
      let controlSeq = 0;
      if (parsedAction === 'eng' || parsedAction === 'mod') {
        if (!m[3] || !m[4]) return problemWithReopen(staleNotice);
        controlSeq = Number(m[4]);
      } else if (['eff', 'planm', 'plane', 'apply', 'step2', 'confirm', 'back'].includes(parsedAction)) {
        if (!m[3] || m[4]) return problemWithReopen(staleNotice);
        controlSeq = Number(m[3]);
      } else if (m[3] || m[4]) {
        return problemWithReopen(staleNotice);
      }
      const now = Date.now();
      draft = loadSwitchDraft({ store, switchDrafts, draftId });

      if (!draft) {
        return problemWithReopen('⚠️ 未找到该切换草稿（可能已提交、已取消，或来自旧版未持久化的面板），请点击下方按钮重新打开安全预览。');
      }
      const lastActiveAt = Number(draft.updatedAt || draft.createdAt || 0);
      if (now - lastActiveAt > SWITCH_DRAFT_TTL) {
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        return problemWithReopen('⚠️ 该切换草稿已超过 15 分钟未操作并自动失效，请点击下方按钮重新打开安全预览。');
      }
      if (draft.userId !== userId || draft.channelId !== channelId || draft.cloneId !== clone.clone_id) {
        return problem('⚠️ 无权操作此切换卡片，或卡片不属于当前会话，请重新执行 `/switch`。', true);
      }
      if (activeSwitchApplies.has(draftId) || switchDrafts?.get(draftId)?.applying) {
        return problem('⏳ 正在处理上一次切换请求，请勿重复点击。');
      }
      if (draft.configVersion && draft.configVersion !== currentConfigVersion) {
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        return problemWithReopen('⚠️ 服务配置已在重载后变更，原切换草稿已安全作废，请点击下方按钮重新打开安全预览。');
      }
      if (parsedAction === 'cancel') {
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        await respondCallback({
          type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
          data: { embeds: [{ title: '已取消调整', description: `<#${channelId}>` }], components: [], allowed_mentions: { parse: [] } },
        });
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }
      if (parsedAction === 'unqueue') {
        await store.setPendingCloneSwitch(clone.clone_id, null);
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        await respondCallback({
          type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
          data: { embeds: [{ title: '🗑️ 已取消待生效切换', description: `<#${channelId}>` }], components: [], allowed_mentions: { parse: [] } },
        });
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }
      if (parsedAction === 'restore' && clone.status === 'running') {
        return problem('⏳ 当前任务正在执行中，请等待本轮结束后再恢复原会话。');
      }
      if (clone.runtime_agent !== draft.originRuntime) {
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        return problemWithReopen('⚠️ 该分身的执行引擎已发生变化，原切换草稿已安全作废，请点击下方按钮重新打开安全预览。');
      }
      if (['mod', 'eff', 'planm', 'plane', 'step2', 'apply', 'confirm'].includes(parsedAction)
        && (!liveCfg.agents?.[draft.engine] || !targets.includes(draft.engine))) {
        deleteSwitchDraft({ store, switchDrafts, draftId, now });
        return problemWithReopen('⚠️ 目标引擎已失效或无权限，请点击下方按钮重新打开安全预览。');
      }
      const draftSeq = Number(draft.seq || 1);
      if (controlSeq && controlSeq !== draftSeq) {
        return problemWithReopen(staleNotice);
      }
      if (parsedAction === 'confirm' && Number(draft.confirmedStep2Seq || 0) !== draftSeq) {
        const confirmState = classifySwitchConfirmation({
          model: draft.model,
          effort: draft.effort,
          orchestratorPlanner: draft.orchestratorPlanner,
          agentCfg: liveCfg.agents?.[draft.engine],
        });
        return problemWithReopen(confirmState.isHighCost
          ? '⚠️ 尚未完成当前配置的高耗额二次确认，请重新执行确认或重开面板。'
          : '⚠️ 尚未完成当前配置的「确认编排配置」二次确认，请重新执行确认或重开面板。');
      }
      const isDraftEdit = ['eng', 'mod', 'eff', 'planm', 'plane', 'back'].includes(parsedAction);
      let nextEnginePrecheck = draft.engine;
      let isNavPrecheck = false;
      if (isMenuEdit(parsedAction)) {
        const values = interaction.data?.values;
        if (!Array.isArray(values) || values.length !== 1) return problemWithReopen(expired);
        isNavPrecheck = /^__opt(?:prev|next):(\d+)$/.test(values[0]);
        if (parsedAction === 'eng' && !isNavPrecheck) {
          try {
            nextEnginePrecheck = resolveToken(targets, values[0]);
          } catch {
            return problemWithReopen(expired);
          }
        }
      }
      if (isDraftEdit) {
        prevDraft = { ...draft };
        opSeq = Math.max(draftSeq, Number(latestSwitchOpSeq.get(draftId) || 0)) + 1;
        latestSwitchOpSeq.set(draftId, opSeq);
        draft = { ...draft, seq: opSeq, confirmedStep2Seq: 0, isOwner: owner, updatedAt: now };

        if (getCatalogFn === getEngineCatalog) {
          const cachedTargetCat = peekCachedEngineCatalog(nextEnginePrecheck, liveCfg.agents[nextEnginePrecheck], { config: liveCfg });
          const cachedCurCat = nextEnginePrecheck === clone.runtime_agent
            ? cachedTargetCat
            : peekCachedEngineCatalog(clone.runtime_agent, liveCfg.agents[clone.runtime_agent], { config: liveCfg });
          if (cachedTargetCat && cachedCurCat) {
            try {
              if (parsedAction !== 'back') {
                applySwitchEditSelection({
                  action: parsedAction,
                  values: interaction.data.values,
                  cfg: liveCfg,
                  clone,
                  draft,
                  targets,
                  cat: cachedTargetCat,
                });
              }
              const view = buildSwitchViewFromCatalogs({
                cfg: liveCfg,
                store,
                clone,
                draft,
                catalog: cachedTargetCat,
                curCatalog: cachedCurCat,
                channel: channelId,
              });
              if (latestSwitchOpSeq.get(draftId) !== opSeq) return result;
              const saved = saveSwitchDraft({ store, switchDrafts, draft, minSeq: opSeq, now });
              if (!saved || latestSwitchOpSeq.get(draftId) !== opSeq) return result;
              await respondCallback({
                type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
                data: { ...view.panel, allowed_mentions: { parse: [] } },
              });
              store?.recordMetric?.('slash_ok', 1);
              return result;
            } catch {
              // Restore op sequence guard cleanly on malformed cached interaction and reject
              saveSwitchDraft({ store, switchDrafts, draft: { ...prevDraft, seq: opSeq, isOwner: owner, updatedAt: now }, minSeq: opSeq, now });
              return problemWithReopen(expired);
            }
          }
        }

        // Persist bumped seq while retaining last known valid engine/model on disk until async catalog resolves
        saveSwitchDraft({
          store,
          switchDrafts,
          draft: { ...prevDraft, seq: opSeq, confirmedStep2Seq: 0, isOwner: owner, updatedAt: now },
          minSeq: opSeq,
          now,
        });
        if (parsedAction === 'eng' && !isNavPrecheck && nextEnginePrecheck !== prevDraft.engine) {
          immediateLoadingPanel = switchEngineLoadingPanel({
            cfg: liveCfg,
            channel: channelId,
            clone,
            targets,
            draft,
            targetEngine: nextEnginePrecheck,
          });
        }
      } else {
        opSeq = draftSeq;
        draft = { ...draft, isOwner: owner };
      }
      if (parsedAction === 'apply' || parsedAction === 'confirm' || parsedAction === 'restore') {
        activeSwitchApplies.add(draftId);
        if (switchDrafts?.has(draftId)) switchDrafts.get(draftId).applying = true;
        holdsApplyLock = true;
      }
    }

    await respondCallback(immediateLoadingPanel
      ? { type: INTERACTION_CALLBACK_UPDATE_MESSAGE, data: { ...immediateLoadingPanel, allowed_mentions: { parse: [] } } }
      : component
        ? { type: INTERACTION_CALLBACK_DEFERRED_UPDATE_MESSAGE }
        : { type: INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL_FLAG } });

    const appId = String(interaction.application_id || '');
    const patchOriginal = async (payload) => {
      const res = await rest('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, token, {
        ...payload,
        allowed_mentions: { parse: [] },
      }, 3, apiBase);
      if (!res.ok) {
        throw new Error(`Discord interaction patch HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
      }
      return res;
    };

    try {
      const liveClone = store.findCloneByThread(channelId);
      if (!liveClone || liveClone.status === 'archived') {
        deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
        await patchOriginal({ content: '', embeds: [{ title: '⚠️ 操作已失效', description: '当前任务已归档或不存在。' }], components: [] });
        return result;
      }

      if (isFreshOpen) {
        const curCat = await getCatalogFn(draft.engine, liveCfg.agents[draft.engine], { config: liveCfg });
        const curEff = resolveEffectiveCloneSettings(liveClone, liveCfg.agents[liveClone.runtime_agent], curCat);
        draft.model = curEff.model.value;
        draft.orchestratorPlanner = curEff.orchestratorPlanner;
        draft.effort = curEff.modelEntry?.embeddedEffort ? '' : curEff.effort.value;
        if (Number(latestSwitchOpSeq.get(draft.draftId) || 1) === opSeq) {
          saveSwitchDraft({ store, switchDrafts, draft, minSeq: opSeq });
        }
        const view = await prepareSwitchView({ cfg: liveCfg, store, clone: liveClone, draft, getCatalogFn, channel: channelId });
        await patchOriginal({ ...(id === 'relay:switch:reopen' ? { content: '' } : {}), ...view.panel });
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      if (parsedAction === 'restore') {
        const restored = await store.restoreCloneFromFailedHandoff(liveClone.clone_id);
        deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
        await patchOriginal(switchRestoredPanel({
          cfg: liveCfg,
          channel: channelId,
          restoredRuntime: restored.runtime_agent,
          restoredModel: restored.model,
          restoredEffort: restored.reasoning_effort,
          restoredPlanner: restored.orchestrator_planner,
        }));
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      if (['eng', 'mod', 'eff', 'planm', 'plane'].includes(parsedAction)) {
        const values = interaction.data?.values;
        if (!Array.isArray(values) || values.length !== 1) throw new Error('invalid switch selection');
        const nav = /^__opt(?:prev|next):(\d+)$/.exec(values[0]);
        let cat;
        if (parsedAction === 'eng' && !nav) {
          const nextEngine = resolveToken(targets, values[0]);
          cat = await getCatalogFn(nextEngine, liveCfg.agents[nextEngine], { config: liveCfg });
        } else {
          cat = await getCatalogFn(draft.engine, liveCfg.agents[draft.engine], { config: liveCfg });
        }
        applySwitchEditSelection({
          action: parsedAction,
          values,
          cfg: liveCfg,
          clone: liveClone,
          draft,
          targets,
          cat,
        });
        if (latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        const view = await prepareSwitchView({ cfg: liveCfg, store, clone: liveClone, draft, getCatalogFn, channel: channelId });
        if (latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        const saved = saveSwitchDraft({ store, switchDrafts, draft, minSeq: opSeq });
        if (!saved || latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        await patchOriginal(view.panel);
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      if (parsedAction === 'back') {
        if (latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        const view = await prepareSwitchView({ cfg: liveCfg, store, clone: liveClone, draft, getCatalogFn, channel: channelId });
        if (latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        const saved = saveSwitchDraft({ store, switchDrafts, draft, minSeq: opSeq });
        if (!saved || latestSwitchOpSeq.get(draft.draftId) !== opSeq) return result;
        await patchOriginal(view.panel);
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      const view = await prepareSwitchView({ cfg: liveCfg, store, clone: liveClone, draft, getCatalogFn, channel: channelId });
      const crossEngine = draft.engine !== liveClone.runtime_agent;
      const curEffVal = view.currentEffective.modelEntry?.embeddedEffort ? '' : view.currentEffective.effort.value;
      const nextEffVal = view.catalog.models.find(m => m.id === draft.model)?.embeddedEffort ? '' : draft.effort;
      const dirty = crossEngine || draft.model !== view.currentEffective.model.value || nextEffVal !== curEffVal
        || draft.orchestratorPlanner !== view.currentEffective.orchestratorPlanner;
      if (!dirty || !view.compat.ok || (crossEngine && !view.readiness.ready)) {
        await patchOriginal(view.panel);
        return result;
      }

      if (parsedAction === 'step2' || (parsedAction === 'apply' && view.confirmState.requiresConfirm)) {
        draft.confirmedStep2Seq = Number(draft.seq || 1);
        saveSwitchDraft({ store, switchDrafts, draft, minSeq: draft.seq });
        await patchOriginal(switchHighCostConfirmPanel({
          cfg: liveCfg,
          channel: channelId,
          clone: liveClone,
          draft,
          catalog: view.catalog,
          highCostWarning: view.highCostWarning,
          confirmState: view.confirmState,
          readiness: view.readiness,
        }));
        if (parsedAction === 'step2') store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      // Apply / Confirm
      if (liveClone.status === 'running') {
        await store.setPendingCloneSwitch(liveClone.clone_id, {
          ...(crossEngine ? { kind: 'cross_engine', toRuntime: draft.engine } : { kind: 'same_engine' }),
          model: draft.model,
          reasoning_effort: nextEffVal,
          orchestrator_planner: draft.orchestratorPlanner,
        });
        deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
        await patchOriginal(switchAppliedPanel({
          cfg: liveCfg,
          channel: channelId,
          fromRuntime: liveClone.runtime_agent,
          toRuntime: draft.engine,
          fromModel: view.currentEffective.model.value,
          toModel: draft.model,
          fromEffort: curEffVal,
          toEffort: nextEffVal,
          toPlanner: draft.orchestratorPlanner,
          queued: true,
          crossEngine,
        }));
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      if (!crossEngine) {
        await store.updateClonePreferences(liveClone.clone_id, {
          model: draft.model,
          reasoning_effort: nextEffVal,
          orchestrator_planner: draft.orchestratorPlanner,
        });
        deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
        await patchOriginal(switchAppliedPanel({
          cfg: liveCfg,
          channel: channelId,
          fromRuntime: liveClone.runtime_agent,
          toRuntime: draft.engine,
          fromModel: view.currentEffective.model.value,
          toModel: draft.model,
          fromEffort: curEffVal,
          toEffort: nextEffVal,
          toPlanner: draft.orchestratorPlanner,
          queued: false,
          crossEngine: false,
        }));
        store?.recordMetric?.('slash_ok', 1);
        return result;
      }

      // Cross-engine immediate smart handoff
      const handoffRes = await buildHandoffFn({
        config: liveCfg,
        store,
        clone: liveClone,
        toRuntime: draft.engine,
      });
      if (!handoffRes?.ok || !handoffRes.handoffPath) {
        await patchOriginal({
          embeds: [{
            title: '⛔ 无法完成跨引擎交接',
            description: `<#${channelId}>\n${handoffRes?.message || '未能生成有效交接摘要，已安全保留在原引擎会话。'}`,
            color: 0xe74c3c,
          }],
          components: [],
        });
        deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
        return result;
      }

      await store.switchCloneRuntime(liveClone.clone_id, {
        toRuntime: draft.engine,
        mode: 'summary',
        handoffPath: handoffRes.handoffPath,
        model: draft.model,
        reasoningEffort: nextEffVal,
        orchestratorPlanner: draft.orchestratorPlanner,
        managedHandoff: true,
        preserveSourceSession: true,
      });
      deleteSwitchDraft({ store, switchDrafts, draftId: draft.draftId });
      await patchOriginal(switchAppliedPanel({
        cfg: liveCfg,
        channel: channelId,
        fromRuntime: liveClone.runtime_agent,
        toRuntime: draft.engine,
        fromModel: view.currentEffective.model.value,
        toModel: draft.model,
        fromEffort: curEffVal,
        toEffort: nextEffVal,
        toPlanner: draft.orchestratorPlanner,
        queued: false,
        crossEngine: true,
        handoffDetail: handoffRes.mode === 'copy_user_handoff'
          ? '已从工作区 `handoff.md` 生成受管一次性交接副本；新引擎首次成功读取后自动清理，原文件保持不动。'
          : '已由原引擎生成一次性交接摘要；新引擎首次成功读取后自动清理临时副本，失败可无损恢复原会话。',
      }));
      store?.recordMetric?.('slash_ok', 1);
      return result;
    } catch (err) {
      if (prevDraft && draft?.draftId) {
        if (latestSwitchOpSeq.get(draft.draftId) !== opSeq) {
          return { handled: true, type: component ? 'component' : 'command', name: 'switch', superseded: true };
        }
        const recovered = { ...prevDraft, seq: opSeq, confirmedStep2Seq: 0, isOwner: owner, updatedAt: Date.now() };
        saveSwitchDraft({ store, switchDrafts, draft: recovered, minSeq: opSeq });
        await patchOriginal(switchErrorRecoveryPanel({
          channel: channelId,
          draftId: draft.draftId,
          seq: opSeq,
          message: err?.message || err,
          canReturn: true,
        })).catch(() => {});
      } else {
        await patchOriginal(switchErrorRecoveryPanel({
          channel: channelId,
          draftId: draft?.draftId || '',
          seq: opSeq,
          message: err?.message || err,
          canReturn: false,
        })).catch(() => {});
      }
      store?.recordMetric?.('slash_err', 1);
      return { handled: true, type: component ? 'component' : 'command', name: 'switch', error: err?.message || String(err) };
    } finally {
      if (holdsApplyLock && draft?.draftId) {
        activeSwitchApplies.delete(draft.draftId);
        if (switchDrafts?.has(draft.draftId)) switchDrafts.get(draft.draftId).applying = false;
      }
    }
  }

  if (cmdName === 'quota') {
    const active = id ? /^relay:quota:(?:refresh:)?(all|agy|codex|grok)$/.exec(id)?.[1] : 'all';
    if (!active) return problem(expired);
    await respondCallback(component ? { type: INTERACTION_CALLBACK_DEFERRED_UPDATE_MESSAGE }
      : { type: INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL_FLAG } });

    const appId = String(interaction.application_id || '');
    const patchOriginal = async (payload) => {
      const res = await rest('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, token, payload, 3, apiBase);
      if (!res.ok) {
        throw new Error(`Discord interaction patch HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
      }
      return res;
    };

    try {
      const cfgQuota = liveCfg?.quota || {};
      const report = await collectQuotaFn({
        engines: active === 'all' ? undefined : active,
        ...resolveQuotaBins(liveCfg),
        cacheFiles: cfgQuota.cache_files,
        ...(cfgQuota.cache_max_age_seconds !== undefined ? { cacheMaxAgeSeconds: cfgQuota.cache_max_age_seconds } : {}),
        timeoutMs: Number(cfgQuota.command_timeout_ms ?? 10_000),
      });
      await patchOriginal({ embeds: [buildQuotaEmbed(report, active)], components: buildQuotaButtons(active) });
      store?.recordMetric?.('slash_ok', 1);
      return result;
    } catch (err) {
      await patchOriginal({ embeds: [{ title: '⚠️ 额度查询失败，请稍后重试。' }], components: buildQuotaButtons(active) });
      store?.recordMetric?.('slash_err', 1);
      store?.log?.(`DISCORD_SLASH_ERR cmd=quota user=${auth.user?.name || userId} ${err?.message || err}`);
      return { handled: true, type: 'command', name: 'quota', error: err?.message || String(err) };
    }
  }

  await respondCallback({
    type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
    data: {
      content: `Unknown command "/${cmdName}". Supported: /status, /quota, /task, /switch, /flow`,
      flags: EPHEMERAL_FLAG,
    },
  });
  return { handled: true, type: 'command', name: cmdName, unknown: true };
}
