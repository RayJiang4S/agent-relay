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
}) {
  const auth = authorizePeerSend(config, {
    fromAgent,
    toAgent,
    kind,
    hop,
    maxHops,
  });
  if (!auth.ok) {
    store?.recordMetric?.('peer_rejected', 1, { agent: fromAgent });
    return { ok: false, error: auth.reason };
  }

  const envelope = createEnvelope({
    channel: `peer:${fromAgent}->${toAgent}`,
    source_type: 'agent',
    sender: {
      id: fromAgent,
      name: auth.fromCfg.name || fromAgent,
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

  const runtimeName = auth.toCfg.runtime || 'wait-queue';
  const runtime = getRuntimeAdapter(runtimeName);
  if (runtime.mode === 'push' && !forceLocal && store.getDaemonStatus().alive) {
    store.enqueue(toAgent, envelope);
    store.recordMetric?.('peer_sent', 1, { agent: fromAgent });
    store.log(
      `PEER ${fromAgent}->${toAgent} kind=${kind} hop=${hop}/${auth.effectiveMax} thread=${envelope.thread_id} delivered=queued_daemon`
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
    `PEER ${fromAgent}->${toAgent} kind=${kind} hop=${hop}/${auth.effectiveMax} thread=${envelope.thread_id} delivered=${result.delivered}`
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
