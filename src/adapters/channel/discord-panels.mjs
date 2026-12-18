import { createHash } from 'node:crypto';

const BJT_OFFSET_MS = 8 * 3600_000;
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const PLAN_LABELS = {
  pro: 'Pro', ultra: 'Ultra', plus: 'Plus', team: 'Team', max: 'Max', enterprise: 'Enterprise',
  supergrok: 'SuperGrok', 'supergrok plus': 'SuperGrok Plus', 'supergrok heavy': 'SuperGrok Heavy',
};
const VOICE_MODE_ZH = { auto: '自动降级', premium: '高质量优先', free: '免费语音', off: '已关闭' };
const pad2 = n => String(n).padStart(2, '0');
const toBjtDate = ms => new Date(ms + BJT_OFFSET_MS);
const parseTimeMs = v => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
};

function formatBjtHm(v) {
  const ms = parseTimeMs(v);
  if (!Number.isFinite(ms)) return '--:--';
  const d = toBjtDate(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatBjtMdHm(v) {
  const ms = parseTimeMs(v);
  if (!Number.isFinite(ms)) return '未知时间';
  const d = toBjtDate(ms);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatResetZh(resetIso, nowMs, { short: shortSameDay = false } = {}) {
  const resetMs = parseTimeMs(resetIso);
  if (!Number.isFinite(resetMs)) return '重置时间待定';
  const target = toBjtDate(resetMs);
  const base = toBjtDate(Number.isFinite(nowMs) ? nowMs : Date.now());
  const hm = `${pad2(target.getUTCHours())}:${pad2(target.getUTCMinutes())}`;
  const dayNum = d => Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 86_400_000);
  const diff = dayNum(target) - dayNum(base);
  if (diff === 0) return shortSameDay ? hm : `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  if (diff >= 2 && diff <= 6) return `${WEEKDAYS_ZH[target.getUTCDay()]} ${hm}`;
  return `${target.getUTCMonth() + 1}/${target.getUTCDate()} ${hm}`;
}

function formatPct(pct) {
  if (!Number.isFinite(pct)) return '--';
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function renderQuotaBar(pct) {
  if (!Number.isFinite(pct) || pct <= 0) return '⬜'.repeat(10);
  const filled = Math.max(1, Math.min(10, Math.round(pct / 10)));
  const block = pct >= 50 ? '🟩' : pct >= 20 ? '🟨' : '🟥';
  return block.repeat(filled) + '⬜'.repeat(10 - filled);
}

function formatPlanLabel(plan) {
  const raw = String(plan || '').trim();
  if (!raw) return '';
  const key = raw.toLowerCase();
  if (Object.hasOwn(PLAN_LABELS, key)) return PLAN_LABELS[key];
  return /[A-Z]/.test(raw) ? raw : raw.slice(0, 1).toUpperCase() + raw.slice(1);
}

function formatPaceZh(win) {
  if (!win || !Number.isFinite(win.pace_ratio)) return '';
  const pace = Math.round(win.pace_ratio * 10) / 10;
  const tag = pace >= 1.1 ? '余量充裕' : pace >= 0.8 ? '节奏均衡' : '消耗偏快';
  const cycle = Number.isFinite(win.window_remaining_percent)
    ? ` · 周期剩余 ${formatPct(win.window_remaining_percent)}`
    : '';
  return `节奏：${tag}（${pace}×）${cycle}`;
}

function formatTokensCompact(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1e9) return `${(num / 1e9).toFixed(1)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(Math.round(num));
}

function formatCreditsBalance(credits) {
  if (!credits) return '';
  if (credits.unlimited) return '无限';
  const val = Number(credits.balance);
  if (!Number.isFinite(val)) return '';
  if (val >= 100) return Math.round(val).toLocaleString('en-US');
  return val.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function tokenFor(id) {
  return id.length <= 40 && !/^(h:|__opt)|[\r\n]/.test(id) ? id : digest(id);
}

export function digest(id) {
  return 'h:' + createHash('sha1').update(id).digest('hex').slice(0, 12);
}

export function resolveToken(ids, token) {
  const hits = [...new Set(ids)].filter(id => tokenFor(id) === token);
  if (hits.length !== 1) throw new Error('invalid target');
  return hits[0];
}

const short = text => text.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '');
const row = (...components) => ({ type: 1, components });
function button(custom_id, label, style = 2, disabled = false) {
  if (custom_id.length > 100) throw new Error('oversized button');
  return { type: 2, custom_id, label, style, disabled };
}
const refresh = id => button(id, '🔄 刷新');
const option = (label, id) => ({ label: short(label), value: tokenFor(id) });

export function paginateSelectOptions(items, page, pinned, selected) {
  // Reserve one global slot and both navigation slots on every multi-page menu.
  const size = items.length <= 24 ? 24 : 22;
  const pages = Math.max(1, Math.ceil(items.length / size));
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new Error('invalid page');
  const options = pinned ? [pinned] : [];
  if (page > 1) options.push({ label: `⬅️ 上一组（${page}/${pages}）`, value: '__optprev:' + (page - 1) });
  options.push(...items.slice((page - 1) * size, page * size));
  if (page < pages) options.push({ label: `➡️ 更多选项（${page}/${pages}）`, value: '__optnext:' + (page + 1) });
  if (!options.length) throw new Error('empty menu');
  return options.map(o => ({ ...o, default: o.value === selected }));
}

function menu(custom_id, placeholder, items, page, pinned, selected) {
  return row({ type: 3, custom_id, placeholder: short(placeholder),
    options: paginateSelectOptions(items, page, pinned, selected) });
}

const TASK_STATES = {
  running: ['🟢', '执行中'], queued: ['⏳', '排队中'], waiting_peer: ['⏳', '等待协作中'],
  waiting: ['💤', '待命中'], done: ['✅', '已完成'], failed: ['🔴', '执行失败'], archived: ['📦', '已归档'],
};
const TASK_PRIORITY = ['running', 'queued', 'waiting_peer', 'failed', 'waiting', 'done', 'archived'];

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
  if (runtime === 'wait-queue') return '常驻会话';
  if (runtime.startsWith('codex')) return 'Codex';
  if (runtime.startsWith('agy')) return 'AGY';
  if (runtime.startsWith('grok')) return 'Grok';
  return agent?.name?.trim() || '执行引擎';
}

export function resolveAgentLabels(cfg, ids) {
  const agents = cfg?.agents || {};
  const list = [...new Set(ids.filter(Boolean))];
  const rawNames = new Map(list.map(id => [id, String(agents[id]?.name || '').trim() || id]));
  const nameCounts = new Map();
  for (const name of rawNames.values()) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);

  const labels = new Map();
  const engineGroups = new Map();
  for (const id of list) {
    const base = rawNames.get(id);
    if (nameCounts.get(base) === 1) {
      labels.set(id, short(base));
      continue;
    }
    const candidate = `${base} · ${taskEngine(agents[id], id)}`;
    engineGroups.set(candidate, [...(engineGroups.get(candidate) || []), id]);
  }
  for (const [candidate, groupIds] of engineGroups) {
    if (groupIds.length === 1) {
      labels.set(groupIds[0], short(candidate));
    } else {
      groupIds.forEach((id, idx) => labels.set(id, short(`${candidate} #${idx + 1}`)));
    }
  }
  return id => labels.get(id) || short(String(agents[id]?.name || '').trim() || id);
}

function buildTaskEmbed(clones, scope, liveCfg, includeArchived, waitingPeers = null) {
  const ownerName = id => liveCfg.agents?.[id]?.name || id;
  const title = includeArchived ? `📦 ${scope === '*' ? '已归档任务' : short(ownerName(scope)) + ' 已归档'} · ${clones.length}` : `📋 ${scope === '*' ? '全部' : short(ownerName(scope)) + ' '}任务 · ${clones.length}`;
  if (!clones.length) return { title, description: includeArchived ? '暂无已归档任务。' : '暂无未归档任务。' };

  const now = Date.now();
  const counts = new Map();
  const groups = new Map();
  for (const c of clones) {
    const displayStatus = c.status === 'waiting' && waitingPeers?.has(c.clone_id) ? 'waiting_peer' : c.status;
    counts.set(displayStatus, (counts.get(displayStatus) || 0) + 1);
    const ts = Math.max(Number(c.last_run_at) || 0, Number(c.updated_at) || 0);
    const time = formatRelativeZh(ts, now);
    const active = time ? ts : 0;
    const group = groups.get(c.owner) || { owner: c.owner, latest: 0, rows: [] };
    group.latest = Math.max(group.latest, active);
    group.rows.push({ c, displayStatus, time, active, priority: TASK_PRIORITY.indexOf(displayStatus) });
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
    for (const [i, { c, displayStatus, time }] of rows.entries()) {
      const [icon, label] = TASK_STATES[displayStatus] || ['•', '未知状态'];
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

export function taskPanel(cfg, clones, scope, archived, team, group, channel, waitingPeers = null) {
  const counts = new Map();
  for (const c of clones) counts.set(c.owner, (counts.get(c.owner) || 0) + 1);
  const components = [];
  const flag = Number(archived);
  const key = tokenFor(scope);
  if (team && counts.size >= 2) {
    const items = [...counts].map(([id, count]) => option(`${cfg.agents?.[id]?.name || id} · ${count}`, id));
    components.push(menu(`relay:task:owner:${flag}:${group}`, '按本尊筛选', items, group, option('📋 全部本尊', '*'), key));
  }
  const actions = [
    button(`relay:task:view:${1 - flag}:${key}`, archived ? '⬅️ 返回未归档' : '📦 查看已归档'),
    refresh(`relay:task:refresh:${flag}:${key}`),
  ];
  if (channel) actions.push(button(`relay:task:arch:${tokenFor(channel)}:${flag}:${key}`, '🗂️ 归档当前任务', 4));
  components.push(row(...actions));
  const visible = clones.filter(c => scope === '*' || c.owner === scope);
  return { embeds: [buildTaskEmbed(visible, scope, cfg, archived, waitingPeers)], components };
}

export function archivePanel(cfgOrChannel, channel, clone, flag, key) {
  const cfg = typeof cfgOrChannel === 'string' ? null : cfgOrChannel;
  const resolvedChannel = typeof cfgOrChannel === 'string' ? cfgOrChannel : channel;
  const targetClone = typeof cfgOrChannel === 'string' ? channel : clone;
  const resolvedFlag = typeof cfgOrChannel === 'string' ? clone : flag;
  const resolvedKey = typeof cfgOrChannel === 'string' ? flag : key;
  const runtimeLabel = cfg
    ? resolveAgentLabels(cfg, [...Object.keys(cfg?.agents || {}), targetClone.runtime_agent])(targetClone.runtime_agent)
    : targetClone.runtime_agent;
  return { embeds: [{ title: '🗂️ 确认归档当前任务？',
    description: `<#${resolvedChannel}> · ${short(runtimeLabel)} · ${TASK_STATES[targetClone.status]?.[1] || '未知状态'}` }],
    components: [row(button('relay:task:archok:' + tokenFor(resolvedChannel), '✅ 确认归档', 4),
      button(`relay:task:archno:${resolvedFlag}:${resolvedKey}`, '❌ 取消返回'))] };
}

export function archivedPanel(channel, scope) {
  return { embeds: [{ title: '📦 任务已归档', description: `<#${channel}>` }],
    components: [row(button('relay:task:view:0:' + tokenFor(scope), '⬅️ 返回任务列表'))] };
}

export const modes = { summary: '📝 摘要交接', fresh: '🆕 全新开始' };

export function switchPanel(cfg, channel, current, targets, target, mode, group, stamp) {
  const name = resolveAgentLabels(cfg, [current, ...targets]);
  const key = target ? tokenFor(target) : '';
  return { embeds: [{ title: '🔄 切换执行引擎',
    description: `<#${channel}>\n当前引擎　${name(current)}\n目标引擎　${target ? name(target) : '请选择'}\n交接方式　${modes[mode]}` }],
    components: [
      menu(`relay:switch:rt:${mode}:${group}`, '选择目标引擎', targets.map(id => option(name(id), id)), group, null, key),
      row(...Object.entries(modes).map(([id, label]) =>
        button(`relay:switch:mode:${id}:${group}:${stamp}:${key}`, label, id === mode ? 1 : 2))),
      row(button(`relay:switch:ok:${mode}:${stamp}:${key}`, '✅ 确认切换', 3, !target),
        button('relay:switch:cancel', '❌ 取消')),
    ] };
}

export function switchedPanel(cfg, channel, current, toRuntime, mode) {
  const name = resolveAgentLabels(cfg, [...Object.keys(cfg?.agents || {}), current, toRuntime]);
  return { embeds: [{ title: '✅ 已切换引擎',
    description: `<#${channel}>\n${name(current)} → ${name(toRuntime)}\n交接方式　${modes[mode]}` }],
    components: [] };
}

export function flowModel(cfg, clones, records) {
  const names = new Map(clones.filter(c => c.name && c.name !== c.slug && c.name !== c.clone_id)
    .map(c => [c.clone_id, c.name]));
  const name = id => short(cleanFlowText(cfg.agents?.[id]?.name || names.get(id) || id)) || id;
  const owners = new Map(clones.map(c => [c.clone_id, c.owner]));
  const agents = new Set([...Object.keys(cfg.agents || {}), ...owners.values()].filter(Boolean));
  const actors = new Set(records.flatMap(r => [r.from, r.to]).filter(Boolean));
  const filters = new Map([['all', '🌐 全部成员']]);
  for (const id of agents) filters.set('o:' + id, name(id));
  for (const id of owners.keys()) filters.set('c:' + id, '具体分身 · ' + name(id));
  for (const id of actors) if (!owners.has(id) && !agents.has(id)) filters.set('a:' + id, '其他成员 · ' + name(id));
  return { name, owners, records, filters };
}

export function flowPanel({ name, owners, records, filters }, filter, page, group) {
  const id = filter.slice(2);
  const matches = x => filter === 'all' || x === id ||
    (filter.startsWith('o:') && (x?.startsWith(id + '/') || owners.get(x) === id));
  const rows = records.filter(r => matches(r.from) || matches(r.to)).reverse();
  const filterText = filter === 'all' ? '' : name(id);
  const total = rows.length;
  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (page < 1 || page > totalPages) throw new Error('invalid page');
  const scope = filterText ? ` · 筛选「${filterText}」` : '';
  const title = `📡 协作流水${scope}（第 ${page}/${totalPages} 页 · 共 ${total} 条）`;
  const kinds = { request: '请求', reply: '回复', notify: '通知' };
  let description = '';
  for (const row of rows.slice((page - 1) * pageSize, page * pageSize)) {
    const time = new Date(row.ts).toTimeString().slice(0, 5);
    const failed = /^(rejected|error):/.test(row.delivered);
    const kind = Object.hasOwn(kinds, row.kind) ? kinds[row.kind] : '消息';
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

  const key = tokenFor(filter);
  const items = [...filters].slice(1).map(([value, label]) => option(label, value));
  return { embeds: [{ title, description }], components: [
    menu('relay:flow:filter:' + group, filters.get(filter), items, group, option(filters.get('all'), 'all'), key),
    row(button(`relay:flow:prev:${Math.max(1, page - 1)}:${group}:${key}`, '◀️ 上一页', 2, page <= 1),
      button(`relay:flow:next:${Math.min(totalPages, page + 1)}:${group}:${key}`, '下一页 ▶️', 2, page >= totalPages),
      refresh(`relay:flow:refresh:${page}:${group}:${key}`)),
  ] };
}

const isNormalListener = listener => listener === 'listening' || listener === 'ready' || listener === 'running';

function resolveStatusDisplayNames(agents) {
  const counts = new Map();
  const raw = agents.map(a => String(a?.name || '').trim() || String(a?.id || '未知成员'));
  for (const label of raw) counts.set(label, (counts.get(label) || 0) + 1);
  const seen = new Map();
  return raw.map((label) => {
    if (counts.get(label) === 1) return label;
    const idx = (seen.get(label) || 0) + 1;
    seen.set(label, idx);
    return `${label} #${idx}`;
  });
}

function classifyStatusAgents(snapshot) {
  const raw = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  const names = resolveStatusDisplayNames(raw);
  const attention = [];
  const normal = [];
  raw.forEach((a, i) => {
    const label = names[i];
    const listener = String(a?.listener || '');
    const queued = Number(a?.queued) || 0;
    const failures = Number(a?.consecutive_failures) || 0;
    const offline = !a?.alive || listener === 'offline';
    const failing = failures > 0;
    const healthy = !offline && !failing && queued === 0 && isNormalListener(listener);
    const entry = { a, label, listener, queued, failures, offline, failing };
    if (healthy) {
      normal.push(entry);
    } else {
      const rank = offline ? 0 : failing ? 1 : !isNormalListener(listener) && listener !== 'busy_grace' ? 2 : queued > 0 ? 3 : 4;
      attention.push({ ...entry, rank });
    }
  });
  attention.sort((x, y) => x.rank - y.rank || y.queued - x.queued || x.label.localeCompare(y.label));
  return { attention, normal };
}

export function statusPanel(snapshot, { expanded = false } = {}) {
  const { normal } = classifyStatusAgents(snapshot);
  const controls = [];
  if (normal.length > 0) {
    controls.push(button(expanded ? 'relay:status:summary' : 'relay:status:detail', expanded ? '🔼 收起成员' : '📋 展开成员'));
    controls.push(refresh(expanded ? 'relay:status:refresh:detail' : 'relay:status:refresh'));
  } else {
    controls.push(refresh('relay:status:refresh'));
  }
  return { embeds: [buildStatusEmbed(snapshot, { expanded })], components: [row(...controls)] };
}

const engines = { all: '📊 全部', agy: 'AGY', codex: 'Codex', grok: 'Grok' };
export function buildQuotaButtons(active) {
  return [row(...Object.entries(engines).map(([id, label]) =>
    button('relay:quota:' + id, label, active === id ? 1 : 2)), refresh('relay:quota:refresh:' + active))];
}

export function buildStatusEmbed(snapshot, { expanded = false } = {}) {
  const daemonAlive = Boolean(snapshot?.daemon?.alive);
  const outboxPending = Number(snapshot?.outbox_pending) || 0;
  const { attention, normal } = classifyStatusAgents(snapshot);
  const totalQueued = [...attention, ...normal].reduce((sum, x) => sum + x.queued, 0);
  const hasSevere = !daemonAlive || attention.some(x => x.offline || x.failing);
  const hasWarn = attention.length > 0 || outboxPending > 0;
  const banner = hasSevere ? '🔴 **存在异常，需要关注**' : hasWarn ? '🟡 **运行正常，有排队或忙碌**' : '🟢 **系统健康，全员在线**';
  const color = hasSevere ? 0xe74c3c : hasWarn ? 0xf1c40f : 0x2ecc71;

  const lines = [
    banner,
    `守护进程：${daemonAlive ? '在线' : '离线'} · 成员 ${normal.length} 正常${attention.length ? ` / ${attention.length} 需关注` : ''}${totalQueued > 0 ? ` · 排队 ${totalQueued}` : ''}${outboxPending > 0 ? ` · 待发 ${outboxPending}` : ''}`,
  ];
  if (snapshot?.channels?.discord) {
    const dc = snapshot.channels.discord;
    lines.push(`Discord：${dc.enabled ? '已连接' : '已停用'}（固定频道 ${dc.enabled_bindings ?? 0}/${dc.total_bindings ?? 0} · 动态线程 ${dc.dynamic_bindings ?? 0}）`);
  }
  if (snapshot?.voice) {
    const modeZh = VOICE_MODE_ZH[snapshot.voice.mode] || '已启用';
    lines.push(`语音：${modeZh}（高级 ${snapshot.voice.premium?.today_chars ?? 0}/${snapshot.voice.premium?.daily_char_limit ?? 0} 字 · 免费 ${snapshot.voice.free?.today_chars ?? 0} 字）`);
  }

  if (attention.length > 0) {
    lines.push('', `⚠️ **需关注（${attention.length}）**`);
    for (const item of attention) {
      const stateZh = item.offline ? '🔴 离线'
        : item.failing ? '🔴 异常'
        : item.listener === 'busy_grace' ? '🟡 忙碌过渡'
        : item.listener === 'running' ? '🟢 运行中'
        : item.listener === 'ready' ? '🟢 就绪'
        : item.listener === 'listening' ? '🟢 监听中'
        : '🔴 状态异常';
      const q = item.queued > 0 ? ` · 排队 ${item.queued}` : '';
      const err = item.failures > 0 ? ` · 连续失败 ${item.failures}` : '';
      lines.push(`• ${item.label} — ${stateZh}${q}${err}`);
    }
  }

  if (normal.length > 0) {
    lines.push('', `✅ **正常在线（${normal.length} 位）**`);
    if (expanded) {
      for (const item of normal) {
        const stateZh = item.listener === 'running' ? '运行中' : item.listener === 'ready' ? '就绪' : '监听中';
        const line = `• ${item.label} — ${stateZh}`;
        if (lines.join('\n').length + line.length + 30 > 3850) {
          lines.push('… 其余成员已省略');
          break;
        }
        lines.push(line);
      }
    } else {
      let compact = '';
      for (let i = 0; i < normal.length; i++) {
        const part = (i ? ' · ' : '') + normal[i].label;
        if (lines.join('\n').length + compact.length + part.length + 24 > 3850) {
          compact += ` …等 ${normal.length - i} 位`;
          break;
        }
        compact += part;
      }
      if (compact) lines.push(compact);
    }
  }

  return {
    title: `📡 运行状态总览 · ${formatBjtHm(Date.now())}`,
    description: lines.join('\n').slice(0, 3900),
    color,
  };
}

function formatStaleNotice(observedAt, staleReason, resetPassed) {
  const obs = observedAt ? `上次记录 ${formatBjtMdHm(observedAt)}，` : '';
  const reason = staleReason === 'reset_passed' || resetPassed
    ? '重置时间已过，待重新采样'
    : staleReason === 'age_exceeded'
      ? '已超有效期，待重新采样'
      : '状态已过期，待重新采样';
  return `⚪ 快照已过期（${obs}${reason}）`;
}

const finitePct = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;

function formatCountdownZh(diffMs) {
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '';
  const totalMins = Math.floor(diffMs / 60_000);
  if (totalMins < 1) return '还剩不足1分钟';
  if (totalMins < 60) return `还剩${totalMins}分钟`;
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days === 0) return `还剩${hours}小时${mins > 0 ? `${mins}分钟` : ''}`;
  return `还剩${days}天${hours > 0 ? `${hours}小时` : ''}`;
}

function formatLiveBarLine(win, checkedMs, freshPcts) {
  const pct = finitePct(win.remaining_percent);
  freshPcts.push(pct);
  const lines = [`${renderQuotaBar(pct)} **${formatPct(pct)}**`];
  if (win.reset_time) {
    const resetMs = parseTimeMs(win.reset_time);
    const countdown = Number.isFinite(resetMs) ? formatCountdownZh(resetMs - checkedMs) : '';
    lines.push(`${formatResetZh(win.reset_time, checkedMs)} 重置${countdown ? ` · ${countdown}` : ''}`);
  }
  return lines.join('\n');
}

function formatFiveHourLine(win, checkedMs, { includePace = false } = {}) {
  if (!win) return '';
  if (win.reset_passed) return '5小时：已到重置时间，待重新采样';
  const pct = finitePct(win.remaining_percent);
  if (pct === null) return '';
  const reset = win.reset_time ? ` · ${formatResetZh(win.reset_time, checkedMs, { short: true })} 重置` : '';
  const pace = includePace ? formatPaceZh(win) : '';
  return `5小时：${formatPct(pct)}${reset}${pace ? ` · ${pace.replace(/^节奏：/, '')}` : ''}`;
}

function agyGroupHeading(name) {
  const raw = String(name || '').trim();
  if (/gemini/i.test(raw)) return '**💎 Gemini（AGY）**';
  if (/claude|gpt|3p/i.test(raw)) return '**🟠 Claude & GPT（AGY）**';
  return `**🧩 ${raw || '其他模型'}（AGY）**`;
}

function renderAgySections(agy, checkedMs, detailed, freshPcts) {
  if (!agy || agy.status !== 'ok') {
    const heads = detailed ? ['**🧩 AGY**'] : ['**💎 Gemini（AGY）**', '**🟠 Claude & GPT（AGY）**'];
    return heads.map(h => `${h}\n⚪ 暂不可用（暂未获取到实时额度）`);
  }
  const groups = Array.isArray(agy.groups) ? agy.groups : [];
  if (agy.stale) {
    const notice = formatStaleNotice(agy.observed_at, agy.stale_reason, false);
    if (!groups.length) return [`**🧩 AGY**\n${notice}`];
    return groups.map(g => `${agyGroupHeading(g.name)}\n${notice}`);
  }
  if (!groups.length) {
    return ['**💎 Gemini（AGY）**\n⚪ 暂不可用（暂未获取到实时额度）', '**🟠 Claude & GPT（AGY）**\n⚪ 暂不可用（暂未获取到实时额度）'];
  }
  return groups.map((g) => {
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const fiveH = buckets.find(b => b.window === '5h' || b.window_seconds === 18000);
    const weekly = buckets.find(b => b.window === 'weekly' || b.window_seconds >= 432000) || buckets.find(b => b !== fiveH);
    const out = [agyGroupHeading(g.name)];
    const primary = weekly || fiveH;
    if (!primary || finitePct(primary.remaining_percent) === null) {
      out.push('⚪ 暂不可用（暂未获取到实时额度）');
    } else if (primary.reset_passed) {
      out.push(formatStaleNotice(agy.observed_at, 'reset_passed', true));
    } else {
      out.push(formatLiveBarLine(primary, checkedMs, freshPcts));
      if (detailed) {
        const pace = formatPaceZh(primary);
        if (pace) out.push(`　${pace}`);
      }
      if (weekly && fiveH) {
        const line5h = formatFiveHourLine(fiveH, checkedMs, { includePace: detailed });
        if (line5h) out.push(line5h);
      }
    }
    return out.join('\n');
  });
}

function renderCodexSection(codex, checkedMs, detailed, freshPcts) {
  const wins = Array.isArray(codex?.windows) ? codex.windows : [];
  const fiveH = wins.find(w => w.window_minutes === 300 || w.window_seconds === 18000);
  const weekly = wins.find(w => (w.window_minutes && w.window_minutes >= 7200) || (w.window_seconds && w.window_seconds >= 432000))
    || wins.find(w => w !== fiveH);
  const primary = weekly || fiveH;
  const stale = Boolean(codex?.stale || primary?.reset_passed);
  const fresh = Boolean(codex?.status === 'ok' && !stale && primary && finitePct(primary.remaining_percent) !== null);
  const plan = fresh && codex.plan_type ? ' ' + formatPlanLabel(codex.plan_type) : '';
  const out = [`**⚡ Codex${plan}**`];

  if (!codex || codex.status !== 'ok') {
    out.push('⚪ 暂不可用（暂未获取到实时额度）');
    return out.join('\n');
  }
  if (stale) {
    out.push(formatStaleNotice(codex.observed_at, codex.stale_reason, primary?.reset_passed));
  } else if (!fresh) {
    out.push('⚪ 暂不可用（暂未获取到实时额度）');
  } else {
    out.push(formatLiveBarLine(primary, checkedMs, freshPcts));
    if (detailed) {
      const pace = formatPaceZh(primary);
      if (pace) out.push(`　${pace}`);
    }
    if (weekly && fiveH) {
      const line5h = formatFiveHourLine(fiveH, checkedMs, { includePace: detailed });
      if (line5h) out.push(line5h);
    }
  }

  if (detailed) {
    const bal = formatCreditsBalance(codex.credits);
    if (bal) out.push(`积分余额：${bal}`);
    if (codex.observed_at) out.push(`数据采样：${formatBjtMdHm(codex.observed_at)}`);
  }
  return out.join('\n');
}

function formatGrokBucketLine(label, bucket) {
  if (!bucket || (!bucket.sessions && !bucket.model_calls && !bucket.total_tokens)) return '';
  return `${label}：${bucket.sessions ?? 0} 次会话 · ${bucket.model_calls ?? 0} 次调用 · ${formatTokensCompact(bucket.total_tokens)} tokens`;
}

function renderGrokSection(grok, checkedMs, detailed, freshPcts) {
  const wins = Array.isArray(grok?.windows) ? grok.windows : [];
  const fiveH = wins.find(w => w.window === '5h' || w.window_minutes === 300 || w.window_seconds === 18000);
  const weekly = wins.find(w => w !== fiveH && ((w.window_minutes && w.window_minutes >= 7200)
    || (w.window_seconds && w.window_seconds >= 432000) || w.window === 'weekly')) || wins.find(w => w !== fiveH);
  const primary = weekly || fiveH;
  const hasStale = Boolean(grok?.stale || primary?.reset_passed);
  const isUnknownSemantics = Boolean(grok?.status === 'ok' && !hasStale
    && primary?.semantics === 'unknown' && finitePct(primary.raw_percent) !== null);
  const isFreshPlan = Boolean(grok?.status === 'ok' && !hasStale && !isUnknownSemantics
    && grok?.plan_remaining_available !== false && primary && finitePct(primary.remaining_percent) !== null);
  const planLabel = (isFreshPlan || isUnknownSemantics) && grok.plan_type ? formatPlanLabel(grok.plan_type) : '';
  const heading = planLabel
    ? (/^(?:super)?grok\b/i.test(planLabel) ? `**🚀 ${planLabel}**` : `**🚀 Grok ${planLabel}**`)
    : '**🚀 Grok**';
  const out = [heading];

  const hasUsage = Boolean(grok?.last_24h?.total_tokens || grok?.last_7d?.total_tokens || grok?.last_7d?.sessions);
  if (!grok || (grok.status !== 'ok' && !hasUsage)) {
    out.push('⚪ 暂不可用（暂未获取到实时额度）');
    return out.join('\n');
  }
  if (hasStale) {
    out.push(formatStaleNotice(grok.plan_observed_at || grok.observed_at, grok.stale_reason, primary?.reset_passed));
  } else if (isUnknownSemantics) {
    out.push(`⚪ 已读取进度 ${formatPct(finitePct(primary.raw_percent))}（语义未确认，暂不换算余量）`);
  } else if (!isFreshPlan) {
    out.push(hasUsage ? '⚪ 暂无套餐实时余量（当前仅统计近7天用量）' : '⚪ 暂无套餐实时余量');
  } else {
    out.push(formatLiveBarLine(primary, checkedMs, freshPcts));
    if (detailed) {
      const pace = formatPaceZh(primary);
      if (pace) out.push(`　${pace}`);
      if (primary.by_product && typeof primary.by_product === 'object') {
        const parts = Object.entries(primary.by_product).map(([k, v]) => `${k} ${formatPct(Number(v))}`);
        if (parts.length) out.push(`产品占比：${parts.join(' · ')}`);
      }
    }
    if (weekly && fiveH) {
      const line5h = formatFiveHourLine(fiveH, checkedMs, { includePace: detailed });
      if (line5h) out.push(line5h);
    }
  }

  if (detailed) {
    if (isFreshPlan && (grok.plan_observed_at || grok.observed_at)) {
      out.push(`套餐采样：${formatBjtMdHm(grok.plan_observed_at || grok.observed_at)}`);
    }
    const line24 = formatGrokBucketLine('近24小时', grok.last_24h);
    const line7d = formatGrokBucketLine('近7天', grok.last_7d);
    if (line24) out.push(line24);
    if (line7d) out.push(line7d);
  }
  return out.join('\n');
}

export function buildQuotaEmbed(report, active = 'all') {
  const checkedMs = parseTimeMs(report?.checked_at) || Date.now();
  const data = report?.engines || {};
  const freshPcts = [];
  const sections = [];

  if (active === 'all') {
    sections.push(...renderAgySections(data.agy, checkedMs, false, freshPcts));
    sections.push(renderCodexSection(data.codex, checkedMs, false, freshPcts));
    sections.push(renderGrokSection(data.grok, checkedMs, false, freshPcts));
  } else if (active === 'agy') {
    sections.push(...renderAgySections(data.agy, checkedMs, true, freshPcts));
  } else if (active === 'codex') {
    sections.push(renderCodexSection(data.codex, checkedMs, true, freshPcts));
  } else if (active === 'grok') {
    sections.push(renderGrokSection(data.grok, checkedMs, true, freshPcts));
  }

  const minPct = freshPcts.length ? Math.min(...freshPcts) : null;
  const color = minPct === null ? 0x95a5a6 : minPct >= 50 ? 0x2ecc71 : minPct >= 20 ? 0xf1c40f : 0xe74c3c;
  const title = active === 'all'
    ? `📊 AI 额度总览 · ${formatBjtHm(checkedMs)}`
    : `📊 ${engines[active]} 额度详情 · ${formatBjtHm(checkedMs)}`;

  return {
    title,
    description: sections.join('\n\n').slice(0, 3900),
    color,
  };
}
