import crypto from 'node:crypto';

export const ENVELOPE_VERSION = 1;
export const VALID_SOURCE_TYPES = new Set(['human', 'agent', 'system']);
export const VALID_KINDS = new Set(['message', 'request', 'reply', 'notify']);

export function createEnvelope({
  channel,
  source_type = 'human',
  sender,
  target,
  kind = 'message',
  thread_id = '',
  hop = 0,
  max_hops = 3,
  msg_id = '',
  reply_to = '-',
  content = '',
  attachments = [],
  meta = {},
}) {
  if (!channel || typeof channel !== 'string') {
    throw new Error('envelope requires a non-empty channel');
  }
  if (!target || typeof target !== 'string') {
    throw new Error('envelope requires a non-empty target agent id');
  }
  if (!VALID_SOURCE_TYPES.has(source_type)) {
    throw new Error(`invalid source_type: ${source_type}`);
  }
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`invalid kind: ${kind}`);
  }
  const safeSender = {
    id: String((sender && sender.id) || 'unknown'),
    name: String((sender && sender.name) || 'unknown'),
    role: String((sender && sender.role) || 'user'),
  };
  if (sender && sender.soft_hint) {
    safeSender.soft_hint = String(sender.soft_hint);
  }
  if (sender && sender.project) {
    safeSender.project = String(sender.project);
  }
  const id = msg_id ? String(msg_id) : `rel_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const resolvedThread = thread_id ? String(thread_id) : id;

  return {
    version: ENVELOPE_VERSION,
    id,
    ts: new Date().toISOString(),
    channel: String(channel),
    source_type,
    sender: safeSender,
    target: String(target),
    kind,
    thread_id: resolvedThread,
    hop: Number.isInteger(hop) && hop >= 0 ? hop : 0,
    max_hops: Number.isInteger(max_hops) && max_hops > 0 ? max_hops : 3,
    reply_to: reply_to ? String(reply_to) : '-',
    content: String(content || '').trim(),
    attachments: Array.isArray(attachments) ? attachments.map(String).filter(Boolean) : [],
    meta: meta && typeof meta === 'object' ? meta : {},
  };
}

/**
 * Normalize legacy queue items (e.g. from pre-v0.1 discord-bridge) into Envelope v1.
 */
export function normalizeEnvelope(raw) {
  if (!raw || typeof raw !== 'object') {
    return createEnvelope({
      channel: 'unknown',
      sender: { id: '-', name: 'unknown', role: 'user' },
      target: 'unknown',
      content: String(raw || ''),
    });
  }
  if (raw.version === ENVELOPE_VERSION && raw.sender && raw.target) {
    return raw;
  }
  return createEnvelope({
    channel: raw.channel || 'unknown',
    source_type: raw.source_type || 'human',
    sender: {
      id: raw.from_uid || '-',
      name: raw.from_name || 'unknown',
      role: raw.from_role || 'user',
      soft_hint: raw.soft_hint,
    },
    target: raw.owner || raw.target || 'unknown',
    kind: raw.kind || 'message',
    thread_id: raw.thread_id || raw.msg_id || '',
    hop: Number(raw.hop || 0),
    max_hops: Number(raw.max_hops || 3),
    msg_id: raw.msg_id || raw.id || '',
    reply_to: raw.reply_to || '-',
    content: raw.content || '',
    attachments: raw.attachments || [],
  });
}

/**
 * Format one or more envelopes into ultra-compact OpenClaw/Hermes-style inbound text.
 * - Consecutive/batched messages from the SAME (channel, sender.id, kind) merge cleanly.
 * - Messages from DIFFERENT senders or channels stay strictly separated with independent IDs.
 */
export function formatInboundBatch(rawItems) {
  const items = rawItems.map(normalizeEnvelope);
  const groups = [];
  const byKey = new Map();

  for (const env of items) {
    const groupKey = env.source_type === 'agent'
      ? `${env.channel}::${env.source_type}::${env.sender.id}::${env.kind}::${env.thread_id}`
      : `${env.channel}::${env.source_type}::${env.sender.id}::${env.kind}::${env.meta?.discord_channel_id || ''}`;
    if (byKey.has(groupKey)) {
      byKey.get(groupKey).push(env);
    } else {
      const bucket = [env];
      byKey.set(groupKey, bucket);
      groups.push(bucket);
    }
  }

  const blocks = groups.map((bucket) => {
    const last = bucket[bucket.length - 1];
    const allAttachments = bucket.flatMap((e) => e.attachments || []);
    const replyTo = bucket.map((e) => e.reply_to).find((r) => r && r !== '-') || '-';
    const replyCtx = bucket.map((e) => e.meta?.reply_to_ctx).find(Boolean) || '';
    const quotes = [];
    const useBlocks = bucket.some(({ meta }) => meta?.reply_to_full ||
      meta?.reply_to_ctx?.length > 80 || meta?.reply_to_ctx?.includes('\n'));
    for (const { meta, reply_to } of bucket) {
      const text = meta?.reply_to_full || (useBlocks && meta?.reply_to_ctx);
      if (!text) continue;
      const author = String(meta.reply_to_author || '').replace(/[\r\n|]+/g, ' ').trim();
      quotes.push(`[QUOTED_REPLY msg_id=${reply_to || '-'}${author ? ' from=' + author : ''}]\n${text}\n[/QUOTED_REPLY]`);
    }
    const replyCtxTag = !quotes.length && replyCtx ? ` | reply_ctx=${replyCtx}` : '';
    const mergedTag = bucket.length > 1 ? ` | merged=${bucket.length}` : '';
    const hintTag = last.sender.soft_hint ? ` | hint=${last.sender.soft_hint}` : '';
    const voiceEnv = [...bucket].reverse().find((e) => e.meta?.input_mode === 'voice');
    const inputModeTag = voiceEnv
      ? ` | input_mode=voice${voiceEnv.meta?.voice_duration_secs ? `(${voiceEnv.meta.voice_duration_secs}s)` : ''}`
      : '';
    const channelIdTag = last.meta?.discord_channel_id ? ` | ch_id=${last.meta.discord_channel_id}` : '';

    let header;
    if (last.source_type === 'agent') {
      const replyGuidance =
        last.kind === 'request' && last.hop < last.max_hops
          ? ` | reply_cmd=agent-relay send --from ${last.meta?.to_actor || last.target} --to ${last.meta?.from_actor || last.sender.id} --kind reply --thread ${last.meta?.reply_thread_id || last.thread_id} --reply-to ${last.id} --hop ${last.hop + 1}`
          : ' | no_reply_needed';
      const projTag = last.sender.project ? `, project=${last.sender.project}` : '';
      header =
        `[INBOUND_PEER | channel=${last.channel} | from=${last.sender.name} (agent:${last.meta?.from_actor || last.sender.id}${projTag}) | kind=${last.kind} | thread=${last.thread_id} | req_id=${last.id} | hop=${last.hop}/${last.max_hops}${mergedTag}${replyGuidance}]`;
    } else {
      header =
        `[INBOUND | channel=${last.channel} | from=${last.sender.name} (${last.sender.role}, uid=${last.sender.id}) | msg_id=${last.id} | reply_to=${replyTo}${replyCtxTag}${channelIdTag}${inputModeTag}${mergedTag}${hintTag}]`;
    }

    const bodyLines = bucket.map((e) => (e.content || '').trim()).filter(Boolean);
    const lines = [header, ...quotes, bodyLines.join('\n') || '(no text)'];
    if (allAttachments.length > 0) {
      lines.push(`attachments: ${allAttachments.join(', ')}`);
    }
    return lines.join('\n');
  });

  if (blocks.length > 1) {
    return (
      `[MULTI_SENDER_BATCH | count=${blocks.length} | rule=handle_and_reply_each_block_independently]\n` +
      blocks.join('\n---\n')
    );
  }
  return blocks[0] || '';
}
