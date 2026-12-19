import { MAIN_SESSION_KEY } from '../../core/session-routing.mjs';
import { resolveActor } from '../../core/clones.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { authorizePeerSend } from '../../core/policy.mjs';
import { getRuntimeAdapter } from '../runtime/registry.mjs';

export async function sendPeerMessage({
  config,
  store,
  fromAgent,
  toAgent,
  kind = 'request',
  body = '',
  threadId = '',
  replyTo = '',
  hop = 0,
  maxHops = 0,
  attachments = [],
  meta = {},
  forceLocal = false,
  queuePush = false,
  slaSec = Number(config.watchdog?.default_request_sla_sec ?? 900),
}) {
  const env = process.env;
  const context = { config, store, callerActor: env.AGENT_RELAY_ACTOR, callerOwner: env.AGENT_RELAY_OWNER };
  const from = resolveActor(fromAgent || env.AGENT_RELAY_ACTOR, context);
  const recordFlow = (delivered, target = toAgent, thread = threadId) => {
    try {
      store?.recordPeerFlow?.({
        from: from.actor || fromAgent || env.AGENT_RELAY_ACTOR || '', to: target || '',
        kind, thread_id: thread, delivered, summary: body,
      });
    } catch { /* Cache failures must never change delivery outcomes. */ }
  };
  const reject = error => {
    recordFlow('rejected:' + error);
    store?.recordMetric?.('peer_rejected', 1, { agent: from.actor || fromAgent });
    return { ok: false, error };
  };
  if (!from.ok) return reject(from.reason);
  const inContext = from.actor === env.AGENT_RELAY_ACTOR?.trim();
  if (env.AGENT_RELAY_ACTOR?.trim() && !inContext) return reject('actor_mismatch');
  const to = resolveActor(toAgent, {
    config, store, callerActor: from.actor, callerOwner: inContext ? env.AGENT_RELAY_OWNER : '',
  });
  if (!to.ok) return reject(to.reason);
  if (!to.clone && String(threadId).trim() === MAIN_SESSION_KEY) return reject('reserved_thread_id');
  if (!to.clone && threadId && store.findCloneByThread?.(threadId, { runtimeAgent: to.agentId })) {
    return reject('clone_requires_owner_prefix:' + threadId);
  }
  const auth = authorizePeerSend(config, { from, to, kind, hop, maxHops });
  if (!auth.ok) return reject(auth.reason);

  fromAgent = from.actor;
  toAgent = to.agentId;
  meta = { ...meta };
  delete meta.surface_discord;
  delete meta.session_key;
  delete meta.from_actor;
  delete meta.from_owner;
  const replyToId = String(replyTo || meta.reply_to || '').trim();
  if (replyToId) meta.reply_to = replyToId;
  else delete meta.reply_to;
  const senderOwner = from.clone && config.agents[from.clone.owner];
  meta.from_trust_domain = from.clone?.trust_domain || senderOwner?.trust_domain || auth.fromCfg.trust_domain || '';
  if (from.clone && [from.clone, senderOwner, auth.fromCfg].some(cfg =>
    cfg?.trust_domain && cfg.trust_domain !== 'personal')) meta.isolate_session = true;
  const originalThread = threadId;
  if (to.clone) {
    if (!from.clone && threadId) meta.reply_thread_id = threadId;
    threadId = to.clone.thread_id;
    meta.session_key = threadId;
    meta.to_actor = to.actor;
    meta.to_owner = to.clone.owner;
    if (to.clone.cwd && meta.runtime_overrides?.cwd === undefined) {
      meta.runtime_overrides = { ...meta.runtime_overrides, cwd: to.clone.cwd };
    }
  }
  if (from.clone || (inContext && env.AGENT_RELAY_INBOUND_THREAD)) {
    meta.from_actor = from.actor;
    meta.from_owner = from.clone?.owner || '';
    meta.reply_to_agent = from.agentId;
    meta.reply_thread_id = from.clone?.thread_id || env.AGENT_RELAY_INBOUND_THREAD || '';
  }

  const envelope = createEnvelope({
    channel: `peer:${fromAgent}->${to.actor}`,
    source_type: 'agent',
    sender: {
      id: fromAgent,
      name: from.clone?.name || auth.fromCfg.name || fromAgent,
      role: 'agent',
      ...(auth.fromCfg.project ? { project: auth.fromCfg.project } : {}),
    },
    target: toAgent,
    kind,
    thread_id: threadId,
    hop,
    max_hops: auth.effectiveMax,
    content: body,
    attachments,
    meta,
  });

  // A static caller on the same engine needs its own return thread.
  if (to.clone && !meta.reply_thread_id && from.agentId === to.agentId) {
    envelope.meta.reply_thread_id = envelope.id;
  }
  const runtimeName = auth.toCfg.runtime || 'wait-queue';
  const runtime = getRuntimeAdapter(runtimeName);
  const callback = {
    reqId: replyToId,
    threadId: originalThread || envelope.thread_id,
    fromActor: from.actor,
    toActor: to.actor,
    kind,
    now: Date.now(),
  };
  let surface = null;
  if (to.clone && kind !== 'notify') {
    surface = store.claimSlaSurface?.(callback);
    if (surface) envelope.meta.surface_discord = surface;
  }
  store.resolveSla?.({ ...callback, reqId: callback.reqId || surface?.req_id || '' })
    ?? (kind === 'reply' && store.resolveSlaByThread?.(envelope.thread_id));
  const queued = runtime.mode === 'push' && !forceLocal && (queuePush || store.getDaemonStatus().alive);
  if (queued) await store.queueClone?.(envelope.thread_id, toAgent);
  const track = kind === 'request' && slaSec > 0 && Number.isSafeInteger(slaSec);
  // Publish before enqueue so a fast reply cannot race registration.
  if (track) {
    const now = Date.now();
    store.recordSlaRequest({
      id: envelope.id,
      thread_id: to.clone && !from.clone && from.agentId === to.agentId
        ? envelope.meta.reply_thread_id : envelope.thread_id,
      from_actor: from.actor, from_agent: from.agentId, to_actor: to.actor, to_agent: to.agentId,
      to_runtime_mode: runtime.mode, created_at: now, expires_at: now + slaSec * 1000,
      sla_sec: slaSec, alerted_at: 0,
      ...(from.clone?.channel_id && String(from.clone.thread_id || '').startsWith('discord:thread:') ? {
        origin_channel_id: String(from.clone.channel_id),
        origin_bot_agent: String(from.clone.owner || from.clone.parent_agent || from.agentId),
        unreported: true,
      } : {}),
    });
  }
  let result;
  try {
    if (queued) {
      store.enqueue(toAgent, envelope);
      result = { delivered: 'queued_daemon', status: runtime.getStatus(toAgent, auth.toCfg, store) };
    } else {
      result = await runtime.deliver(toAgent, auth.toCfg, envelope, store, { awaitCompletion: true, config });
    }
  } catch (err) {
    recordFlow('error:' + String(err?.message || err), to.actor, envelope.thread_id);
    if (track) store.updateSlaRequests(entries => entries.filter(e => e.id !== envelope.id));
    throw err;
  }
  recordFlow(result.delivered, to.actor, envelope.thread_id);
  store.recordMetric?.('peer_sent', 1, { agent: fromAgent });
  store.log(
    `PEER ${fromAgent}->${to.actor} kind=${kind} hop=${hop}/${auth.effectiveMax} thread=${envelope.thread_id} delivered=${result.delivered}`
  );
  return {
    ok: true,
    id: envelope.id,
    thread_id: envelope.thread_id,
    hop: envelope.hop,
    max_hops: envelope.max_hops,
    delivered: result.delivered,
    listener_mode: result.status.mode,
  };
}
