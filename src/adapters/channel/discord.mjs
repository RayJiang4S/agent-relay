import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../core/config.mjs';
import { createEnvelope } from '../../core/envelope.mjs';
import { authorizeHumanSender, isAudioAttachment, isVoiceMessage, shouldAcceptChannelMessage } from '../../core/policy.mjs';
import { resolveSecret } from '../../core/secrets.mjs';
import { ChannelAdapter } from '../interfaces.mjs';
import { DualTierVoiceRouter } from '../voice/router.mjs';
import { handleDiscordInteraction, syncGuildCommands } from './discord-interactions.mjs';

const DISCORD_API = 'https://discord.com/api/v10';
const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
const DISCORD_VOICE_FLAG = 1 << 13; // 8192
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);
const USER_AGENT = 'AgentRelay/0.1';
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

// 64-bit Discord permission & application flags (BigInt required because SEND_VOICE_MESSAGES exceeds 32 bits)
export const DISCORD_APP_FLAG_MESSAGE_CONTENT = 1 << 18;
export const DISCORD_APP_FLAG_MESSAGE_CONTENT_LIMITED = 1 << 19;
export const DISCORD_PERM_ADMIN = 1n << 3n;
export const DISCORD_PERM_VIEW_CHANNEL = 1n << 10n;
export const DISCORD_PERM_SEND_VOICE = 1n << 46n;
export const DISCORD_REQUIRED_TEXT_PERMS = {
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  ATTACH_FILES: 1n << 15n,
  EMBED_LINKS: 1n << 14n,
  ADD_REACTIONS: 1n << 6n,
};
export const DISCORD_PERM_MEMBER_DEFAULT =
  DISCORD_REQUIRED_TEXT_PERMS.ADD_REACTIONS |
  DISCORD_REQUIRED_TEXT_PERMS.VIEW_CHANNEL |
  DISCORD_REQUIRED_TEXT_PERMS.SEND_MESSAGES |
  DISCORD_REQUIRED_TEXT_PERMS.EMBED_LINKS |
  DISCORD_REQUIRED_TEXT_PERMS.ATTACH_FILES |
  DISCORD_REQUIRED_TEXT_PERMS.READ_MESSAGE_HISTORY |
  DISCORD_PERM_SEND_VOICE;

/**
 * Compute effective 64-bit BigInt channel permissions for a bot member following Discord's overwrite precedence.
 */
export function computeChannelPermissions({ guildId, botUserId = '', botRoleIds = [], guildRoles = [], overwrites = [] }) {
  const gid = String(guildId || '').trim();
  const uid = String(botUserId || '').trim();
  const rolePerms = new Map();
  for (const r of guildRoles || []) {
    if (r && r.id !== undefined) {
      rolePerms.set(String(r.id), BigInt(r.permissions || '0'));
    }
  }

  let base = rolePerms.get(gid) ?? 0n;
  const botRoleSet = new Set((botRoleIds || []).map((id) => String(id)));
  for (const rid of botRoleSet) {
    base |= rolePerms.get(rid) ?? 0n;
  }
  if ((base & DISCORD_PERM_ADMIN) === DISCORD_PERM_ADMIN) {
    return ~0n;
  }

  let perms = base;
  const owList = Array.isArray(overwrites) ? overwrites : [];
  const everyoneOw = owList.find((o) => String(o?.id) === gid);
  if (everyoneOw) {
    perms = (perms & ~BigInt(everyoneOw.deny || '0')) | BigInt(everyoneOw.allow || '0');
  }

  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const ow of owList) {
    if (Number(ow?.type) === 0 && botRoleSet.has(String(ow?.id)) && String(ow?.id) !== gid) {
      roleDeny |= BigInt(ow.deny || '0');
      roleAllow |= BigInt(ow.allow || '0');
    }
  }
  perms = (perms & ~roleDeny) | roleAllow;

  if (uid) {
    const memberOw = owList.find((o) => Number(o?.type) === 1 && String(o?.id) === uid);
    if (memberOw) {
      perms = (perms & ~BigInt(memberOw.deny || '0')) | BigInt(memberOw.allow || '0');
    }
  }
  return perms;
}

export function missingChannelPermissions(effectiveBits, { checkVoice = true } = {}) {
  const bits = BigInt(effectiveBits ?? 0n);
  const missingRequired = [];
  for (const [name, mask] of Object.entries(DISCORD_REQUIRED_TEXT_PERMS)) {
    if ((bits & mask) !== mask) missingRequired.push(name);
  }
  const missingVoice = checkVoice ? (bits & DISCORD_PERM_SEND_VOICE) !== DISCORD_PERM_SEND_VOICE : false;
  return { missingRequired, missingVoice };
}

/**
 * Build Discord permission_overwrites for a private channel:
 * denies @everyone VIEW_CHANNEL while granting allowRoles, allowUsers, and the bot user
 * standard messaging + attachment + reaction + native voice-message permissions.
 */
export function buildPrivateChannelOverwrites({ guildId, botUserId = '', allowUsers = [], allowRoles = [] }) {
  if (!guildId) throw new Error('buildPrivateChannelOverwrites requires guildId');
  const gid = String(guildId).trim();
  const memberAllow = String(DISCORD_PERM_MEMBER_DEFAULT);
  const overwrites = [
    {
      id: gid,
      type: 0,
      allow: '0',
      deny: String(DISCORD_PERM_VIEW_CHANNEL),
    },
  ];

  const seenRoles = new Set([gid]);
  for (const rawRole of allowRoles || []) {
    const roleId = String(rawRole || '').trim();
    if (!roleId || seenRoles.has(roleId)) continue;
    seenRoles.add(roleId);
    overwrites.push({
      id: roleId,
      type: 0,
      allow: memberAllow,
      deny: '0',
    });
  }

  const seenUsers = new Set();
  const candidates = [...(allowUsers || [])];
  if (botUserId) candidates.push(botUserId);
  for (const rawUser of candidates) {
    const userId = String(rawUser || '').trim();
    if (!userId || seenUsers.has(userId)) continue;
    seenUsers.add(userId);
    overwrites.push({
      id: userId,
      type: 1,
      allow: memberAllow,
      deny: '0',
    });
  }

  return overwrites;
}

function resolveBotToken(config, { tokenRef = '', agent = '' } = {}) {
  if (tokenRef) return resolveSecret(tokenRef);
  const binding = resolveDiscordBinding(config, agent, '');
  const ref = binding?.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';
  if (!ref) {
    throw new Error('No Discord bot token configured (pass --token-ref or configure channels.discord.bindings)');
  }
  return resolveSecret(ref);
}

function formatDiscordHttpError(err, action) {
  const msg = String(err?.message || err);
  if (msg.includes('(403)')) {
    if (String(action).includes('thread')) {
      return new Error(
        `Discord returned 403 Forbidden during ${action}. Ensure the Bot role has "Create Public/Private Threads" and "Send Messages in Threads" in the target channel, then retry. Raw error: ${msg}`
      );
    }
    return new Error(
      `Discord returned 403 Forbidden during ${action}. Ensure the Bot role has "Manage Channels" and "Manage Permissions" in the target guild/category, then retry. Raw error: ${msg}`
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

export async function discordRestJson(method, endpoint, token, body, apiBase = DISCORD_API) {
  const res = await discordRest(method, endpoint, token, body, 3, apiBase);
  if (!res.ok) {
    throw new Error(`Discord ${method} ${endpoint} failed (${res.status}): ${String(res.raw || '').slice(0, 300)}`);
  }
  return res.data;
}

/**
 * Resolve explicit user IDs or config.users aliases (key, name, or role) to Discord user IDs.
 */
export function resolveMentionUserIds(config, rawMentions = []) {
  const items = Array.isArray(rawMentions) ? rawMentions : [rawMentions];
  const users = config?.users && typeof config.users === 'object' ? config.users : {};
  const entries = Object.entries(users);
  const resolved = [];
  const seen = new Set();

  const pushId = (id) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    resolved.push(clean);
  };

  for (const rawItem of items) {
    for (const token of String(rawItem || '').split(',')) {
      const q = token.trim();
      if (!q) continue;
      if (/^\d+$/.test(q)) {
        pushId(q);
        continue;
      }
      const direct = users[q];
      if (direct && typeof direct === 'object') {
        pushId(direct.discord_id ? String(direct.discord_id) : q);
        continue;
      }
      const lower = q.toLowerCase();
      let matchedAny = false;
      for (const [key, u] of entries) {
        if (!u || typeof u !== 'object') continue;
        const nameMatch = String(u.name || '').trim().toLowerCase() === lower;
        const roleMatch = String(u.role || '').trim().toLowerCase() === lower;
        if (nameMatch || roleMatch) {
          matchedAny = true;
          pushId(u.discord_id ? String(u.discord_id) : key);
        }
      }
      if (!matchedAny) pushId(q);
    }
  }

  return resolved;
}

function prependMentions(text, mentionIds) {
  if (!Array.isArray(mentionIds) || mentionIds.length === 0) return text;
  const source = String(text || '');
  const missing = mentionIds.filter((id) => !source.includes(`<@${id}>`));
  if (missing.length === 0) return source;
  const prefix = missing.map((id) => `<@${id}>`).join(' ');
  return source ? `${prefix}\n${source}` : prefix;
}
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_TIMEOUT_MS = 20_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(resp, attempt) {
  if (resp?.status === 429) {
    const raw = resp.headers?.get?.('retry-after');
    const sec = Number.parseFloat(raw || '');
    if (Number.isFinite(sec) && sec > 0) {
      return Math.max(500, Math.min(15_000, Math.ceil(sec * 1000)));
    }
  }
  return 1200 * attempt;
}

function safeFilename(name) {
  return (
    String(name || 'file.bin')
      .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_')
      .replace(/^[._]+|[._]+$/g, '') || 'file.bin'
  );
}

export function splitPlainChunks(text, limit = 1900) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut < Math.floor(limit / 2)) cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit / 2)) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function discordRest(method, endpoint, token, body, maxAttempts = 3, apiBase = DISCORD_API) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const headers = {
        Authorization: `Bot ${token}`,
        Connection: 'close',
        'User-Agent': USER_AGENT,
      };
      let payload;
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const resp = await fetch(`${apiBase}${endpoint}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (RETRYABLE_HTTP.has(resp.status) && attempt < maxAttempts) {
        await sleep(retryDelayMs(resp, attempt));
        continue;
      }
      const text = await resp.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch {}
      return { status: resp.status, ok: resp.ok, data, raw: text };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts) {
        await sleep(1200 * attempt);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

async function putBinaryWithRetry(url, buffer, contentType, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const resp = await fetch(url, {
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
          Connection: 'close',
          'User-Agent': USER_AGENT,
        },
        body: buffer,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (RETRYABLE_HTTP.has(resp.status) && attempt < maxAttempts) {
        await sleep(retryDelayMs(resp, attempt));
        continue;
      }
      const raw = await resp.text();
      return { status: resp.status, ok: resp.ok, raw };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts) {
        await sleep(1200 * attempt);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

export async function cleanupThreadState({ store, threadId, reason = 'thread_closed' } = {}) {
  const tid = String(threadId || '').trim();
  if (!tid || !store) return { unboundAgents: [], prunedSessions: [] };
  const unbound =
    typeof store.removeDynamicBindings === 'function'
      ? await store.removeDynamicBindings({ channelId: tid })
      : { removed: [] };
  const unboundAgents = unbound.removed.map((r) => r.agent);
  const prunedSessions =
    typeof store.pruneThreadSessions === 'function'
      ? store.pruneThreadSessions({ threadId: tid })
      : [];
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

export function extractReplyContext(msg, maxChars = 60) {
  const ref = msg?.referenced_message;
  if (!ref || typeof ref !== 'object') return '';
  const author = String(ref.author?.global_name || ref.author?.username || '').replace(/[\r\n|]+/g, ' ').trim();
  let snippet = String(ref.content || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
  const strippedMentions = snippet.replace(/<@!?\d+>|<@&\d+>|<#\d+>/g, '').trim();
  const embedSummary = Array.isArray(ref.embeds) && ref.embeds.length > 0
    ? [ref.embeds[0]?.title, ref.embeds[0]?.description]
        .filter((s) => typeof s === 'string' && s.trim())
        .map((s) => s.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim())
        .join(' — ')
    : '';
  if ((!snippet || !strippedMentions) && embedSummary) {
    snippet = embedSummary;
  } else if ((!snippet || !strippedMentions) && Array.isArray(ref.attachments) && ref.attachments.length > 0) {
    snippet = `[${ref.attachments.length} attachment${ref.attachments.length > 1 ? 's' : ''}]`;
  }
  if (!snippet) return '';
  if (snippet.length > maxChars) {
    snippet = `${snippet.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return author ? `${author}:"${snippet}"` : `"${snippet}"`;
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

async function discordRestMultipart(method, endpoint, token, payloadObj, filePaths, maxAttempts = 3, apiBase = DISCORD_API) {
  const fileEntries = [];
  for (let i = 0; i < filePaths.length; i++) {
    const filePath = path.resolve(String(filePaths[i]));
    if (!fs.existsSync(filePath)) {
      throw new Error(`attachment not found: ${filePath}`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`attachment is not a file: ${filePath}`);
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes: ${filePath}`);
    }
    fileEntries.push({
      id: i,
      filename: safeFilename(path.basename(filePath)),
      buf: fs.readFileSync(filePath),
    });
  }

  const finalPayload = {
    ...payloadObj,
    attachments: fileEntries.map((f) => ({ id: f.id, filename: f.filename })),
  };

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(finalPayload));
      for (const f of fileEntries) {
        form.append(`files[${f.id}]`, new Blob([f.buf]), f.filename);
      }
      const resp = await fetch(`${apiBase}${endpoint}`, {
        method,
        headers: {
          Authorization: `Bot ${token}`,
          Connection: 'close',
          'User-Agent': USER_AGENT,
        },
        body: form,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (RETRYABLE_HTTP.has(resp.status) && attempt < maxAttempts) {
        await sleep(retryDelayMs(resp, attempt));
        continue;
      }
      const text = await resp.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch {}
      return { status: resp.status, ok: resp.ok, data, raw: text };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts) {
        await sleep(1200 * attempt);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

async function downloadAttachments(attachmentDir, channelId, messageId, attachments, store = null) {
  const saved = [];
  if (!Array.isArray(attachments) || attachments.length === 0) return saved;
  const dir = path.join(attachmentDir, String(channelId));
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    if (!att || !att.url) continue;
    if (Number.isFinite(Number(att.size)) && Number(att.size) > MAX_ATTACHMENT_BYTES) {
      store?.log(`DISCORD_ATTACHMENT_SKIP channel=${channelId} msg_id=${messageId} file=${att.filename || i} size=${att.size}`);
      continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ATTACHMENT_TIMEOUT_MS);
    try {
      const resp = await fetch(att.url, {
        headers: { 'User-Agent': USER_AGENT, Connection: 'close' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) {
        store?.log(`DISCORD_ATTACHMENT_ERR channel=${channelId} msg_id=${messageId} file=${att.filename || i} http=${resp.status}`);
        continue;
      }
      const lenHeader = Number(resp.headers?.get?.('content-length') || 0);
      if (Number.isFinite(lenHeader) && lenHeader > MAX_ATTACHMENT_BYTES) {
        store?.log(`DISCORD_ATTACHMENT_SKIP channel=${channelId} msg_id=${messageId} file=${att.filename || i} content_length=${lenHeader}`);
        continue;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
        store?.log(`DISCORD_ATTACHMENT_SKIP channel=${channelId} msg_id=${messageId} file=${att.filename || i} bytes=${buf.byteLength}`);
        continue;
      }
      const dest = path.join(dir, `${messageId}_${i}_${safeFilename(att.filename)}`);
      fs.writeFileSync(dest, buf);
      saved.push(dest);
    } catch (err) {
      clearTimeout(timer);
      store?.log(`DISCORD_ATTACHMENT_ERR channel=${channelId} msg_id=${messageId} file=${att.filename || i} ${err?.message || err}`);
    }
  }
  return saved;
}

export class DiscordChannelAdapter extends ChannelAdapter {
  constructor() {
    super('discord');
    this._stopFns = [];
  }

  async start({ config, store, deliver }) {
    const discordCfg = config.channels?.discord;
    if (!discordCfg || !discordCfg.enabled) return;

    const groups = groupBindingsByToken(discordCfg.bindings);
    for (const group of groups) {
      this._startTokenGroup(group, config, store, deliver);
    }
  }

  stop() {
    for (const fn of this._stopFns) {
      try { fn(); } catch {}
    }
    this._stopFns = [];
  }

  _startTokenGroup(group, initConfig, store, deliver) {
    const { token, tokenRefs, bindings } = group;
    const groupTags = bindings.map((b) => `${b.agent}:${b.channel_id}`).join(',');
    const channelLabels = bindings.map((b) => `${b.label || `discord:#${b.agent}`}(${b.channel_id})`);

    let ws = null;
    let hb = null;
    let hbInitTimer = null;
    let reconnectTimer = null;
    let stopped = false;
    let seq = null;
    let sessionId = null;
    let resumeGatewayUrl = null;
    let awaitingAck = false;
    let botUserId = null;
    let retryMs = 2000;
    const threadParentCache = new Map();
    const unknownChannelNegativeCache = new Map();

    const stopHb = () => {
      if (hbInitTimer) {
        clearTimeout(hbInitTimer);
        hbInitTimer = null;
      }
      if (hb) {
        clearInterval(hb);
        hb = null;
      }
    };

    this._stopFns.push(() => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      stopHb();
      if (ws) {
        try { ws.close(); } catch {}
      }
    });

    const connect = () => {
      if (stopped) return;
      const wsUrl = sessionId && resumeGatewayUrl ? resumeGatewayUrl : GATEWAY_URL;
      ws = new WebSocket(wsUrl);

      ws.addEventListener('message', async (event) => {
        try {
          let payload;
          try { payload = JSON.parse(String(event.data)); } catch { return; }
          if (payload.s !== null && payload.s !== undefined) seq = payload.s;

          if (payload.op === 10) {
            const interval = payload.d?.heartbeat_interval || 41250;
            stopHb();
            awaitingAck = false;
            const sendBeat = () => {
              if (!ws || ws.readyState !== WebSocket.OPEN) return;
              if (awaitingAck) {
                store.log(`DISCORD_ZOMBIE_HEARTBEAT bindings=[${groupTags}] closing_ws`);
                stopHb();
                try { ws.close(4000); } catch {}
                return;
              }
              awaitingAck = true;
              ws.send(JSON.stringify({ op: 1, d: seq }));
            };
            const jitterMs = Math.max(1000, Math.floor(interval * (0.2 + 0.6 * Math.random())));
            hbInitTimer = setTimeout(() => {
              hbInitTimer = null;
              sendBeat();
              hb = setInterval(sendBeat, interval);
            }, jitterMs);
            if (sessionId && seq !== null) {
              ws.send(JSON.stringify({
                op: 6,
                d: { token, session_id: sessionId, seq },
              }));
            } else {
              ws.send(JSON.stringify({
                op: 2,
                d: {
                  token,
                  intents: INTENTS,
                  properties: { os: process.platform, browser: 'agent-relay', device: 'host' },
                },
              }));
            }
          } else if (payload.op === 11) {
            awaitingAck = false;
          } else if (payload.op === 1) {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 1, d: seq }));
          } else if (payload.op === 7) {
            stopHb();
            try { ws.close(); } catch {}
          } else if (payload.op === 9) {
            if (!payload.d) {
              sessionId = null;
              seq = null;
              resumeGatewayUrl = null;
            }
            stopHb();
            try { ws.close(); } catch {}
          } else if (payload.op === 0 && payload.t === 'READY') {
            retryMs = 2000;
            const uname = payload.d?.user?.username || 'unknown';
            botUserId = payload.d?.user?.id ? String(payload.d.user.id) : null;
            sessionId = payload.d?.session_id ? String(payload.d.session_id) : null;
            resumeGatewayUrl = payload.d?.resume_gateway_url
              ? `${String(payload.d.resume_gateway_url).replace(/\/+$/, '')}/?v=10&encoding=json`
              : null;
            store.log(`DISCORD_READY bot=${uname}(${botUserId || '-'}) channels=[${channelLabels.join(', ')}]`);
          } else if (payload.op === 0 && payload.t === 'RESUMED') {
            retryMs = 2000;
            store.log(`DISCORD_RESUMED channels=[${channelLabels.join(', ')}]`);
          } else if (payload.op === 0 && payload.t === 'GUILD_CREATE') {
            for (const th of payload.d?.threads || []) {
              if (th?.id && th?.parent_id) {
                threadParentCache.set(String(th.id), {
                  parentId: String(th.parent_id),
                  type: Number(th.type || 11),
                  archived: Boolean(th.thread_metadata?.archived),
                });
              }
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_CREATE') {
            const th = payload.d;
            if (th?.id && th?.parent_id) {
              const tid = String(th.id);
              unknownChannelNegativeCache.delete(tid);
              threadParentCache.set(tid, {
                parentId: String(th.parent_id),
                type: Number(th.type || 11),
                archived: Boolean(th.thread_metadata?.archived),
              });
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_UPDATE') {
            const th = payload.d;
            if (th?.id) {
              const tid = String(th.id);
              if (th.parent_id) {
                threadParentCache.set(tid, {
                  parentId: String(th.parent_id),
                  type: Number(th.type || 11),
                  archived: Boolean(th.thread_metadata?.archived),
                });
              }
              if (th.thread_metadata?.archived === true && store) {
                await cleanupThreadState({ store, threadId: tid, reason: 'THREAD_UPDATE(archived)' });
              }
            }
          } else if (payload.op === 0 && payload.t === 'MESSAGE_CREATE') {
            const msg = payload.d;
            if (!msg || !msg.author || msg.author.bot) return;
            const channelId = String(msg.channel_id);

            // Hot-reload config & dynamic Thread bindings on each inbound message without daemon restart
            let liveCfg = initConfig;
            try { liveCfg = loadConfig(initConfig.configPath); } catch {}
            const staticLive = Array.isArray(liveCfg.channels?.discord?.bindings)
              ? liveCfg.channels.discord.bindings
              : bindings;
            const dynamicLive = store && typeof store.readDynamicBindings === 'function'
              ? store.readDynamicBindings()
              : [];
            const allLiveBindings = [...staticLive, ...dynamicLive];

            let matchedEntries = matchDiscordInboundBindings({
              channelId,
              tokenRefs,
              allLiveBindings,
              threadParentCache,
            });
            // Lazy one-shot REST lookup for unarchived/older threads or Forum posts when parent inheritance is enabled
            if (
              matchedEntries.length === 0 &&
              !threadParentCache.has(channelId) &&
              allLiveBindings.some(
                (b) => b && b.enabled !== false && b.inherit_parent_threads === true && tokenRefs.has(b.bot_token_ref)
              )
            ) {
              const negTs = unknownChannelNegativeCache.get(channelId) || 0;
              if (Date.now() - negTs > 5 * 60 * 1000) {
                try {
                  const chRes = await discordRest('GET', `/channels/${channelId}`, token);
                  if (
                    chRes.ok &&
                    chRes.data?.parent_id &&
                    (THREAD_CHANNEL_TYPES.has(Number(chRes.data.type)) || Boolean(chRes.data.thread_metadata))
                  ) {
                    threadParentCache.set(channelId, {
                      parentId: String(chRes.data.parent_id),
                      type: Number(chRes.data.type || 11),
                      archived: Boolean(chRes.data.thread_metadata?.archived),
                    });
                    matchedEntries = matchDiscordInboundBindings({
                      channelId,
                      tokenRefs,
                      allLiveBindings,
                      threadParentCache,
                    });
                  } else if (chRes.ok) {
                    unknownChannelNegativeCache.set(channelId, Date.now());
                  }
                } catch {}
              }
            }
            if (matchedEntries.length === 0) return;

            for (const { binding: liveBinding, inheritedFromParent, parentChannelId } of matchedEntries) {
              const targetAgent = String(liveBinding.agent);
              const baseLabel = liveBinding.label || `discord:#${targetAgent}`;
              const isThreadMsg =
                Boolean(liveBinding.parent_channel_id) ||
                inheritedFromParent ||
                threadParentCache.has(channelId) ||
                Boolean(liveBinding.is_thread);
              const label = inheritedFromParent ? `${baseLabel}/thread` : baseLabel;

              const auth = authorizeHumanSender(liveCfg, msg.author.id, targetAgent, liveBinding);
              if (!auth.ok) continue;

              if (!shouldAcceptChannelMessage(msg, liveBinding, botUserId, auth.user)) continue;

              const savedAttachments = await downloadAttachments(
                liveCfg.attachment_dir,
                channelId,
                msg.id,
                msg.attachments,
                store
              );
              const replyTo = msg.message_reference?.message_id
                ? String(msg.message_reference.message_id)
                : '-';
              const replyCtx = extractReplyContext(msg);
              const voiceInput = isVoiceMessage(msg);
              const audioAtt = Array.isArray(msg.attachments) ? msg.attachments.find(isAudioAttachment) : null;
              const voiceDurationSecs =
                audioAtt && Number.isFinite(Number(audioAtt.duration_secs))
                  ? Math.round(Number(audioAtt.duration_secs) * 100) / 100
                  : undefined;

              const envelope = createEnvelope({
                channel: label,
                source_type: 'human',
                sender: {
                  id: String(msg.author.id),
                  name: auth.user.name || msg.author.username || 'user',
                  role: auth.user.role || 'user',
                  soft_hint: auth.user.soft_hint,
                },
                target: targetAgent,
                kind: 'message',
                ...(isThreadMsg ? { thread_id: `discord:thread:${channelId}` } : {}),
                msg_id: String(msg.id),
                reply_to: replyTo,
                content: String(msg.content || '').trim(),
                attachments: savedAttachments,
                meta: {
                  discord_channel_id: channelId,
                  ...(parentChannelId ? { discord_parent_channel_id: parentChannelId } : {}),
                  ...(inheritedFromParent ? { inherited_from_parent: true } : {}),
                  input_mode: voiceInput ? 'voice' : 'text',
                  ...(replyCtx ? { reply_to_ctx: replyCtx } : {}),
                  ...(voiceDurationSecs !== undefined ? { voice_duration_secs: voiceDurationSecs } : {}),
                },
              });

              const res = await deliver(envelope, liveCfg);
              store.recordMetric?.('discord_in', 1, { agent: targetAgent });
              store.log(
                `DISCORD_INGEST agent=${targetAgent} from=${auth.user.name}(${auth.user.role}) mode=${voiceInput ? 'voice' : 'text'} msg_id=${msg.id}${isThreadMsg ? ` thread=${channelId}` : ''} delivered=${res.delivered}`
              );
              const awake = res.status.alive;
              const emoji = encodeURIComponent(awake ? '👀' : '⏸️');
              await discordRest('PUT', `/channels/${channelId}/messages/${msg.id}/reactions/${emoji}/@me`, token);

              if (!awake) {
                await discordRest('POST', `/channels/${channelId}/messages`, token, {
                  content:
                    '⏸️ Target live session is not currently armed (app may have restarted). Message is safely queued and will be processed automatically once the listener re-arms.',
                  message_reference: { message_id: String(msg.id), fail_if_not_exists: false },
                  allowed_mentions: { replied_user: false },
                });
              }
            }
          } else if (payload.op === 0 && payload.t === 'THREAD_DELETE') {
            const threadId = payload.d?.id ? String(payload.d.id) : '';
            if (threadId) {
              threadParentCache.delete(threadId);
              if (store) {
                await cleanupThreadState({ store, threadId, reason: 'THREAD_DELETE' });
              }
            }
          } else if (payload.op === 0 && payload.t === 'INTERACTION_CREATE') {
            handleDiscordInteraction({
              interaction: payload.d,
              initConfig,
              token,
              store,
              apiBase: DISCORD_API,
              rest: discordRest,
            }).catch((err) => {
              const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
              store.log(`DISCORD_INTERACTION_ERR bindings=[${groupTags}] ${err?.message || err}${cause}`);
            });
          }
        } catch (err) {
          const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
          store.recordMetric?.('discord_error', 1);
          store.log(`DISCORD_MSG_ERROR bindings=[${groupTags}] ${err?.message || err}${cause}`);
        }
      });

      ws.addEventListener('close', (ev) => {
        stopHb();
        if (stopped) return;
        store.recordMetric?.('discord_ws_close', 1);
        store.log(`DISCORD_CLOSED bindings=[${groupTags}] code=${ev.code} reconnect_in=${retryMs}ms`);
        reconnectTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
      });

      ws.addEventListener('error', (err) => {
        store.recordMetric?.('discord_error', 1);
        store.log(`DISCORD_ERROR bindings=[${groupTags}] ${err?.message || 'ws_error'}`);
      });
    };

    connect();
  }

  async send({ config, store = null, agent, channelId = '', body = '', replyTo, react, plain = true, title = '', attachments = [], mentions = [], apiBase = DISCORD_API }) {
    const binding = resolveDiscordBinding(config, agent, channelId, store);
    if (!binding) {
      throw new Error(`no Discord binding configured for agent=${agent}${channelId ? ` channel_id=${channelId}` : ''}`);
    }
    const token = resolveSecret(binding.bot_token_ref);
    const resolvedChannelId = String(channelId || binding.channel_id);
    const attachList = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const pingOnReply = binding.ping_on_reply !== false;
    const explicitMentions = resolveMentionUserIds(config, mentions);
    const effectiveMentions =
      explicitMentions.length > 0
        ? explicitMentions
        : (!replyTo && Array.isArray(binding.default_mention_users)
            ? resolveMentionUserIds(config, binding.default_mention_users)
            : []);

    const postMsg = async (payload, files) => {
      if (files && files.length > 0) {
        return discordRestMultipart('POST', `/channels/${resolvedChannelId}/messages`, token, payload, files, 3, apiBase);
      }
      return discordRest('POST', `/channels/${resolvedChannelId}/messages`, token, payload, 3, apiBase);
    };

    const sentIds = [];
    if (plain) {
      const fullText = title ? (body ? `**${title}**\n${body}` : `**${title}**`) : String(body || '');
      const textWithMentions = prependMentions(fullText, effectiveMentions);
      const chunks = textWithMentions ? splitPlainChunks(textWithMentions, 1900) : [''];
      for (let i = 0; i < chunks.length; i++) {
        const payload = chunks[i] ? { content: chunks[i] } : {};
        if (i === 0) {
          if (replyTo) {
            payload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
            payload.allowed_mentions = { parse: ['users'], replied_user: pingOnReply };
          } else if (effectiveMentions.length > 0) {
            payload.allowed_mentions = { parse: ['users'] };
          }
        }
        const res = await postMsg(payload, i === 0 ? attachList : []);
        if (!res.ok) throw new Error(`Discord API HTTP ${res.status}: ${res.raw.slice(0, 180)}`);
        sentIds.push(String(res.data.id || ''));
      }
    } else {
      const payload = {
        embeds: [{
          title: (title || 'Notification').slice(0, 250),
          description: String(body || '').slice(0, 3900),
          color: 0x2ecc71,
          timestamp: new Date().toISOString(),
        }],
      };
      if (effectiveMentions.length > 0) {
        payload.content = effectiveMentions.map((id) => `<@${id}>`).join(' ');
      }
      if (replyTo) {
        payload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
        payload.allowed_mentions = { parse: ['users'], replied_user: pingOnReply };
      } else if (effectiveMentions.length > 0) {
        payload.allowed_mentions = { parse: ['users'] };
      }
      const res = await postMsg(payload, attachList);
      if (!res.ok) throw new Error(`Discord API HTTP ${res.status}: ${res.raw.slice(0, 180)}`);
      sentIds.push(String(res.data.id || ''));
    }

    let reacted = '';
    if (react && replyTo) {
      const emoji = encodeURIComponent(react);
      const r = await discordRest('PUT', `/channels/${resolvedChannelId}/messages/${replyTo}/reactions/${emoji}/@me`, token, undefined, 2, apiBase);
      reacted = r.ok ? react : `FAILED(HTTP ${r.status})`;
    }
    store?.recordMetric?.('discord_out', 1, { agent });
    return { ok: true, channel_id: resolvedChannelId, msg_ids: sentIds, reacted };
  }

  async sendVoice({
    config,
    store,
    agent,
    channelId = '',
    body,
    replyTo = '',
    react = '',
    mentions = [],
    voiceMode = '',
    voiceModel = '',
    voiceName = '',
    voiceStyle,
    withText = false,
    fallbackToText = false,
  }) {
    const binding = resolveDiscordBinding(config, agent, channelId, store);
    if (!binding) {
      throw new Error(`no Discord binding configured for agent=${agent}${channelId ? ` channel_id=${channelId}` : ''}`);
    }
    const token = resolveSecret(binding.bot_token_ref);
    const resolvedChannelId = String(channelId || binding.channel_id);

    let synth;
    try {
      const router = new DualTierVoiceRouter();
      synth = await router.synthesizeForDiscord({
        config,
        store,
        agent,
        text: body,
        modeOverride: voiceMode,
        modelOverride: voiceModel,
        voiceNameOverride: voiceName,
        styleOverride: voiceStyle,
      });
    } catch (err) {
      if (!fallbackToText) throw err;
      if (store) {
        store.recordMetric?.('voice_text_fallback', 1, { agent });
        store.log(`VOICE_FALLBACK_TEXT agent=${agent} stage=synth err=${String(err.message || err).slice(0, 140)}`);
      }
      const textRes = await this.send({ config, store, agent, channelId: resolvedChannelId, body, replyTo, react, plain: true });
      return {
        ...textRes,
        voice: { provider: 'text-fallback', tier: 'text', voice: '-', model: '', duration_secs: 0, spoken_chars: body.length, fallback_reason: 'synth_failed' },
      };
    }

    try {
      const oggBuf = fs.readFileSync(synth.oggPath);
      const filename = 'voice-message.ogg';

      // Step 1: Reserve attachment upload URL
      const reserve = await discordRest('POST', `/channels/${resolvedChannelId}/attachments`, token, {
        files: [{ filename, file_size: oggBuf.length, id: '0' }],
      });
      if (!reserve.ok || !reserve.data?.attachments?.[0]?.upload_url) {
        throw new Error(`Discord attachment reserve HTTP ${reserve.status}: ${reserve.raw.slice(0, 180)}`);
      }
      const slot = reserve.data.attachments[0];

      // Step 2: Upload Opus OGG bytes to signed upload_url
      const putRes = await putBinaryWithRetry(slot.upload_url, oggBuf, 'audio/ogg');
      if (!putRes.ok) {
        throw new Error(`Discord attachment PUT HTTP ${putRes.status}: ${putRes.raw.slice(0, 180)}`);
      }

      // Step 3: Post native Discord Voice Message (flags: 8192)
      const voicePayload = {
        flags: DISCORD_VOICE_FLAG,
        attachments: [
          {
            id: '0',
            filename,
            uploaded_filename: slot.upload_filename,
            duration_secs: synth.durationSecs,
            waveform: synth.waveform,
          },
        ],
      };
      if (replyTo) {
        voicePayload.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
        voicePayload.allowed_mentions = { parse: ['users'], replied_user: binding.ping_on_reply !== false };
      }
      const postRes = await discordRest('POST', `/channels/${resolvedChannelId}/messages`, token, voicePayload);
      if (!postRes.ok) {
        throw new Error(`Discord voice message POST HTTP ${postRes.status}: ${postRes.raw.slice(0, 180)}`);
      }
      const sentIds = [String(postRes.data.id || '')];

      if (withText) {
        const textRes = await this.send({
          config,
          store,
          agent,
          channelId: resolvedChannelId,
          body,
          replyTo: '',
          react: '',
          mentions,
          plain: true,
        });
        sentIds.push(...textRes.msg_ids);
      }

      let reacted = '';
      if (react && replyTo) {
        const emoji = encodeURIComponent(react);
        const r = await discordRest('PUT', `/channels/${resolvedChannelId}/messages/${replyTo}/reactions/${emoji}/@me`, token, undefined, 2);
        reacted = r.ok ? react : `FAILED(HTTP ${r.status})`;
      }

      return {
        ok: true,
        channel_id: resolvedChannelId,
        msg_ids: sentIds,
        reacted,
        voice: {
          provider: synth.provider,
          tier: synth.tier,
          voice: synth.voice,
          model: synth.model,
          duration_secs: synth.durationSecs,
          spoken_chars: synth.spokenChars,
          fallback_reason: synth.fallbackReason,
        },
      };
    } catch (err) {
      if (!fallbackToText) throw err;
      if (store) {
        store.recordMetric?.('voice_text_fallback', 1, { agent });
        store.log(`VOICE_FALLBACK_TEXT agent=${agent} stage=upload err=${String(err.message || err).slice(0, 140)}`);
      }
      const textRes = await this.send({ config, store, agent, channelId: resolvedChannelId, body, replyTo, react, plain: true });
      return {
        ...textRes,
        voice: { provider: 'text-fallback', tier: 'text', voice: '-', model: '', duration_secs: 0, spoken_chars: body.length, fallback_reason: 'upload_failed' },
      };
    } finally {
      fs.rmSync(synth.workDir, { recursive: true, force: true });
    }
  }

  async getSelf({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/users/@me', token, undefined, apiBase);
  }

  async getApplication({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/applications/@me', token, undefined, apiBase);
  }

  async getChannel({ config, tokenRef = '', agent = '', channelId, apiBase = DISCORD_API } = {}) {
    const cid = String(channelId || '').trim();
    if (!cid) throw new Error('getChannel requires channelId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/channels/${cid}`, token, undefined, apiBase);
  }

  async getGuildRoles({ config, tokenRef = '', agent = '', guildId, apiBase = DISCORD_API } = {}) {
    const gid = String(guildId || '').trim();
    if (!gid) throw new Error('getGuildRoles requires guildId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/guilds/${gid}/roles`, token, undefined, apiBase);
  }

  async getGuildMember({ config, tokenRef = '', agent = '', guildId, userId, apiBase = DISCORD_API } = {}) {
    const gid = String(guildId || '').trim();
    const uid = String(userId || '').trim();
    if (!gid || !uid) throw new Error('getGuildMember requires guildId and userId');
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', `/guilds/${gid}/members/${uid}`, token, undefined, apiBase);
  }

  async listGuilds({ config, tokenRef = '', agent = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    return discordRestJson('GET', '/users/@me/guilds', token, undefined, apiBase);
  }

  async resolveGuildId({ config, tokenRef = '', agent = '', guildId = '', apiBase = DISCORD_API } = {}) {
    if (guildId) return String(guildId).trim();
    const guilds = await this.listGuilds({ config, tokenRef, agent, apiBase });
    if (!Array.isArray(guilds) || guilds.length === 0) {
      throw new Error('Discord bot is not a member of any guild');
    }
    if (guilds.length > 1) {
      const choices = guilds.map((g) => `${g.name} (${g.id})`).join(', ');
      throw new Error(`Multiple Discord guilds found (${choices}); specify --guild <id>`);
    }
    return String(guilds[0].id);
  }

  async listChannels({ config, tokenRef = '', agent = '', guildId = '', apiBase = DISCORD_API } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    const gid = await this.resolveGuildId({ config, tokenRef, agent, guildId, apiBase });
    const channels = await discordRestJson('GET', `/guilds/${gid}/channels`, token, undefined, apiBase);
    return { guildId: gid, channels: Array.isArray(channels) ? channels : [] };
  }

  async createChannel({
    config,
    tokenRef = '',
    agent = '',
    guildId = '',
    name,
    type = 0,
    parentId = '',
    category = '',
    topic = '',
    isPrivate = false,
    allowUsers = [],
    allowRoles = [],
    apiBase = DISCORD_API,
  } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('createChannel requires a non-empty channel name');
    const channelType = Number(type);
    const token = resolveBotToken(config, { tokenRef, agent });
    const { guildId: gid, channels } = await this.listChannels({ config, tokenRef, agent, guildId, apiBase });

    let resolvedParentId = String(parentId || '').trim();
    if (!resolvedParentId && category) {
      const catQuery = String(category).trim().toLowerCase();
      const cats = channels.filter((c) => Number(c.type) === 4);
      const matched =
        cats.find((c) => String(c.id) === String(category).trim()) ||
        cats.find((c) => String(c.name || '').trim().toLowerCase() === catQuery);
      if (!matched) {
        const available = cats.map((c) => `${c.name} (${c.id})`).join(', ') || 'none';
        throw new Error(`Discord category not found: ${category} (available categories: ${available})`);
      }
      resolvedParentId = String(matched.id);
    }

    const existing = channels.find(
      (c) =>
        Number(c.type) === channelType &&
        String(c.name || '').trim().toLowerCase() === cleanName.toLowerCase() &&
        (!resolvedParentId || String(c.parent_id || '') === resolvedParentId)
    );
    if (existing) {
      return {
        created: false,
        guildId: gid,
        channel: existing,
        overwrites: existing.permission_overwrites || [],
        dropped_overwrites: [],
      };
    }

    const payload = {
      name: cleanName,
      type: channelType,
    };
    if (resolvedParentId) payload.parent_id = resolvedParentId;
    if (topic) payload.topic = String(topic);

    let overwrites = [];
    if (isPrivate) {
      const self = await this.getSelf({ config, tokenRef, agent, apiBase });
      overwrites = buildPrivateChannelOverwrites({
        guildId: gid,
        botUserId: self?.id || '',
        allowUsers,
        allowRoles,
      });
      payload.permission_overwrites = overwrites;
    }

    try {
      const created = await discordRestJson('POST', `/guilds/${gid}/channels`, token, payload, apiBase);
      const returnedOverwrites = Array.isArray(created?.permission_overwrites) ? created.permission_overwrites : null;
      const droppedOverwrites = [];
      if (isPrivate && returnedOverwrites) {
        const actualKeys = new Set(returnedOverwrites.map((o) => `${o.type}:${o.id}`));
        for (const ow of overwrites) {
          if (!actualKeys.has(`${ow.type}:${ow.id}`)) {
            droppedOverwrites.push({ id: ow.id, type: ow.type });
          }
        }
      }
      return {
        created: true,
        guildId: gid,
        channel: created,
        overwrites: returnedOverwrites || overwrites,
        dropped_overwrites: droppedOverwrites,
      };
    } catch (err) {
      throw formatDiscordHttpError(err, 'create-channel');
    }
  }

  async grantChannelAccess({
    config,
    tokenRef = '',
    agent = '',
    channelId,
    guildId = '',
    allowUsers = [],
    allowRoles = [],
    apiBase = DISCORD_API,
  } = {}) {
    const cid = String(channelId || '').trim();
    if (!cid) throw new Error('grantChannelAccess requires channelId');
    const token = resolveBotToken(config, { tokenRef, agent });
    const allow = String(DISCORD_PERM_MEMBER_DEFAULT);
    const updated = [];

    const seenRoles = new Set(guildId ? [String(guildId).trim()] : []);
    for (const rawRole of allowRoles || []) {
      const roleId = String(rawRole || '').trim();
      if (!roleId || seenRoles.has(roleId)) continue;
      seenRoles.add(roleId);
      try {
        await discordRestJson('PUT', `/channels/${cid}/permissions/${roleId}`, token, { type: 0, allow, deny: '0' }, apiBase);
        updated.push({ id: roleId, type: 0, allow });
      } catch (err) {
        throw formatDiscordHttpError(err, 'grant-channel');
      }
    }

    const seenUsers = new Set();
    for (const rawUser of allowUsers || []) {
      const userId = String(rawUser || '').trim();
      if (!userId || seenUsers.has(userId)) continue;
      seenUsers.add(userId);
      try {
        await discordRestJson('PUT', `/channels/${cid}/permissions/${userId}`, token, { type: 1, allow, deny: '0' }, apiBase);
        updated.push({ id: userId, type: 1, allow });
      } catch (err) {
        throw formatDiscordHttpError(err, 'grant-channel');
      }
    }

    return { channelId: cid, updated };
  }

  async createThread({
    config,
    store = null,
    tokenRef = '',
    agent = '',
    channelId = '',
    name,
    bindAgent = '',
    isPrivate = false,
    autoArchiveMinutes = 1440,
    starter = '',
    fromMessageId = '',
    apiBase = DISCORD_API,
  } = {}) {
    const cleanName = String(name || '').trim().slice(0, 100);
    if (!cleanName) throw new Error('createThread requires a non-empty --name');
    const validArchives = new Set([60, 1440, 4320, 10080]);
    const archiveMins = Number(autoArchiveMinutes ?? 1440);
    if (!validArchives.has(archiveMins)) {
      throw new Error(`Invalid --auto-archive-minutes "${autoArchiveMinutes}" (expected 60, 1440, 4320, or 10080)`);
    }
    const cleanFromMsg = String(fromMessageId || '').trim();
    if (cleanFromMsg && isPrivate) {
      throw new Error('Discord cannot create a --private thread from --from-message (omit --private or --from-message)');
    }

    const parentBinding = resolveDiscordBinding(config, agent, channelId, store);
    const parentChannelId = String(channelId || parentBinding?.channel_id || '').trim();
    if (!parentChannelId) {
      throw new Error('createThread requires a parent channel (pass --agent <parent_agent> or --channel-id <id>)');
    }
    const effectiveTokenRef =
      tokenRef || parentBinding?.bot_token_ref || config?.channels?.discord?.bot_token_ref || '';
    const token = resolveBotToken(config, { tokenRef: effectiveTokenRef, agent });

    const endpoint = cleanFromMsg
      ? `/channels/${parentChannelId}/messages/${cleanFromMsg}/threads`
      : `/channels/${parentChannelId}/threads`;
    const body = cleanFromMsg
      ? { name: cleanName, auto_archive_duration: archiveMins }
      : { name: cleanName, type: isPrivate ? 12 : 11, auto_archive_duration: archiveMins };

    let thread;
    try {
      thread = await discordRestJson('POST', endpoint, token, body, apiBase);
    } catch (err) {
      throw formatDiscordHttpError(err, 'create-thread');
    }

    const threadId = String(thread?.id || '').trim();
    const starterMsgIds = [];
    const cleanStarter = String(starter || '').trim();
    if (cleanStarter && threadId) {
      for (const chunk of splitPlainChunks(cleanStarter, 1900)) {
        const posted = await discordRestJson('POST', `/channels/${threadId}/messages`, token, { content: chunk }, apiBase);
        if (posted?.id) starterMsgIds.push(String(posted.id));
      }
    }

    let dynamicBinding = null;
    const targetAgent = String(bindAgent || '').trim();
    if (targetAgent && threadId) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(targetAgent) || targetAgent.includes('..')) {
        throw new Error(`unsafe bind target agent_id: ${targetAgent}`);
      }
      if (!store) {
        throw new Error('createThread with --bind requires an initialized state store');
      }
      const parentAgent = String(parentBinding?.agent || agent || '').trim();
      dynamicBinding = await store.upsertDynamicBinding({
        channel_id: threadId,
        parent_channel_id: parentChannelId,
        parent_agent: parentAgent,
        agent: targetAgent,
        label: `discord:#${parentAgent || parentChannelId}/${cleanName}`,
        thread_name: cleanName,
        private: Boolean(isPrivate),
        bot_token_ref: effectiveTokenRef,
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

    return {
      ok: true,
      parent_channel_id: parentChannelId,
      thread,
      starter_msg_ids: starterMsgIds,
      binding: dynamicBinding,
    };
  }

  async archiveThread({
    config,
    store = null,
    tokenRef = '',
    agent = '',
    threadId,
    summary = '',
    lock = false,
    unbind = true,
    apiBase = DISCORD_API,
  } = {}) {
    const tid = String(threadId || '').trim();
    if (!tid) throw new Error('archiveThread requires --thread-id <id>');
    const dynamicHit = store?.readDynamicBindings()?.find((b) => String(b.channel_id) === tid) || null;
    const effectiveTokenRef = tokenRef || dynamicHit?.bot_token_ref || '';
    const token = resolveBotToken(config, {
      tokenRef: effectiveTokenRef,
      agent: agent || dynamicHit?.parent_agent || '',
    });

    const summaryMsgIds = [];
    const cleanSummary = String(summary || '').trim();
    if (cleanSummary) {
      for (const chunk of splitPlainChunks(cleanSummary, 1900)) {
        const posted = await discordRestJson('POST', `/channels/${tid}/messages`, token, { content: chunk }, apiBase);
        if (posted?.id) summaryMsgIds.push(String(posted.id));
      }
    }

    let patched;
    try {
      patched = await discordRestJson(
        'PATCH',
        `/channels/${tid}`,
        token,
        { archived: true, ...(lock ? { locked: true } : {}) },
        apiBase
      );
    } catch (err) {
      const msg = String(err?.message || err);
      if (lock && msg.includes('(403)')) {
        throw new Error(
          `Discord returned 403 Forbidden archiving thread with --lock (locking requires MANAGE_THREADS; retry without --lock to archive cleanly). Raw error: ${msg}`
        );
      }
      throw formatDiscordHttpError(err, 'archive-thread');
    }

    let unboundAgents = [];
    let prunedSessions = [];
    if (unbind && store) {
      const cleaned = await cleanupThreadState({
        store,
        threadId: tid,
        reason: 'archive-thread',
        ...(dynamicHit?.agent ? { agentIds: [dynamicHit.agent] } : {}),
      });
      unboundAgents = cleaned.unboundAgents;
      prunedSessions = cleaned.prunedSessions;
    }

    return {
      ok: true,
      thread_id: tid,
      archived: Boolean(patched?.thread_metadata?.archived ?? true),
      locked: Boolean(patched?.thread_metadata?.locked ?? lock),
      summary_msg_ids: summaryMsgIds,
      unbound_agents: unboundAgents,
      pruned_sessions: prunedSessions,
      thread: patched,
    };
  }

  async syncCommands({
    config,
    tokenRef = '',
    agent = '',
    guildId = '',
    commands,
    clear = false,
    apiBase = DISCORD_API,
  } = {}) {
    const token = resolveBotToken(config, { tokenRef, agent });
    const gid = await this.resolveGuildId({ config, tokenRef, agent, guildId, apiBase });
    return syncGuildCommands({
      token,
      guildId: gid,
      commands,
      clear,
      apiBase,
      restJson: discordRestJson,
    });
  }
}
