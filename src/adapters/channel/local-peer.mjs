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
}) {
  const auth = authorizePeerSend(config, {
    fromAgent,
    toAgent,
    kind,
    hop,
    maxHops,
  });
  if (!auth.ok) {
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
  });

  const runtimeName = auth.toCfg.runtime || 'wait-queue';
  const runtime = getRuntimeAdapter(runtimeName);
  const result = await runtime.deliver(toAgent, auth.toCfg, envelope, store, { awaitCompletion: true });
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
