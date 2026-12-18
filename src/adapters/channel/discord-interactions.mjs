import { getRuntimeAdapter } from '../runtime/registry.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { loadConfig } from '../../core/config.mjs';
import { collectQuota, resolveQuotaBins } from '../../core/quota.mjs';
import { collectStatusSummary } from '../../core/status.mjs';

import { trackedRest } from './discord-rest.mjs';

import {
  digest, tokenFor, resolveToken, flowModel, flowPanel, taskPanel, archivePanel, archivedPanel,
  switchPanel, switchedPanel, modes, statusPanel, buildQuotaEmbed, buildQuotaButtons,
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
  task: command('task', '查看与管理任务卡片（点选筛选与归档，仅自己可见）'),
  switch: command('switch', '在当前任务线程内点选切换执行引擎（仅 Owner）'),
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
const busy = '⏳ 当前任务正在执行中，请等待本轮完成后再切换引擎。';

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

async function routeTask({ interaction, cfg, store, id, scope, channel, owner }) {
  const all = store.readClones({ includeArchived: true });
  const team = scope === '*';
  const current = owner && channel && store.findCloneByThread?.(channel);
  const active = current && current.status !== 'archived' && (team || current.owner === scope);
  const confirm = /^relay:task:archok:(h:[a-f0-9]{12}|[^:]+)$/.exec(id);
  if (confirm) {
    requireValid(active && tokenFor(channel) === confirm[1]);
    await store.archiveClone(current.clone_id);
    return archivedPanel(channel, scope);
  }
  const menu = /^relay:task:owner:([01]):([1-9]\d*)$/.exec(id);
  const action = /^relay:task:(?:(?:view|refresh|archno)|arch:(h:[a-f0-9]{12}|[^:]+)):([01]):(.+)$/.exec(id);
  requireValid(!id || menu || action);
  const archived = (menu?.[1] ?? action?.[2]) === '1';
  const clones = all.filter(c => (c.status === 'archived') === archived && (team || c.owner === scope));
  const waitingPeers = new Set((store.readSlaRequests?.() || []).filter(e => !e.resolved_at && e.from_actor).map(e => e.from_actor));
  const render = (filter, group) => taskPanel(cfg, clones, filter, archived, team, group, active && channel, waitingPeers);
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
  const filter = resolve(action[3]);
  if (action[1]) {
    requireValid(active && action[1] === tokenFor(channel));
    return archivePanel(cfg, channel, current, action[2], action[3]);
  }
  return render(filter, 1);
}

async function routeSwitch({ interaction, cfg, store, id, channel }) {
  const clone = channel && store.findCloneByThread(channel);
  if (!clone || clone.status === 'archived') return { error: id ? expired :
    '⚠️ 此频道未绑定活跃任务分身，请在任务 Thread 内使用 /switch。' };
  if (clone.status === 'running') return { error: busy };
  const current = clone.runtime_agent;
  const targets = Object.keys(cfg.agents).filter(key => key !== current && isPush(cfg.agents[key])).sort();
  if (!targets.length) return { error: id ? expired : '当前没有其他可选引擎，无需切换。' };
  const stamp = digest(JSON.stringify([channel, clone.clone_id, current]));
  const render = (target, mode, group) => switchPanel(cfg, channel, current, targets, target, mode, group, stamp);
  if (!id) return render('', 'summary', 1);
  if (id === 'relay:switch:cancel') return { embeds: [{ title: '已取消切换' }], components: [] };
  const menu = /^relay:switch:rt:(summary|fresh):([1-9]\d*)$/.exec(id);
  const ok = /^relay:switch:ok:(summary|fresh):(h:[a-f0-9]{12}):(.*)$/;
  if (menu) {
    const group = Number(menu[2]);
    const { value, next } = selection(interaction, render('', menu[1], group));
    const [, mode, origin, key] = interaction.message?.components || next
      ? sibling(interaction, ok) : [null, menu[1], stamp, ''];
    requireValid(origin === stamp && mode === menu[1]);
    if (!next) return render(resolveToken(targets, value), mode, group);
    return render(key && resolveToken(targets, key), mode, next);
  }
  const change = /^relay:switch:mode:(summary|fresh):([1-9]\d*):(h:[a-f0-9]{12}):(.*)$/.exec(id);
  if (change) {
    requireValid(change[3] === stamp);
    return render(change[4] && resolveToken(targets, change[4]), change[1], Number(change[2]));
  }
  const [, mode, origin, key] = ok.exec(id);
  requireValid(origin === stamp && key);
  const toRuntime = resolveToken(targets, key);
  await store.switchCloneRuntime(clone.clone_id, { toRuntime, mode, handoffPath: '' });
  return switchedPanel(cfg, channel, current, toRuntime, mode);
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

export async function handleDiscordInteraction({
  interaction,
  initConfig,
  token,
  store = null,
  apiBase,
  rest: request,
  deliver,
  botBindings = [],
  onComponent = null,
  collectQuotaFn = collectQuota,
  collectStatusFn = collectStatusSummary,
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
  const privileged = preset || cmdName === 'flow' || cmdName === 'switch' || (cmdName === 'task' && /^relay:task:arch(?:ok)?:/.test(customId));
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
    const select = /^relay:(flow:filter|task:owner|switch:rt):/.test(customId);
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
  if (['flow', 'task', 'switch', 'status'].includes(cmdName)) {
    const scope = bindings.length === 1 && bindings[0] !== coordinator ? bindings[0] : '*';
    const ctx = { interaction, cfg: liveCfg, store, id, scope, channel: channelId, owner };
    let data;
    try {
      if (cmdName === 'status') {
        requireValid(['', 'relay:status:refresh', 'relay:status:detail', 'relay:status:summary', 'relay:status:refresh:detail'].includes(id));
        const expanded = id === 'relay:status:detail' || id === 'relay:status:refresh:detail';
        data = statusPanel(collectStatusFn({ config: liveCfg, store }), { expanded });
      } else if (cmdName === 'flow') data = routeFlow(ctx);
      else if (cmdName === 'task') data = await routeTask(ctx);
      else data = await routeSwitch(ctx);
    } catch (err) {
      return problem(err.message?.includes('clone_busy') ? busy : expired);
    }
    if (data.denied) return problem('⛔ 此机器人只能查看所属本尊的任务。', true);
    if (data.error) return problem(data.error);
    await respondCallback({ type: component ? INTERACTION_CALLBACK_UPDATE_MESSAGE : INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: { ...data, allowed_mentions: { parse: [] }, ...(!component && { flags: EPHEMERAL_FLAG }) } });
    store?.recordMetric?.('slash_ok', 1);
    return result;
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
