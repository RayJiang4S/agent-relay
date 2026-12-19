import { resolveThreadEngineSelection } from '../../core/thread-preselect.mjs';
import { resolveSecret } from '../../core/secrets.mjs';

export function threadOverrides(route) {
  return {
    ...(route.cwd && { cwd: route.cwd }),
    ...(route.model && { model: route.model }),
    ...(route.effort && { reasoning_effort: route.effort }),
    ...(route.orchestrator_planner && { orchestrator_planner: route.orchestrator_planner }),
  };
}

// Called only after the parent binding has authorized the sender.
export function claimInheritedThreadRoute({ store, config, ownerId, parentBinding, threadId, firstMessageText, explicitEngine }) {
  const ctx = { config, ownerId, parentBinding };
  const route = store.claimThreadRoute(threadId, () => ({
    ownerId, ...resolveThreadEngineSelection({ ...ctx, firstMessageText, explicitEngine }),
  }));
  if (!route.ok) return route;
  // Revalidate the locked target against live policy, without parsing a later message.
  const current = resolveThreadEngineSelection({ ...ctx, explicitEngine: route.runtime_agent,
    explicitModel: route.model, explicitEffort: route.effort, requestedCwd: route.cwd });
  if (!current.ok) return current;
  if (route.ownerId !== ownerId || ['runtime_agent', 'engine_family', 'trust_domain', 'cwd', 'model', 'effort', 'orchestrator_planner']
    .some(key => route[key] !== current[key])) {
    return { ok: false, action: 'pause', reason: 'locked_route_changed' };
  }
  return route;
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
