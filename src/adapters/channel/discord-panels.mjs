import { createHash } from 'node:crypto';
import { formatQuotaHuman } from '../../core/quota.mjs';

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
  if (runtime.startsWith('codex')) return 'Codex';
  if (runtime.startsWith('agy')) return 'AGY';
  if (runtime.startsWith('grok')) return 'Grok';
  return runtime;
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

export function archivePanel(channel, clone, flag, key) {
  return { embeds: [{ title: '🗂️ 确认归档当前任务？',
    description: `<#${channel}> · ${short(clone.runtime_agent)} · ${TASK_STATES[clone.status]?.[1] || '未知状态'}` }],
    components: [row(button('relay:task:archok:' + tokenFor(channel), '✅ 确认归档', 4),
      button(`relay:task:archno:${flag}:${key}`, '❌ 取消返回'))] };
}

export function archivedPanel(channel, scope) {
  return { embeds: [{ title: '📦 任务已归档', description: `<#${channel}>` }],
    components: [row(button('relay:task:view:0:' + tokenFor(scope), '⬅️ 返回任务列表'))] };
}

export const modes = { summary: '📝 摘要交接', fresh: '🆕 全新开始' };

export function switchPanel(cfg, channel, current, targets, target, mode, group, stamp) {
  const name = id => short(cfg.agents[id]?.name ? `${cfg.agents[id].name}（${id}）` : id);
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
  for (const id of actors) if (!owners.has(id) && !agents.has(id)) filters.set('a:' + id, '流水节点 · ' + name(id));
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

  const key = tokenFor(filter);
  const items = [...filters].slice(1).map(([value, label]) => option(label, value));
  return { embeds: [{ title, description }], components: [
    menu('relay:flow:filter:' + group, filters.get(filter), items, group, option(filters.get('all'), 'all'), key),
    row(button(`relay:flow:prev:${Math.max(1, page - 1)}:${group}:${key}`, '◀️ 上一页', 2, page <= 1),
      button(`relay:flow:next:${Math.min(totalPages, page + 1)}:${group}:${key}`, '下一页 ▶️', 2, page >= totalPages),
      refresh(`relay:flow:refresh:${page}:${group}:${key}`)),
  ] };
}

export function statusPanel(snapshot) {
  return { embeds: [buildStatusEmbed(snapshot)], components: [row(refresh('relay:status:refresh'))] };
}

const engines = { all: '📊 全部', agy: 'AGY', codex: 'Codex', grok: 'Grok' };
export function buildQuotaButtons(active) {
  return [row(...Object.entries(engines).map(([id, label]) =>
    button('relay:quota:' + id, label, active === id ? 1 : 2)), refresh('relay:quota:refresh:' + active))];
}

export function buildStatusEmbed(snapshot) {
  const daemonAlive = Boolean(snapshot?.daemon?.alive);
  const lines = [
    `**守护进程**: ${daemonAlive ? `在线 (pid=${snapshot.daemon.pid})` : '离线'} · 待发送： ${snapshot?.outbox_pending ?? 0}`,
    `**Discord**: ${snapshot?.channels?.discord?.enabled ? '已启用' : '已停用'} · 固定绑定 ${snapshot?.channels?.discord?.enabled_bindings ?? 0}/${snapshot?.channels?.discord?.total_bindings ?? 0} · 动态线程 ${snapshot?.channels?.discord?.dynamic_bindings ?? 0}`,
  ];
  if (snapshot?.voice) {
    lines.push(
      `**语音 (${snapshot.voice.mode})**: 高级 ${snapshot.voice.premium.today_chars}/${snapshot.voice.premium.daily_char_limit} 字符 · 免费 ${snapshot.voice.free.today_chars} 字符`
    );
  }
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  if (agents.length > 0) {
    lines.push('');
    for (const a of agents) {
      const stateTag =
        a.listener === 'listening' || a.listener === 'running'
          ? `🟢 ${a.listener === 'listening' ? '监听中' : '运行中'}${a.pid ? `(${a.pid})` : ''}`
          : a.listener === 'ready'
            ? '🟢 就绪'
            : a.listener === 'busy_grace'
              ? '🟡 忙碌宽限期'
              : `🔴 ${a.listener && a.listener !== 'offline' ? a.listener : '离线'}`;
      const q = a.queued > 0 ? ` · 排队 ${a.queued}` : '';
      const err = a.consecutive_failures > 0 ? ` · 连续失败 ${a.consecutive_failures}` : '';
      lines.push(`• \`${a.id}\` (${a.runtime}) — ${stateTag}${q}${err}`);
    }
  }
  return {
    title: '📡 运行状态总览',
    description: lines.join('\n').slice(0, 3900),
    color: daemonAlive ? 0x2ecc71 : 0xe67e22,
    timestamp: new Date().toISOString(),
  };
}

export function buildQuotaEmbed(report, active = 'all') {
  const text = formatQuotaHuman(report)
    .replace(/^Quota Summary/, '查询时间')
    .replace(/^\[(agy|codex|grok)\] ok/gm, '【$1】正常')
    .replaceAll(' plan=', ' 套餐=').replaceAll(' observed=', ' 采集时间=')
    .replaceAll(' remaining', ' 剩余').replaceAll('% used', '% 已用')
    .replaceAll('resets_in=', '重置倒计时=').replaceAll('pace=', '使用速率=')
    .replaceAll('STALE:', '数据已过期：');
  return {
    title: `📊 实时额度与用量 · ${active === 'all' ? '全部' : engines[active]}`,
    description: text.slice(0, 3900),
    color: 0x3498db,
    timestamp: new Date().toISOString(),
  };
}
