/**
 * Pure policy evaluation for human identities, peer-agent routing, mention gates, and anti-loop guards.
 */

export function authorizeHumanSender(config, userId, targetAgentId) {
  const user = config.users && config.users[String(userId)];
  if (!user) return { ok: false, reason: 'sender_not_in_allowlist' };
  const allowed = Array.isArray(user.allowed_agents) ? user.allowed_agents : [];
  if (!allowed.includes('*') && !allowed.includes(targetAgentId)) {
    return { ok: false, reason: 'agent_not_allowed_for_sender' };
  }
  return { ok: true, user };
}

export function authorizePeerSend(config, { fromAgent, toAgent, kind, hop, maxHops }) {
  const fromCfg = config.agents && config.agents[fromAgent];
  const toCfg = config.agents && config.agents[toAgent];
  if (!fromCfg) return { ok: false, reason: `unknown_source_agent:${fromAgent}` };
  if (!toCfg) return { ok: false, reason: `unknown_target_agent:${toAgent}` };
  if (fromAgent === toAgent) return { ok: false, reason: 'self_send_blocked' };

  const meshEnabled = config.defaults?.peer_mesh !== false;
  const allowList = toCfg.allow_peer_from;
  if (Array.isArray(allowList)) {
    if (!allowList.includes('*') && !allowList.includes(fromAgent)) {
      return { ok: false, reason: `peer_denied:${fromAgent}->${toAgent}` };
    }
  } else if (!meshEnabled) {
    return { ok: false, reason: 'peer_mesh_disabled' };
  }

  if (!Number.isInteger(hop) || hop < 0) {
    return { ok: false, reason: `invalid_hop:${hop}` };
  }
  if (maxHops !== undefined && maxHops !== 0 && (!Number.isInteger(maxHops) || maxHops < 1)) {
    return { ok: false, reason: `invalid_max_hops:${maxHops}` };
  }

  const effectiveMax = Number.isInteger(maxHops) && maxHops > 0
    ? maxHops
    : Number(config.defaults?.max_hops ?? 3);

  if (hop >= effectiveMax && kind === 'request') {
    return {
      ok: false,
      reason: `max_hops_exceeded:${hop}/${effectiveMax}`,
    };
  }
  if (hop > effectiveMax) {
    return {
      ok: false,
      reason: `max_hops_exceeded:${hop}/${effectiveMax}`,
    };
  }

  return { ok: true, fromCfg, toCfg, effectiveMax };
}

const DISCORD_VOICE_MESSAGE_FLAG = 1 << 13; // 8192
const AUDIO_EXT_RE = /\.(ogg|opus|mp3|wav|m4a|aac|flac|webm)$/i;

export function isAudioAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  if (typeof att.content_type === 'string' && att.content_type.toLowerCase().startsWith('audio/')) {
    return true;
  }
  if (typeof att.filename === 'string' && AUDIO_EXT_RE.test(att.filename)) {
    return true;
  }
  return false;
}

export function isVoiceMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if ((Number(msg.flags || 0) & DISCORD_VOICE_MESSAGE_FLAG) !== 0) return true;
  if (Array.isArray(msg.attachments) && msg.attachments.some(isAudioAttachment)) return true;
  return false;
}

export function shouldAcceptChannelMessage(msg, channelCfg, botUserId) {
  if (!channelCfg || !channelCfg.require_mention) return true;
  if (channelCfg.allow_voice_without_mention && isVoiceMessage(msg)) return true;
  if (!botUserId) return false;
  const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  if (mentions.some((m) => m && String(m.id) === String(botUserId))) return true;
  const refAuthorId = msg.referenced_message?.author?.id;
  if (refAuthorId && String(refAuthorId) === String(botUserId)) return true;
  return false;
}
