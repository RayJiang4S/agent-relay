import { createHash } from 'node:crypto';
import {
  buildAgySwitchPresentation, detectEmbeddedEffort, EFFORT_LABELS, getHighCostWarning, isAgyOrchestratorModel,
} from '../../core/switch-catalog.mjs';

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

function menu(custom_id, placeholder, items, page, pinned, selected, disabled = false) {
  return row({ type: 3, custom_id, placeholder: short(placeholder),
    options: paginateSelectOptions(items, page, pinned, selected),
    ...(disabled ? { disabled: true } : {}) });
}

const TASK_STATES = {
  dormant: ['💤', '休眠'],
  running: ['🟢', '执行中'], queued: ['⏳', '排队中'], waiting_peer: ['⏳', '等待协作中'],
  waiting: ['💤', '待命中'], done: ['✅', '已完成'], failed: ['🔴', '执行失败'], archived: ['📦', '已归档'],
};
const TASK_PRIORITY = ['running', 'queued', 'waiting_peer', 'failed', 'waiting', 'dormant', 'done', 'archived'];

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

function switchEngineBaseName(agent, id) {
  const runtime = String(agent?.runtime || '').trim();
  if (runtime.startsWith('codex')) return 'Codex';
  if (runtime.startsWith('agy')) return 'AGY CLI';
  if (runtime.startsWith('grok')) return 'Grok Build';
  return taskEngine(agent, id);
}

export function resolveSwitchEngineLabels(cfg, ids) {
  const agents = cfg?.agents || {};
  const list = [...new Set(ids.filter(Boolean))];
  const baseGroups = new Map();
  for (const id of list) {
    const base = switchEngineBaseName(agents[id], id);
    baseGroups.set(base, [...(baseGroups.get(base) || []), id]);
  }
  const labels = new Map();
  const namedGroups = new Map();
  for (const [base, groupIds] of baseGroups) {
    if (groupIds.length === 1) {
      labels.set(groupIds[0], short(base));
      continue;
    }
    for (const id of groupIds) {
      const rawName = String(agents[id]?.name || '').trim();
      const candidate = rawName && rawName !== base ? `${base} · ${rawName}` : base;
      namedGroups.set(candidate, [...(namedGroups.get(candidate) || []), id]);
    }
  }
  for (const [candidate, groupIds] of namedGroups) {
    if (groupIds.length === 1) {
      labels.set(groupIds[0], short(candidate));
    } else {
      groupIds.forEach((id, idx) => labels.set(id, short(`${candidate} #${idx + 1}`)));
    }
  }
  return id => labels.get(id) || short(switchEngineBaseName(agents[id], id));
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
    const displayStatus = c.dormant && c.status !== 'archived' ? 'dormant' : c.status === 'waiting' && waitingPeers?.has(c.clone_id) ? 'waiting_peer' : c.status;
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
  components.push(row(...actions));
  const visible = clones.filter(c => scope === '*' || c.owner === scope);
  return { embeds: [buildTaskEmbed(visible, scope, cfg, archived, waitingPeers)], components };
}

function formatMainChannelStatusZh(runtime, status) {
  if (!status || typeof status !== 'object') return '状态未知';
  const mode = String(status.mode || '').trim();
  if (runtime === 'wait-queue') {
    if (mode === 'listening') return '在线';
    if (mode === 'busy_grace') return '处理中';
    if (mode === 'offline' || status.alive === false) return '离线';
    return status.alive ? '在线' : '离线';
  }
  if (mode === 'running') return '执行中';
  if (mode === 'ready') return '就绪';
  if (mode.startsWith('degraded')) return '运行异常';
  if (mode === 'offline' || status.alive === false) return '离线';
  return status.alive ? '就绪' : '状态未知';
}

export function switchDesktopReadOnlyPanel(agentId, agent, status) {
  const runtime = String(agent?.runtime || 'wait-queue').trim() || 'wait-queue';
  const label = String(agent?.name || '').trim() || String(agentId || '主频道');
  const statusText = formatMainChannelStatusZh(runtime, status);
  const title = `${label} 主频道 · 只读`;
  if (runtime === 'wait-queue') {
    const lines = [
      `${label} · AGY 桌面版 · ${statusText}`,
      '当前模型请在 AGY 桌面端查看或切换。',
      '',
      '要单独调整分身，请在任务 Thread 中使用 /switch。',
    ];
    return { embeds: [{ title, description: lines.join('\n') }] };
  }
  const opts = agent?.runtime_options || {};
  const model = String(opts.model || agent?.model || '').trim();
  const effort = String(opts.reasoning_effort ?? opts.effort ?? '').trim();
  const engineLabel = switchEngineBaseName(agent, agentId);
  const lines = [
    `${label} · ${engineLabel} · ${statusText}`,
    model
      ? `默认模型：${model}（仅配置默认值，非实际运行回执）`
      : '默认模型：未固定（实际运行模型未单独回传，不猜测）',
    ...(effort ? [`默认思考强度：${EFFORT_LABELS[effort.toLowerCase()] || effort}（仅配置默认值）`] : []),
    '',
    '要单独调整分身，请在任务 Thread 中使用 /switch。',
  ];
  return { embeds: [{ title, description: lines.join('\n') }] };
}

function formatEngineModelLines(agentLabel, modelLabel, effortLabel) {
  return [
    `・引擎：${agentLabel}`,
    `・模型：${modelLabel || '未知（默认）'}`,
    `・强度：${effortLabel || '默认（未确认）'}`,
  ];
}

function summarizeSwitchTarget(draft, catalog, cfg, labels) {
  if (!draft.model && cfg?.agents?.[draft.engine]?.runtime === 'agy-cli') {
    return {
      engineText: labels(draft.engine),
      modelText: '未选择（请先手选模型）',
      effortText: '待选择模型',
      entry: null,
    };
  }
  const entry = catalog?.models?.find(m => m.id === draft.model) || null;
  const modelText = entry?.label || draft.model || '默认模型';
  const effortText = draft.orchestratorPlanner ? EFFORT_LABELS[detectEmbeddedEffort(draft.orchestratorPlanner)]
    : entry?.embeddedEffort
    ? `${EFFORT_LABELS[entry.embeddedEffort] || entry.embeddedEffort}（模型内置）`
    : draft.effort
      ? (EFFORT_LABELS[draft.effort] || draft.effort)
      : entry?.efforts?.length
        ? (EFFORT_LABELS[entry.defaultEffort] || entry.defaultEffort || '模型默认')
        : cfg?.agents?.[draft.engine]?.runtime === 'grok-cli'
          ? '随模型默认（未暴露）'
          : '默认（未指定）';
  return { engineText: labels(draft.engine), modelText, effortText, entry };
}

export function switchDraftPanel({
  cfg,
  channel,
  clone,
  targets,
  draft,
  catalog,
  currentEffective,
  readiness,
  compat,
  highCostWarning = '',
  confirmState = null,
}) {
  const confirm = confirmState || (highCostWarning
    ? { requiresConfirm: true, isHighCost: true, level: 'high_cost', reason: highCostWarning }
    : { requiresConfirm: false, isHighCost: false, level: 'none', reason: '' });
  const labels = resolveSwitchEngineLabels(cfg, [clone.runtime_agent, ...targets]);
  const target = summarizeSwitchTarget(draft, catalog, cfg, labels);
  const engineChanged = draft.engine !== clone.runtime_agent;
  const currentEffortComparable = currentEffective.modelEntry?.embeddedEffort ? '' : currentEffective.effort.value;
  const nextEffortComparable = target.entry?.embeddedEffort ? '' : draft.effort;
  const modelChanged = draft.model !== currentEffective.model.value;
  const effortChanged = nextEffortComparable !== currentEffortComparable;
  const plannerChanged = draft.orchestratorPlanner !== currentEffective.orchestratorPlanner;
  const dirty = engineChanged || modelChanged || effortChanged || plannerChanged;
  const agy = cfg.agents[draft.engine]?.runtime === 'agy-cli'
    ? buildAgySwitchPresentation(catalog, cfg.agents[draft.engine].runtime_options) : null;
  const orchestrated = agy && isAgyOrchestratorModel(draft.model);
  const planner = agy?.planners.find(p => p.model === draft.model);
  const group = agy?.selected(draft.model);
  const selectedEffort = orchestrated ? detectEmbeddedEffort(draft.orchestratorPlanner)
    : group?.variants ? detectEmbeddedEffort(draft.model) : draft.effort;
  const busy = clone.status === 'running';

  const lines = [`<#${channel}>${busy ? ' · ⏳ **当前正在执行中**' : ''}`];
  lines.push('', '**当前配置**');
  lines.push(...formatEngineModelLines(labels(clone.runtime_agent), currentEffective.model.label, currentEffective.effort.label));

  if (currentEffective.orchestratorPlanner) lines.push('・Planner：' + currentEffective.orchestratorPlanner);
  if (clone.pending_switch) {
    const ps = clone.pending_switch;
    const psLabel = ps.kind === 'cross_engine'
      ? `切换至 ${labels(ps.toRuntime)}${ps.model ? ` / ${ps.model}` : ''}`
      : `调整为 ${ps.model || currentEffective.model.value}${ps.reasoning_effort ? `（${ps.reasoning_effort}）` : ''}`;
    lines.push('', `⏳ **已预约本轮结束后生效**：${psLabel}`);
    if (ps.orchestrator_planner) lines.push('・Planner：' + ps.orchestrator_planner);
  }
  if (clone.handoff_source_runtime && clone.status !== 'running') {
    lines.push('', `🛟 **交接保护**：若目标引擎未能接续，可点下方「恢复原会话」无损退回 **${labels(clone.handoff_source_runtime)}**。`);
  }

  const modeTag = !dirty
    ? '未修改'
    : engineChanged
      ? '跨引擎智能交接'
      : '同引擎续接（保留会话）';
  lines.push('', `**调整预览（${modeTag}）**`);
  lines.push(`・引擎：${engineChanged ? `${labels(clone.runtime_agent)} → **${target.engineText}**` : target.engineText}`);
  lines.push(`・模型：${modelChanged ? `${currentEffective.model.label} → **${target.modelText}**` : target.modelText}`);
  if (orchestrated) {
    lines.push('**配置期望**', '・编排模式：Orchestrator',
      `・Planner 主模型：${planner?.name || '不可用'}（${EFFORT_LABELS[selectedEffort] || '未选择'} · ${draft.orchestratorPlanner || '未设置'}）`,
      '・Executor 执行模型：自动（仅开放可验证配置；CLI 回执暂不单独暴露实际命中模型）',
      '**实际运行回执**：暂无独立模型回执');
  } else lines.push(`・强度：${effortChanged ? `${currentEffective.effort.label} → **${target.effortText}**` : target.effortText}`);

  if (dirty && !compat?.ok) {
    lines.push('', `🚫 **兼容拦截**：${compat.reason}`);
    if (engineChanged && !readiness?.ready) {
      lines.push('', `⛔ **暂不可跨引擎切换**：${readiness?.reason || '缺少有效交接上下文，拒绝静默空白切换。'}`);
    }
  } else if (dirty && !engineChanged) {
    lines.push('', '🔒 **同引擎原地续接**：仅更新此分身持久偏好（重启保留），沿用现有会话上下文，不清空、不触发摘要。');
  } else if (dirty && engineChanged) {
    if (!readiness?.ready) {
      lines.push('', `⛔ **暂不可跨引擎切换**：${readiness?.reason || '缺少有效交接上下文，拒绝静默空白切换。'}`);
    } else if (readiness.requiresInference) {
      lines.push('', '🧠 **智能一次性交接**：确认时将先调用当前引擎提炼结构化交接摘要（保留进度，会产生一次摘要推理）；新引擎首次成功读取后自动销毁临时副本，失败可无损恢复原会话。');
    } else {
      lines.push('', '📄 **智能一次性交接**：将基于当前工作区 `handoff.md` 生成受管一次性交接副本（不会删除你的原 `handoff.md`）；新引擎首次成功后自动清理临时副本。');
    }
  }

  if (busy && dirty) {
    lines.push('', '⏳ **忙时保护**：不会中断当前轮次，应用后将记入本轮结束自动切换。');
  }
  if (dirty && confirm.isHighCost) {
    lines.push('', `💸 **高耗额提醒**：${confirm.reason}（需下一步独立确认）`);
  } else if (dirty && confirm.requiresConfirm) {
    lines.push('', `🧩 **确认编排配置**：${confirm.reason}`);
  }

  const seq = Number(draft.seq || 1);
  const components = [];
  const engineItems = targets.map(id => option(
    `${labels(id)}${id === clone.runtime_agent ? '（当前）' : ''}`,
    id
  ));
  components.push(menu(
    `relay:switch:eng:${draft.draftId}:${draft.engPage}:${seq}`,
    '选择执行引擎',
    engineItems,
    draft.engPage,
    null,
    tokenFor(draft.engine)
  ));

  const models = agy?.models || catalog?.models || [];
  if (models.length > 0) {
    const currentId = agy?.selected(currentEffective.model.value)?.id || currentEffective.model.value;
    const modelItems = models.map(m => {
      const tags = [];
      if (m.id === currentId && draft.engine === clone.runtime_agent) tags.push('当前');
      else if (m.isDefault) tags.push('默认');
      if (getHighCostWarning({ model: m.id, agentCfg: cfg?.agents?.[draft.engine] })) tags.push('高耗');
      const suffix = tags.length ? `（${tags.join('·')}）` : '';
      return option(`${m.label || m.id}${suffix}`, m.id);
    });
    components.push(menu(
      `relay:switch:mod:${draft.draftId}:${draft.modPage}:${seq}`,
      !draft.model && agy ? '请先选择目标模型（必选）' : '选择模型',
      modelItems,
      draft.modPage,
      null,
      draft.model ? tokenFor(group?.id || draft.model) : ''
    ));
  }

  if (orchestrated && agy.planners.length) {
    components.push(menu(`relay:switch:planm:${draft.draftId}:${seq}`, 'Planner 主模型',
      agy.planners.map(p => option(`${p.name}（Gemini ${p.name}）`, p.family)),
      1, null, planner ? tokenFor(planner.family) : ''));
  }
  const efforts = (!draft.model && agy) ? []
    : orchestrated ? planner?.efforts || []
    : group?.variants ? group.efforts
    : target.entry?.embeddedEffort ? [] : target.entry?.efforts || [];
  if (efforts.length > 0) {
    const effortItems = efforts.map(e => {
      const tags = [];
      if (e === target.entry?.defaultEffort) tags.push('默认');
      const variantId = orchestrated ? planner?.variants?.find(v => v.effort === e)?.id : '';
      if (getHighCostWarning({
        model: orchestrated ? planner?.model || '' : '',
        effort: orchestrated ? '' : e,
        orchestratorPlanner: variantId,
        agentCfg: cfg?.agents?.[draft.engine],
      })) tags.push('高耗');
      return option(`${EFFORT_LABELS[e] || e}${tags.length ? `·${tags.join('/')}` : ''}`, e);
    });
    components.push(menu(
      `relay:switch:${orchestrated ? 'plane' : 'eff'}:${draft.draftId}:${seq}`,
      orchestrated ? 'Planner 思考强度' : '选择思考强度',
      effortItems,
      1,
      null,
      selectedEffort ? tokenFor(selectedEffort) : ''
    ));
  }

  const blocked = !dirty || !compat?.ok || (engineChanged && !readiness?.ready);
  const actions = [];
  if (confirm.isHighCost) {
    actions.push(button(`relay:switch:step2:${draft.draftId}:${seq}`, '⚠️ 下一步：确认高耗额', 1, blocked));
  } else if (confirm.requiresConfirm) {
    actions.push(button(`relay:switch:step2:${draft.draftId}:${seq}`, '下一步：确认编排配置', 1, blocked));
  } else {
    actions.push(button(
      `relay:switch:apply:${draft.draftId}:${seq}`,
      busy ? '⏳ 本轮结束后生效' : '✅ 应用更改',
      3,
      blocked
    ));
  }
  if (clone.pending_switch) {
    actions.push(button(`relay:switch:unqueue:${draft.draftId}`, '🗑️ 取消待生效', 2));
  }
  if (clone.handoff_source_runtime && clone.status !== 'running') {
    actions.push(button(`relay:switch:restore:${draft.draftId}`, '↩️ 恢复原会话', 1));
  }
  actions.push(button(`relay:switch:cancel:${draft.draftId}`, '❌ 取消', 2));
  components.push(row(...actions));

  return {
    embeds: [{
      title: '🎛️ 调整当前任务引擎与模型',
      description: lines.join('\n').slice(0, 3900),
      color: blocked && dirty ? 0xe74c3c : confirm.isHighCost ? 0xe67e22 : 0x3498db,
    }],
    components,
  };
}

export function switchHighCostConfirmPanel({
  cfg,
  channel,
  clone,
  draft,
  catalog,
  highCostWarning = '',
  confirmState = null,
  readiness,
}) {
  const confirm = confirmState || (highCostWarning
    ? { requiresConfirm: true, isHighCost: true, level: 'high_cost', reason: highCostWarning }
    : { requiresConfirm: true, isHighCost: false, level: 'confirm_orchestrator', reason: '启用自动编排前需确认编排配置。' });
  const labels = resolveSwitchEngineLabels(cfg, [clone.runtime_agent, draft.engine]);
  const target = summarizeSwitchTarget(draft, catalog, cfg, labels);
  const crossEngine = draft.engine !== clone.runtime_agent;
  const busy = clone.status === 'running';
  const lines = [
    `<#${channel}>`,
    '',
    `目标配置：**${target.engineText}** · **${target.modelText}** · **${target.effortText}**`,
    ...(draft.orchestratorPlanner ? ['Planner 主模型：' + draft.orchestratorPlanner + ' · Executor 自动'] : []),
    `${confirm.isHighCost ? '💸' : '🧩'} ${confirm.reason}`,
  ];
  if (crossEngine) {
    lines.push(readiness?.requiresInference
      ? '🧠 本次跨引擎切换将先执行一次交接摘要推理以保留进度。'
      : '📄 本次跨引擎切换将生成受管一次性交接副本。');
  }
  if (busy) {
    lines.push('⏳ 当前分身繁忙，确认后将在本轮结束后自动生效。');
  }
  return {
    embeds: [{
      title: confirm.isHighCost ? '⚠️ 确认启用高耗额配置？' : '🧩 确认编排配置',
      description: lines.join('\n').slice(0, 3900),
      color: confirm.isHighCost ? 0xe67e22 : 0x3498db,
    }],
    components: [row(
      button(
        `relay:switch:confirm:${draft.draftId}:${Number(draft.seq || 1)}`,
        confirm.isHighCost
          ? (busy ? '⚠️ 确认预约高耗额' : '⚠️ 确认启用高耗额')
          : (busy ? '✅ 确认预约编排配置' : '✅ 确认编排配置'),
        confirm.isHighCost ? 4 : 1
      ),
      button(`relay:switch:back:${draft.draftId}:${Number(draft.seq || 1)}`, '⬅️ 返回调整', 2),
      button(`relay:switch:cancel:${draft.draftId}`, '❌ 取消', 2),
    )],
  };
}

export function switchEngineLoadingPanel({ cfg, channel, clone, targets, draft, targetEngine }) {
  const seq = Number(draft.seq || 1);
  const labels = resolveSwitchEngineLabels(cfg, [clone.runtime_agent, ...targets]);
  const engineItems = targets.map(id => option(
    `${labels(id)}${id === clone.runtime_agent ? '（当前）' : ''}`,
    id
  ));
  return {
    embeds: [{
      title: '🎛️ 调整当前任务引擎与模型',
      description: [
        `<#${channel}>`,
        '',
        `⏳ 正在切换至 **${labels(targetEngine)}** 并加载模型目录…`,
        '旧引擎的模型、思考强度与应用按钮已临时禁用，请稍候。',
      ].join('\n'),
      color: 0x3498db,
    }],
    components: [
      menu(
        `relay:switch:eng:${draft.draftId}:${draft.engPage || 1}:${seq}`,
        '选择执行引擎',
        engineItems,
        draft.engPage || 1,
        null,
        tokenFor(targetEngine)
      ),
      menu(
        `relay:switch:mod:${draft.draftId}:1:${seq}`,
        '⏳ 正在加载新引擎模型目录…',
        [option('⏳ 正在加载新引擎模型目录…', '__loading__')],
        1,
        null,
        '',
        true
      ),
      menu(
        `relay:switch:eff:${draft.draftId}:${seq}`,
        '⏳ 等待模型目录加载…',
        [option('⏳ 等待模型目录加载…', '__loading__')],
        1,
        null,
        '',
        true
      ),
      row(
        button(`relay:switch:apply:${draft.draftId}:${seq}`, '⏳ 正在加载…', 3, true),
        button(`relay:switch:cancel:${draft.draftId}`, '❌ 取消', 2)
      ),
    ],
  };
}

export function switchErrorRecoveryPanel({ channel, draftId, seq, message, canReturn = false }) {
  const desc = [
    `<#${channel}>`,
    String(message || '未知错误').slice(0, 500),
    ...(canReturn ? ['', '已保留原预览配置，可返回继续调整或重新打开。'] : []),
  ].join('\n');
  return {
    embeds: [{ title: '⚠️ 切换操作失败', description: desc, color: 0xe74c3c }],
    components: [row(
      ...(canReturn ? [button(`relay:switch:back:${draftId}:${seq}`, '⬅️ 返回当前预览', 1)] : []),
      button('relay:switch:reopen', '🔄 重新打开切换面板', 2),
      ...(canReturn ? [button(`relay:switch:cancel:${draftId}`, '❌ 取消', 2)] : []),
    )],
  };
}

export function switchReopenRow() {
  return [row(button('relay:switch:reopen', '🔄 重新打开切换面板', 1))];
}

export function switchAppliedPanel({
  cfg,
  channel,
  fromRuntime,
  toRuntime,
  fromModel,
  toModel,
  fromEffort,
  toEffort,
  toPlanner,
  queued = false,
  crossEngine = false,
  handoffDetail = '',
}) {
  const labels = resolveSwitchEngineLabels(cfg, [fromRuntime, toRuntime]);
  const lines = [
    `<#${channel}>`,
    `・引擎：${crossEngine ? `${labels(fromRuntime)} → **${labels(toRuntime)}**` : labels(toRuntime)}`,
    `・模型：${fromModel && fromModel !== toModel ? `${fromModel} → **${toModel || '默认'}**` : (toModel || '默认')}`,
    ...(toPlanner ? ['・Planner 配置：' + toPlanner] : []),
    ...(toEffort || fromEffort ? [`・强度：${fromEffort !== toEffort ? `${fromEffort || '默认'} → **${toEffort || '默认'}**` : (toEffort || '默认')}`] : []),
    '',
    queued
      ? '⏳ 已预约在本轮执行结束后自动生效，当前任务不会被中断。'
      : crossEngine
        ? `🧠 ${handoffDetail || '已生成一次性交接摘要，将在新引擎首次执行并确认读取后自动清理。'}`
        : '🔒 已写入当前分身持久偏好，后续轮次直接沿用原会话上下文生效。',
  ];
  return {
    embeds: [{
      title: queued ? '⏳ 已预约本轮结束后切换' : '✅ 已更新任务配置',
      description: lines.join('\n').slice(0, 3900),
      color: queued ? 0xf1c40f : 0x2ecc71,
    }],
    components: [],
  };
}

export function switchRestoredPanel({ cfg, channel, restoredRuntime, restoredModel, restoredEffort, restoredPlanner }) {
  const labels = resolveSwitchEngineLabels(cfg, [restoredRuntime]);
  const lines = [
    `<#${channel}>`,
    `・引擎：**${labels(restoredRuntime)}**`,
    ...(restoredModel ? [`・模型：${restoredModel}`] : []),
    ...(restoredPlanner ? ['・Planner 配置：' + restoredPlanner] : []),
    ...(restoredEffort ? [`・强度：${EFFORT_LABELS[restoredEffort] || restoredEffort}`] : []),
    '',
    '🛟 已清理临时交接副本并无损切回原引擎与原会话。',
  ];
  return {
    embeds: [{ title: '↩️ 已恢复原会话', description: lines.join('\n'), color: 0x2ecc71 }],
    components: [],
  };
}

export function flowModel(cfg, clones, records) {
  const names = new Map(clones.filter(c => c.name && c.name !== c.slug && c.name !== c.clone_id)
    .map(c => [c.clone_id, c.name]));
  const name = id => short(cleanFlowText(cfg.agents?.[id]?.name || names.get(id) || id)) || id;
  const owners = new Map(clones.map(c => [c.clone_id, c.owner]));
  const cloneThreads = new Map();
  const threadCloneIds = new Map();
  const addThreadClone = (tid, cloneId) => {
    if (!tid || !cloneId) return;
    let set = threadCloneIds.get(tid);
    if (!set) threadCloneIds.set(tid, set = new Set());
    set.add(cloneId);
  };
  for (const c of clones) {
    const channelId = /^\d+$/.test(String(c.channel_id || '')) ? String(c.channel_id) : '';
    const threadId = c.thread_id || '';
    const parsedTid = /^discord:thread:(\d+)$/.exec(threadId)?.[1] || '';
    cloneThreads.set(c.clone_id, {
      channelId,
      threadId,
      name: c.name || '',
      slug: c.slug || '',
      threadName: c.thread_name || '',
    });
    if (channelId) addThreadClone(channelId, c.clone_id);
    if (parsedTid) addThreadClone(parsedTid, c.clone_id);
  }
  const agents = new Set([...Object.keys(cfg.agents || {}), ...owners.values()].filter(Boolean));
  const actors = new Set(records.flatMap(r => [r.from, r.to]).filter(Boolean));
  const filters = new Map([['all', '🌐 全部成员']]);
  for (const id of agents) filters.set('o:' + id, name(id));
  for (const id of owners.keys()) filters.set('c:' + id, '具体分身 · ' + name(id));
  for (const id of actors) if (!owners.has(id) && !agents.has(id)) filters.set('a:' + id, '其他成员 · ' + name(id));
  return { name, owners, records, filters, cloneThreads, threadCloneIds };
}

export function flowPanel({ name, owners, records, filters, cloneThreads = new Map(), threadCloneIds = new Map() }, filter, page, group) {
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
  const title = `📡 协作流水${scope} · ${page}/${totalPages} 页 · ${total} 条`;
  const kinds = { request: '请求', reply: '回复', notify: '通知' };
  let description = '';
  for (const row of rows.slice((page - 1) * pageSize, page * pageSize)) {
    const time = new Date(row.ts).toTimeString().slice(0, 5);
    const failed = /^(rejected|error):/.test(row.delivered);
    const kind = Object.hasOwn(kinds, row.kind) ? kinds[row.kind] : '消息';
    const from = cleanFlowText(name(row.from));
    const to = cleanFlowText(name(row.to));
    const thread = /^discord:thread:(\d+)$/.exec(row.thread_id);
    const tid = thread?.[1] || '';
    const matchesThreadEndpoint = (actorId, displayText) => {
      if (!tid || !actorId || !displayText) return false;
      const meta = cloneThreads.get(actorId);
      if (!meta) return false;
      if (threadCloneIds.get(tid)?.size !== 1) return false;
      if (meta.channelId !== tid && meta.threadId !== row.thread_id) return false;
      if (!meta.name || meta.name === meta.slug || meta.name === actorId) return false;
      const cleanedName = cleanFlowText(meta.name);
      if (!cleanedName || cleanedName !== displayText) return false;
      if (meta.threadName && cleanFlowText(meta.threadName) !== cleanedName) return false;
      return true;
    };
    const fromIsThread = matchesThreadEndpoint(row.from, from);
    const toIsThread = matchesThreadEndpoint(row.to, to);
    const fromLabel = fromIsThread ? `<#${tid}>` : from;
    const toLabel = toIsThread ? `<#${tid}>` : to;
    const heading = `**${failed ? '🚫 ' : ''}${time} · ${fromLabel} → ${toLabel}（${kind}）**`;
    const chars = Array.from(cleanFlowText(row.summary) || '（无内容）');
    const summary = chars.length > 70 ? chars.slice(0, 69).join('') + '…' : chars.join('');
    const showTrailingThread = thread && !fromIsThread && !toIsThread;
    const entry = `${heading}\n↳ ${summary}${showTrailingThread ? ` <#${tid}>` : ''}`;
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

function formatLiveBarLine(win, checkedMs, freshPcts, { windowTag = '' } = {}) {
  const pct = finitePct(win.remaining_percent);
  freshPcts.push(pct);
  const tag = windowTag ? `（${windowTag}）` : '';
  const lines = [`${renderQuotaBar(pct)} **${formatPct(pct)}**${tag}`];
  if (win.reset_time) {
    const resetMs = parseTimeMs(win.reset_time);
    const countdown = Number.isFinite(resetMs) ? formatCountdownZh(resetMs - checkedMs) : '';
    lines.push(`${formatResetZh(win.reset_time, checkedMs)} 重置${countdown ? ` · ${countdown}` : ''}`);
  }
  return lines.join('\n');
}

function appendLiveWindowLines(out, { weekly, fiveH, checkedMs, detailed, freshPcts, extraLines = [] }) {
  const primary = weekly || fiveH;
  out.push(formatLiveBarLine(primary, checkedMs, freshPcts, { windowTag: !weekly && fiveH ? '5小时' : '' }));
  if (detailed) {
    const pace = formatPaceZh(primary);
    if (pace) out.push(pace);
    for (const line of extraLines) {
      if (line) out.push(line);
    }
  }
  if (weekly && fiveH) {
    const line5h = formatFiveHourLine(fiveH, checkedMs, { includePace: detailed });
    if (line5h) out.push(line5h);
  }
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
      appendLiveWindowLines(out, { weekly, fiveH, checkedMs, detailed, freshPcts });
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
    appendLiveWindowLines(out, { weekly, fiveH, checkedMs, detailed, freshPcts });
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
    const extraLines = [];
    if (primary.by_product && typeof primary.by_product === 'object') {
      const parts = Object.entries(primary.by_product).map(([k, v]) => `${k} ${formatPct(Number(v))}`);
      if (parts.length) extraLines.push(`产品占比：${parts.join(' · ')}`);
    }
    appendLiveWindowLines(out, { weekly, fiveH, checkedMs, detailed, freshPcts, extraLines });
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
