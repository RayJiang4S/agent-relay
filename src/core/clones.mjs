import crypto from 'node:crypto';

export function normalizeSlug(raw, { fallbackSeed = '' } = {}) {
  const slug = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 48).replace(/[^a-z0-9]+$/, '');
  if (slug) return slug;
  const seed = String(fallbackSeed || raw || '');
  return 'task-' + (seed ? crypto.createHash('sha1').update(seed).digest('hex').slice(0, 6)
    : crypto.randomBytes(3).toString('hex'));
}

export function generateUniqueSlug(base, owner, existingClones) {
  const used = new Set(existingClones.map(c => c.clone_id || `${c.owner}/${c.slug}`));
  const root = normalizeSlug(base);
  let slug = root;
  for (let i = 2; used.has(`${owner}/${slug}`); i++) {
    const suffix = '-' + i;
    slug = root.slice(0, 48 - suffix.length) + suffix;
  }
  return slug;
}

export function normalizeClone(record, existing = []) {
  const text = value => String(value ?? '').trim();
  const [prefix, suffix] = text(record.clone_id).split('/');
  const agent = text(record.runtime_agent || record.agent);
  const owner = text(record.owner || prefix || record.parent_agent || agent);
  const channel = text(record.channel_id);
  const name = text(record.name || record.thread_name);
  // Persisted IDs predate the stricter trailing separator rule.
  const slug = suffix && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(suffix)
    ? suffix
    : record.slug ? normalizeSlug(record.slug) : generateUniqueSlug(name || channel, owner, existing);
  const lastRun = Number(record.last_run_at);
  const id = owner + '/' + slug;
  const status = text(record.status || 'waiting');
  if (!owner || owner.includes('/') || !agent || (record.clone_id && record.clone_id !== id)) {
    throw new Error('invalid_clone_identity:' + id);
  }
  if (!['queued', 'running', 'waiting', 'done', 'failed', 'archived'].includes(status)) {
    throw new Error('invalid_clone_status:' + status);
  }
  return {
    ...record, clone_id: id, owner, slug, name: name || slug, agent, runtime_agent: agent,
    channel_id: channel, parent_channel_id: text(record.parent_channel_id), parent_agent: text(record.parent_agent),
    thread_id: text(record.thread_id) || (channel ? 'discord:thread:' + channel : 'clone:' + id),
    cwd: text(record.cwd), worktree_repo: text(record.worktree_repo), worktree_path: text(record.worktree_path),
    last_run_at: Number.isFinite(lastRun) && lastRun > 0 ? lastRun : 0,
    last_error: text(record.last_error), handoff_path: text(record.handoff_path),
    pending_handoff: Boolean(record.pending_handoff),
    handoff_managed: Boolean(record.handoff_managed),
    handoff_source_runtime: text(record.handoff_source_runtime),
    handoff_source_model: text(record.handoff_source_model),
    handoff_source_effort: text(record.handoff_source_effort),
    handoff_source_orchestrator_planner: text(record.handoff_source_orchestrator_planner),
    model: text(record.model),
    reasoning_effort: text(record.reasoning_effort),
    orchestrator_planner: text(record.orchestrator_planner),
    pending_switch: record.pending_switch && typeof record.pending_switch === 'object' && !Array.isArray(record.pending_switch)
      ? { ...record.pending_switch, orchestrator_planner: text(record.pending_switch.orchestrator_planner) }
      : null,
    dormant: Boolean(record.dormant), thread_archived: Boolean(record.thread_archived),
    thread_locked: Boolean(record.thread_locked),
    status, trust_domain: text(record.trust_domain),
    allow_peer_to: record.allow_peer_to ?? [], deny_peer_to: record.deny_peer_to ?? [],
    created_at: record.created_at ?? Date.now(), updated_at: record.updated_at ?? record.created_at ?? Date.now(),
  };
}

export function normalizeBindings(records) {
  const result = [];
  for (const record of records) {
    if (record && (record.agent || record.runtime_agent) && (record.channel_id || record.clone_id || record.owner)) {
      result.push(normalizeClone(record, result));
    }
  }
  return result;
}

export function resolveActor(target, { config, store, callerActor = '', callerOwner = '' }) {
  target = String(target ?? '').trim();
  const isAgent = id => Object.hasOwn(config.agents || {}, id);
  const fail = reason => ({ ok: false, reason });
  const found = clone => clone.status === 'archived'
    ? fail('clone_archived:' + clone.clone_id)
    : { ok: true, kind: 'clone', actor: clone.clone_id, agentId: clone.runtime_agent, clone };
  if (!target.includes('/') && isAgent(target)) {
    return { ok: true, kind: 'agent', actor: target, agentId: target, clone: null };
  }
  const records = store?.readClones?.({ includeArchived: true }) || [];
  if (target.includes('/')) {
    const match = records.find(c => c.clone_id === target);
    return match ? found(match) : fail('unknown_clone:' + target);
  }
  const owner = callerOwner || (callerActor.includes('/') ? callerActor.split('/')[0] : isAgent(callerActor) ? callerActor : '');
  const matches = records.filter(c => c.slug === target && c.clone_id !== callerActor);
  const active = matches.filter(c => c.status !== 'archived');
  const choices = active.filter(c => !owner || c.owner === owner);
  if (choices.length === 1) return found(choices[0]);
  if (choices.length) return fail('ambiguous_clone:' + choices.map(c => c.clone_id).join(','));
  if (owner) {
    const archived = matches.find(c => c.owner === owner);
    if (archived) return found(archived);
    if (active.length) return fail('clone_requires_owner_prefix:' + active.map(c => c.clone_id).join(','));
  }
  return fail('unknown_target:' + target);
}
