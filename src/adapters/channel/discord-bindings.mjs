import { resolveThreadEngineSelection } from '../../core/thread-preselect.mjs';
import { resolveSecret } from '../../core/secrets.mjs';
import { detectEmbeddedEffort, isAgyOrchestratorModel } from '../../core/switch-catalog.mjs';

export function threadOverrides(route) {
  return {
    ...(route.cwd && { cwd: route.cwd }),
    ...(route.model && { model: route.model }),
    ...(route.effort && { reasoning_effort: route.effort }),
    ...(route.orchestrator_planner && { orchestrator_planner: route.orchestrator_planner }),
  };
}

// Called only after the parent binding has authorized the sender.
export function claimInheritedThreadRoute({
  store, config, ownerId, parentBinding, threadId, firstMessageText, explicitEngine, allowHighCost = false,
}) {
  const ctx = { config, ownerId, parentBinding };
  const route = store.claimThreadRoute(threadId, () => ({
    ownerId,
    ...(allowHighCost ? { allow_high_cost: true } : {}),
    ...resolveThreadEngineSelection({ ...ctx, firstMessageText, explicitEngine, allowHighCost }),
  }));
  if (!route.ok) return route;
  // Revalidate the locked target against live policy, without parsing a later message.
  const current = resolveThreadEngineSelection({ ...ctx, explicitEngine: route.runtime_agent,
    explicitModel: route.model, explicitEffort: route.effort, requestedCwd: route.cwd,
    allowHighCost: Boolean(route.allow_high_cost) });
  if (!current.ok) return current;
  if (route.ownerId !== ownerId || ['runtime_agent', 'engine_family', 'trust_domain', 'cwd', 'model', 'effort', 'orchestrator_planner']
    .some(key => route[key] !== current[key])) {
    return { ok: false, action: 'pause', reason: 'locked_route_changed' };
  }
  return route;
}

export async function materializeManualThreadClone({
  store,
  config = {},
  ownerId,
  parentBinding = null,
  threadId,
  parentChannelId = '',
  threadName = '',
  route = null,
} = {}) {
  const tid = String(threadId || '').replace(/^discord:thread:/, '').trim();
  if (!tid || !store || !route?.runtime_agent) return null;
  const existing = store.findCloneByThread?.(tid);
  if (existing) return existing;
  const effectiveOwner = String(ownerId || parentBinding?.agent || '').trim();
  const cleanTitle = String(threadName || '').trim() || `manual-${tid.slice(-6)}`;
  const effectiveTokenRef = parentBinding?.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';
  const model = String(route.model || '').trim();
  const effort = route.effort && !detectEmbeddedEffort(model) && !isAgyOrchestratorModel(model)
    ? String(route.effort).trim() : '';
  return store.upsertDynamicBinding({
    owner: effectiveOwner,
    parent_agent: effectiveOwner,
    parent_channel_id: String(parentChannelId || parentBinding?.channel_id || '').trim(),
    channel_id: tid,
    thread_id: `discord:thread:${tid}`,
    agent: route.runtime_agent,
    runtime_agent: route.runtime_agent,
    thread_name: cleanTitle,
    name: cleanTitle,
    label: `discord:#${effectiveOwner}/${cleanTitle}`,
    cwd: String(route.cwd || '').trim(),
    trust_domain: String(route.trust_domain || '').trim(),
    model,
    reasoning_effort: effort,
    orchestrator_planner: String(route.orchestrator_planner || '').trim(),
    bot_token_ref: effectiveTokenRef,
    source: 'manual_thread',
    ...(Array.isArray(parentBinding?.allowed_roles) ? { allowed_roles: parentBinding.allowed_roles } : {}),
    ...(parentBinding?.require_mention !== undefined ? { require_mention: Boolean(parentBinding.require_mention) } : {}),
    ...(Array.isArray(parentBinding?.bypass_mention_for_users)
      ? { bypass_mention_for_users: parentBinding.bypass_mention_for_users }
      : {}),
    ...(Array.isArray(parentBinding?.bypass_mention_for_roles)
      ? { bypass_mention_for_roles: parentBinding.bypass_mention_for_roles }
      : {}),
    ...(parentBinding?.allow_voice_without_mention !== undefined
      ? { allow_voice_without_mention: Boolean(parentBinding.allow_voice_without_mention) }
      : {}),
    ...(parentBinding?.ping_on_reply !== undefined ? { ping_on_reply: parentBinding.ping_on_reply } : {}),
    ...(Array.isArray(parentBinding?.default_mention_users)
      ? { default_mention_users: parentBinding.default_mention_users }
      : {}),
    created_at: Date.now(),
  });
}

export async function cleanupThreadState({ store, threadId, reason = 'thread_closed' } = {}) {
  const tid = String(threadId || '').trim();
  if (!tid || !store) return { unboundAgents: [], prunedSessions: [] };
  store.clearPendingThreadTurn?.(tid);
  store.clearThreadRoute?.(tid);
  const unbound =
    typeof store.removeDynamicBindings === 'function'
      ? await store.removeDynamicBindings({ channelId: tid })
      : { removed: [] };
  const unboundAgents = unbound.removed.map((r) => r.agent);
  const orphaned =
    typeof store.pruneThreadSessions === 'function'
      ? store.pruneThreadSessions({ threadId: tid })
      : [];
  const prunedSessions = [...new Set([...(unbound.prunedSessions || []), ...orphaned])];
  if (unboundAgents.length > 0 || prunedSessions.length > 0) {
    store.log?.(
      `DISCORD_THREAD_CLEANUP reason=${reason} thread_id=${tid} unbound=[${unboundAgents.join(',')}] pruned_sessions=[${prunedSessions.join(',')}]`
    );
  }
  return { unboundAgents, prunedSessions };
}

/**
 * Resolve inbound bindings for a channel or thread, prioritizing explicit static/dynamic
 * bindings and falling back to parent bindings marked `inherit_parent_threads: true`.
 */
export function matchDiscordInboundBindings({
  channelId,
  tokenRefs,
  allLiveBindings,
  threadParentCache = null,
}) {
  const cid = String(channelId || '');
  const direct = allLiveBindings.filter(
    (b) => b && b.enabled !== false && String(b.channel_id) === cid && tokenRefs.has(b.bot_token_ref)
  );
  if (direct.length > 0) {
    return direct.map((binding) => ({
      binding,
      inheritedFromParent: false,
      parentChannelId: binding.parent_channel_id ? String(binding.parent_channel_id) : (threadParentCache?.get(cid)?.parentId || ''),
    }));
  }

  const cachedThread = threadParentCache?.get(cid);
  if (!cachedThread?.parentId) return [];
  const pid = String(cachedThread.parentId);
  return allLiveBindings
    .filter(
      (b) =>
        b &&
        b.enabled !== false &&
        b.inherit_parent_threads === true &&
        String(b.channel_id) === pid &&
        tokenRefs.has(b.bot_token_ref)
    )
    .map((binding) => ({
      binding,
      inheritedFromParent: true,
      parentChannelId: pid,
    }));
}

export function resolveAllDiscordBindings(config, store = null) {
  const staticBindings = Array.isArray(config?.channels?.discord?.bindings) ? config.channels.discord.bindings : [];
  const dynamicBindings = store && typeof store.readDynamicBindings === 'function' ? store.readDynamicBindings() : [];
  return [...staticBindings, ...dynamicBindings];
}

export function findEnabledParentBinding(config, store, channelId, ownerId) {
  return resolveAllDiscordBindings(config, store).find(b => b?.enabled !== false && b?.agent &&
    String(b.channel_id) === channelId && (!ownerId || String(b.agent) === ownerId));
}

export function resolveDiscordBinding(config, agent, channelId = '', store = null) {
  const bindings = resolveAllDiscordBindings(config, store);
  if (channelId) {
    const byChannel = bindings.find(
      (b) => String(b.channel_id) === String(channelId) && (!agent || String(b.agent) === String(agent))
    );
    if (byChannel) return byChannel;
    const anyByChannel = bindings.find((b) => String(b.channel_id) === String(channelId));
    if (anyByChannel) return anyByChannel;
  }
  return bindings.find((b) => b && b.enabled !== false && String(b.agent) === String(agent))
    || bindings.find((b) => String(b.agent) === String(agent))
    || null;
}

export function resolveBotToken(config, { tokenRef = '', agent = '' } = {}) {
  if (tokenRef) return resolveSecret(tokenRef);
  const binding = resolveDiscordBinding(config, agent, '');
  const ref = binding?.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';
  if (!ref) {
    throw new Error('No Discord bot token configured (pass --token-ref or configure channels.discord.bindings)');
  }
  return resolveSecret(ref);
}

export function groupBindingsByToken(bindings, secretResolver = resolveSecret) {
  const byToken = new Map();
  for (const b of Array.isArray(bindings) ? bindings : []) {
    if (!b || b.enabled === false) continue;
    const token = secretResolver(b.bot_token_ref);
    let group = byToken.get(token);
    if (!group) {
      group = { token, tokenRefs: new Set(), bindings: [] };
      byToken.set(token, group);
    }
    group.tokenRefs.add(b.bot_token_ref);
    group.bindings.push(b);
  }
  return [...byToken.values()];
}
