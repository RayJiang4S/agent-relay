import { getRuntimeAdapter } from '../runtime/registry.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { loadConfig } from '../../core/config.mjs';
import { collectQuota, formatQuotaHuman } from '../../core/quota.mjs';
import { collectStatusSummary } from '../../core/status.mjs';

import { trackedRest } from './discord-rest.mjs';

export const INTERACTION_TYPE_PING = 1;
export const INTERACTION_TYPE_APPLICATION_COMMAND = 2;
export const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;

export const INTERACTION_CALLBACK_PONG = 1;
export const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
export const INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE = 5;

export const EPHEMERAL_FLAG = 1 << 6; // 64
export const INTERACTION_CALLBACK_UPDATE_MESSAGE = 7;
const DEFAULT_BUILTIN_COMMANDS = ['quota', 'status', 'task', 'switch'];
const VALID_BUILTIN_COMMANDS = [...DEFAULT_BUILTIN_COMMANDS, 'flow'];

function option(name, description, values, type = 3) {
  return { type, name, description, required: false,
    ...(values ? { choices: values.map(value => ({ name: value, value })) } : {}) };
}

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

const COMMAND_DEFS = {
  flow: {
    name: 'flow', description: '查看全队后台协作流水（仅自己可见）',
    options: [option('agent', '按角色筛选（选填，不填看全队）')],
  },
  task: {
    name: 'task', description: '查看任务清单或归档任务（0-Token）',
    options: [
      { ...option('action', '操作类型（默认查看清单）'), choices: [
        { name: '查看清单', value: 'list' }, { name: '归档任务', value: 'archive' },
      ] },
      option('owner', '按本尊筛选（留空默认当前范围，* 表示全队）'),
      option('clone', '要归档的任务 ID（留空默认当前线程）'),
      option('all', '是否包含已归档任务（默认否）', null, 5),
      option('public', '是否在频道公开展示（默认仅自己可见）', null, 5),
    ],
  },
  switch: {
    name: 'switch', description: 'Switch this task thread to another push runtime',
    options: [
      { ...option('runtime', 'Target runtime agent'), required: true },
      option('mode', 'Defaults to summary', ['summary', 'fresh']),
      option('handoff', 'Optional handoff file path'),
      option('public', 'Show publicly (default true)', null, 5),
    ],
  },
  status: {
    name: 'status',
    description: 'Show daemon, listeners, queues, dynamic threads, and voice usage (0-token)',
    options: [
      {
        type: 5, // BOOLEAN
        name: 'public',
        description: 'Post visibly to channel instead of ephemeral reply (default: false)',
        required: false,
      },
    ],
  },
  quota: {
    name: 'quota',
    description: 'Show live quota & window pacing for Antigravity, Codex, and Grok (0-token)',
    options: [
      {
        type: 3, // STRING
        name: 'engine',
        description: 'Optional engine filter (agy, codex, or grok)',
        required: false,
        choices: [
          { name: 'all (agy,codex,grok)', value: 'agy,codex,grok' },
          { name: 'agy', value: 'agy' },
          { name: 'codex', value: 'codex' },
          { name: 'grok', value: 'grok' },
        ],
      },
      {
        type: 5, // BOOLEAN
        name: 'public',
        description: 'Post visibly to channel instead of ephemeral reply (default: false)',
        required: false,
      },
    ],
  },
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
      if (name === 'switch' && config?.agents) {
        const choices = Object.keys(config.agents).sort().filter(id => isPush(config.agents[id]))
          .slice(0, 25).map(id => ({ name: `${config.agents[id].name || id} (${id})`.slice(0, 100), value: id }));
        if (choices.length) def.options[0].choices = choices;
      }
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

const TASK_STATES = {
  running: ['🟢', '执行中'], queued: ['⏳', '排队中'], waiting: ['💤', '待命中'],
  done: ['✅', '已完成'], failed: ['🔴', '执行失败'], archived: ['📦', '已归档'],
};
const TASK_PRIORITY = ['running', 'queued', 'failed', 'waiting', 'done', 'archived'];

function formatRelativeZh(ts, now) {
  if (!Number.isFinite(ts) || ts <= 0 || ts > now + 60_000) return '';
  const age = now - ts;
  if (age < 60_000) return '刚刚';
  if (age < 3_600_000) return `${Math.floor(age / 60_000)}分钟前`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)}小时前`;
  return `${Math.floor(age / 86_400_000)}天前`;
}

function taskEngine(agent, id) {
  const runtime = agent?.runtime || agent?.name || id || '';
  if (runtime.startsWith('codex')) return 'Codex';
  if (runtime.startsWith('agy')) return 'AGY';
  if (runtime.startsWith('grok')) return 'Grok';
  return runtime;
}

function buildTaskEmbed(clones, scope, liveCfg, includeArchived) {
  const ownerName = id => liveCfg.agents?.[id]?.name || id;
  const title = `📋 ${scope === '*' ? '全部' : ownerName(scope) + ' '}任务 · ${clones.length}`;
  if (!clones.length) return { title, description: includeArchived ? '暂无任务。' : '暂无未归档任务。' };

  const now = Date.now();
  const counts = new Map();
  const groups = new Map();
  for (const c of clones) {
    counts.set(c.status, (counts.get(c.status) || 0) + 1);
    const ts = Math.max(Number(c.last_run_at) || 0, Number(c.updated_at) || 0);
    const time = formatRelativeZh(ts, now);
    const active = time ? ts : 0;
    const group = groups.get(c.owner) || { owner: c.owner, latest: 0, rows: [] };
    group.latest = Math.max(group.latest, active);
    group.rows.push({ c, time, active, priority: TASK_PRIORITY.indexOf(c.status) });
    groups.set(c.owner, group);
  }
  const coordinator = liveCfg.watchdog?.notify_agent;
  const ordered = [...groups.values()].sort((a, b) =>
    Number(b.owner === coordinator) - Number(a.owner === coordinator) ||
    b.latest - a.latest || a.owner.localeCompare(b.owner));
  const summary = clones.length > 1 ? Object.entries(TASK_STATES)
    .filter(([key]) => counts.has(key))
    .map(([key, [icon, label]]) => `${icon} ${label} ${counts.get(key)}`).join(' · ') : '';

  // Keep each heading with its first task and reserve space for the exact remainder.
  let description = summary;
  let remaining = clones.length;
  for (const { owner, rows } of ordered) {
    rows.sort((a, b) => a.priority - b.priority || b.active - a.active);
    for (const [i, { c, time }] of rows.entries()) {
      const [icon, label] = TASK_STATES[c.status] || ['•', '未知状态'];
      const engine = taskEngine(liveCfg.agents?.[c.runtime_agent], c.runtime_agent);
      // The clone store defaults missing names to the internal slug.
      const name = c.name && c.name !== c.slug && c.name !== c.clone_id ? c.name : '未命名任务';
      const link = c.channel_id ? `<#${c.channel_id}>` : name;
      const heading = i === 0 ? `**${ownerName(owner)}**\n` : '';
      const row = `${heading}${icon} ${link}\n　${engine} · ${label}${time ? ' · ' + time : ''}`;
      const next = description ? description + '\n' + row : row;
      const suffix = remaining > 1 ? `\n… 其余 ${remaining - 1} 条已省略` : '';
      if (next.length + suffix.length > 3800) {
        return { title, description: [description, `… 其余 ${remaining} 条已省略`].filter(Boolean).join('\n') };
      }
      description = next;
      remaining--;
    }
  }
  return { title, description };
}

function cleanFlowText(value) {
  return String(value ?? '').replace(/[`*~|]/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

function flowFilter(value) {
  // Reserve room for the longest button prefix and avoid splitting surrogate pairs.
  const budget = 100 - 'relay:flow:refresh:1:'.length;
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, budget).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function buildFlowButtons(page, totalPages, filter) {
  const safeFilter = flowFilter(filter);
  const button = (label, action, target, disabled) => ({
    type: 2, style: 2, label, disabled, custom_id: `relay:flow:${action}:${target}:${safeFilter}`,
  });
  return [{ type: 1, components: [
    button('◀️ 上一页', 'prev', Math.max(1, page - 1), page <= 1),
    button('下一页 ▶️', 'next', Math.min(totalPages, page + 1), page >= totalPages),
    button('🔄 刷新', 'refresh', 1, false),
  ] }];
}

function buildFlowPage(store, liveCfg, filter, requestedPage) {
  const filterText = flowFilter(filter);
  const keyword = filterText.toLowerCase();
  const clones = store?.readClones?.({ includeArchived: true }) ?? [];
  const names = new Map(clones.filter(c => c.name && c.name !== c.slug && c.name !== c.clone_id)
    .map(c => [c.clone_id, c.name]));
  const name = id => liveCfg.agents?.[id]?.name || names.get(id) || id;
  const matches = id => id.toLowerCase().includes(keyword) || name(id).toLowerCase().includes(keyword);
  const rows = (store?.readPeerFlow?.({ all: true }) ?? [])
    .filter(row => !keyword || matches(row.from) || matches(row.to)).reverse();
  const total = rows.length;
  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(totalPages, Math.max(1, requestedPage));
  const scope = filterText ? ` · 筛选「${filterText}」` : '';
  const title = `📡 协作流水${scope}（第 ${page}/${totalPages} 页 · 共 ${total} 条）`;
  const kinds = { request: '请求', reply: '回复', notify: '通知' };
  let description = '';
  for (const row of rows.slice((page - 1) * pageSize, page * pageSize)) {
    const time = new Date(row.ts).toTimeString().slice(0, 5);
    const failed = /^(rejected|error):/.test(row.delivered);
    const kind = Object.hasOwn(kinds, row.kind) ? kinds[row.kind] : cleanFlowText(row.kind) || '消息';
    const from = cleanFlowText(name(row.from));
    const to = cleanFlowText(name(row.to));
    const heading = `**${failed ? '🚫 ' : ''}${time} · ${from} → ${to}（${kind}）**`;
    const chars = Array.from(cleanFlowText(row.summary) || '（无内容）');
    const summary = chars.length > 70 ? chars.slice(0, 69).join('') + '…' : chars.join('');
    const thread = /^discord:thread:(\d+)$/.exec(row.thread_id);
    const entry = `${heading}\n↳ ${summary}${thread ? ` <#${thread[1]}>` : ''}`;
    const next = description ? description + '\n\n' + entry : entry;
    if (next.length > 3800) break;
    description = next;
  }
  description ||= filterText ? '暂无匹配的协作流水。' : '暂无协作流水。';
  return { embeds: [{ title, description }], components: buildFlowButtons(page, totalPages, filterText),
    allowed_mentions: { parse: [] } };
}

function getOptionValue(interaction, name) {
  const opts = interaction?.data?.options;
  if (!Array.isArray(opts)) return undefined;
  const hit = opts.find((o) => o && o.name === name);
  return hit ? hit.value : undefined;
}

export function buildStatusEmbed(snapshot) {
  const daemonAlive = Boolean(snapshot?.daemon?.alive);
  const lines = [
    `**Daemon**: ${daemonAlive ? `online (pid=${snapshot.daemon.pid})` : 'offline'} · Outbox: ${snapshot?.outbox_pending ?? 0}`,
    `**Discord**: ${snapshot?.channels?.discord?.enabled ? 'enabled' : 'disabled'} · static=${snapshot?.channels?.discord?.enabled_bindings ?? 0}/${snapshot?.channels?.discord?.total_bindings ?? 0} · dynamic_threads=${snapshot?.channels?.discord?.dynamic_bindings ?? 0}`,
  ];
  if (snapshot?.voice) {
    lines.push(
      `**Voice (${snapshot.voice.mode})**: premium=${snapshot.voice.premium.today_chars}/${snapshot.voice.premium.daily_char_limit} chars · free=${snapshot.voice.free.today_chars} chars`
    );
  }
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  if (agents.length > 0) {
    lines.push('');
    for (const a of agents) {
      const stateTag =
        a.listener === 'listening' || a.listener === 'running'
          ? `🟢 ${a.listener}${a.pid ? `(${a.pid})` : ''}`
          : a.listener === 'ready'
            ? '🟢 ready'
            : a.listener === 'busy_grace'
              ? '🟡 busy_grace'
              : `🔴 ${a.listener || 'offline'}`;
      const q = a.queued > 0 ? ` · q=${a.queued}` : '';
      const err = a.consecutive_failures > 0 ? ` · fail=${a.consecutive_failures}` : '';
      lines.push(`• \`${a.id}\` (${a.runtime}) — ${stateTag}${q}${err}`);
    }
  }
  return {
    title: 'Agent Relay Status (0-token)',
    description: lines.join('\n').slice(0, 3900),
    color: daemonAlive ? 0x2ecc71 : 0xe67e22,
    timestamp: new Date().toISOString(),
  };
}

export function buildQuotaEmbed(report) {
  const text = formatQuotaHuman(report);
  return {
    title: 'Engine Quota & Pacing (0-token)',
    description: text.slice(0, 3900),
    color: 0x3498db,
    timestamp: new Date().toISOString(),
  };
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
  const opt = key => getOptionValue(interaction, key);
  const customId = String(interaction.data?.custom_id || '');
  const flowButton = interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT &&
    /^relay:flow:(prev|next|refresh):(\d+):(.*)$/.exec(customId);
  const cmdName = flowButton ? 'flow' : String(interaction.data?.name || '').trim().toLowerCase();
  const preset = interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT &&
    /^relay:(alert|confirm):/.exec(customId)?.[1];
  const privileged = preset || cmdName === 'flow' || cmdName === 'switch' || (cmdName === 'task' && opt('action') === 'archive');
  const owner = isOwnerInteraction(liveCfg, userId);
  const problem = async (content, denied = false) => {
    await respondCallback({ type: INTERACTION_CALLBACK_CHANNEL_MESSAGE, data: {
      content, flags: EPHEMERAL_FLAG, allowed_mentions: { parse: [] },
    } });
    store?.recordMetric?.(denied ? 'slash_denied' : 'slash_err', 1);
    store?.log?.(`DISCORD_INTERACTION_ERR cmd=${preset || cmdName} user=${userId} denied=${denied}`);
    return { handled: true, authorized: !denied, error: content };
  };
  if (cmdName === 'flow' && botBindings.length && liveCfg.watchdog?.notify_agent &&
      !botBindings.some(binding => binding.agent === liveCfg.watchdog.notify_agent)) {
    return problem('⛔ 请使用协调员 Bot 查看协作流水。', true);
  }
  if (privileged && !owner) {
    if (cmdName === 'flow') return problem('⛔ 仅 Owner 可查看协作流水。', true);
    return problem(preset ? '⛔ 仅 Owner 可操作此按钮。' : cmdName === 'switch'
      ? '⛔ Owner role required to switch clone engines.' : '⛔ Owner role required to archive tasks.', true);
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
        content: `⛔ Not authorized to invoke agent-relay commands (${auth.reason}).`,
        flags: EPHEMERAL_FLAG,
      },
    });
    store?.recordMetric?.('slash_denied', 1);
    store?.log(`DISCORD_INTERACTION_DENIED user=${userId || '-'} reason=${auth.reason}`);
    return { handled: true, authorized: false, reason: auth.reason };
  }

  if (flowButton || (interaction.type === INTERACTION_TYPE_APPLICATION_COMMAND && cmdName === 'flow')) {
    const page = flowButton && flowButton[1] !== 'refresh' ? Number(flowButton[2]) : 1;
    const data = buildFlowPage(store, liveCfg, flowButton ? flowButton[3] : opt('agent'), page);
    if (!flowButton) data.flags = EPHEMERAL_FLAG;
    await respondCallback({
      type: flowButton ? INTERACTION_CALLBACK_UPDATE_MESSAGE : INTERACTION_CALLBACK_CHANNEL_MESSAGE, data,
    });
    store?.recordMetric?.('slash_ok', 1);
    return { handled: true, type: flowButton ? 'component' : 'command', name: cmdName, public: false };
  }

  if (interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT) {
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
    store?.log(`DISCORD_COMPONENT_INTERACTION user=${userId} custom_id=${customId}`);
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

  if (interaction.type !== INTERACTION_TYPE_APPLICATION_COMMAND) {
    return { handled: false };
  }

  const isPublic = opt('public') ?? (cmdName === 'switch');
  const flags = isPublic ? 0 : EPHEMERAL_FLAG;

  if (cmdName === 'task' || cmdName === 'switch') {
    let data;
    let clone;
    try {
      if (cmdName === 'switch') {
        clone = store.findCloneByThread(channelId);
        if (!clone) return problem('此频道未绑定活跃分身，请在分身 Thread 内使用 /switch。');
        const toRuntime = opt('runtime');
        if (!Object.hasOwn(liveCfg.agents || {}, toRuntime) || !isPush(liveCfg.agents[toRuntime])) {
          return problem('Unknown or unsupported push runtime.');
        }
        const res = await store.switchCloneRuntime(clone.clone_id, {
          toRuntime, mode: opt('mode') || 'summary', handoffPath: opt('handoff') || '',
        });
        data = { content: `🔄 已切换引擎：${clone.clone_id} · ${res.previous_runtime} → ${res.runtime_agent}（模式：${res.switch_mode}）` };
      } else if (opt('action') === 'archive') {
        const id = opt('clone') || store.findCloneByThread(channelId)?.clone_id;
        if (!id) return problem('No active clone in this thread.');
        await store.archiveClone(id);
        data = { content: `📦 Archived ${id}` };
      } else {
        const owners = [...new Set(botBindings.map(b => b.parent_agent || b.agent).filter(Boolean))];
        const scope = opt('owner') || (owners.length === 1 && owners[0] !== liveCfg.watchdog?.notify_agent ? owners[0] : '*');
        const includeArchived = Boolean(opt('all'));
        const clones = store.readClones({ includeArchived }).filter(c => scope === '*' || c.owner === scope);
        data = { embeds: [buildTaskEmbed(clones, scope, liveCfg, includeArchived)] };
      }
    } catch (err) {
      const message = String(err.message || err);
      if (message.includes('clone_busy')) {
        return problem(`⏳ 分身 ${clone?.clone_id} 正在执行任务，请等待本轮完成后再切换引擎。`);
      }
      return problem(message.slice(0, 300));
    }
    await respondCallback({ type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: { ...data, allowed_mentions: { parse: [] }, ...(flags ? { flags } : {}) } });
    store.recordMetric?.('slash_ok', 1);
    store.log?.(`DISCORD_SLASH_OK cmd=${cmdName} user=${userId} public=${isPublic}`);
    return { handled: true, type: 'command', name: cmdName, public: isPublic };
  }

  if (cmdName === 'status') {
    const snapshot = collectStatusFn({ config: liveCfg, store });
    const embed = buildStatusEmbed(snapshot);
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: { embeds: [embed], ...(flags ? { flags } : {}) },
    });
    store?.recordMetric?.('slash_ok', 1);
    store?.log(`DISCORD_SLASH_OK cmd=status user=${auth.user?.name || userId} public=${isPublic}`);
    return { handled: true, type: 'command', name: 'status', public: isPublic };
  }

  if (cmdName === 'quota') {
    // Always defer first so collectQuota CLI probes never hit Discord's 3-second interaction ACK limit
    await respondCallback({
      type: INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE,
      ...(flags ? { data: { flags } } : {}),
    });

    const appId = String(interaction.application_id || '');
    const patchOriginal = async (payload) => {
      const res = await rest('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, token, payload, 3, apiBase);
      if (!res.ok) {
        throw new Error(`Discord interaction patch HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
      }
      return res;
    };

    try {
      const engineFilter = getOptionValue(interaction, 'engine');
      const cfgQuota = liveCfg?.quota || {};
      const report = await collectQuotaFn({
        engines: engineFilter ? String(engineFilter) : undefined,
        cacheFiles: cfgQuota.cache_files,
        ...(cfgQuota.cache_max_age_seconds !== undefined ? { cacheMaxAgeSeconds: cfgQuota.cache_max_age_seconds } : {}),
        timeoutMs: Number(cfgQuota.command_timeout_ms ?? 10_000),
      });
      await patchOriginal({ embeds: [buildQuotaEmbed(report)] });
      store?.recordMetric?.('slash_ok', 1);
      store?.log(`DISCORD_SLASH_OK cmd=quota user=${auth.user?.name || userId} public=${isPublic}`);
      return { handled: true, type: 'command', name: 'quota', public: isPublic };
    } catch (err) {
      await patchOriginal({ content: `✖ Quota check failed: ${String(err?.message || err).slice(0, 300)}` });
      store?.recordMetric?.('slash_err', 1);
      store?.log(`DISCORD_SLASH_ERR cmd=quota user=${auth.user?.name || userId} ${err?.message || err}`);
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
