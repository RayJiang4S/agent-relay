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
  hop = 0,
  maxHops = 0,
  attachments = [],
  meta = {},
  forceLocal = false,
  queuePush = false,
}) {
  const env = process.env;
  const context = { config, store, callerActor: env.AGENT_RELAY_ACTOR, callerOwner: env.AGENT_RELAY_OWNER };
  const from = resolveActor(fromAgent || env.AGENT_RELAY_ACTOR, context);
  const reject = error => {
    store?.recordMetric?.('peer_rejected', 1, { agent: from.actor || fromAgent });
    return { ok: false, error };
  };
  if (!from.ok) return reject(from.reason);
  const inContext = from.actor === env.AGENT_RELAY_ACTOR?.trim();
  const to = resolveActor(toAgent, {
    config, store, callerActor: from.actor, callerOwner: inContext ? env.AGENT_RELAY_OWNER : '',
  });
  if (!to.ok) return reject(to.reason);
  if (!to.clone && threadId && store.findCloneByThread?.(threadId, { runtimeAgent: to.agentId })) {
    return reject('clone_requires_owner_prefix:' + threadId);
  }
  const auth = authorizePeerSend(config, { from, to, kind, hop, maxHops });
  if (!auth.ok) return reject(auth.reason);

  fromAgent = from.actor;
  toAgent = to.agentId;
  meta = { ...meta };
  if (to.clone) {
    if (!from.clone && threadId) meta.reply_thread_id = threadId;
    threadId = to.clone.thread_id;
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
  if (runtime.mode === 'push' && !forceLocal && (queuePush || store.getDaemonStatus().alive)) {
    await store.queueClone?.(envelope.thread_id, toAgent);
    store.enqueue(toAgent, envelope);
    store.recordMetric?.('peer_sent', 1, { agent: fromAgent });
    store.log(
      `PEER ${fromAgent}->${to.actor} kind=${kind} hop=${hop}/${auth.effectiveMax} thread=${envelope.thread_id} delivered=queued_daemon`
    );
    return {
      ok: true,
      id: envelope.id,
      thread_id: envelope.thread_id,
      hop: envelope.hop,
      max_hops: envelope.max_hops,
      delivered: 'queued_daemon',
      listener_mode: runtime.getStatus(toAgent, auth.toCfg, store).mode,
    };
  }
  const result = await runtime.deliver(toAgent, auth.toCfg, envelope, store, { awaitCompletion: true });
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
