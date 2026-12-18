import fs from 'node:fs';
import path from 'node:path';
import { resolveSecret } from '../../core/secrets.mjs';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_VOICE_FLAG = 1 << 13; // 8192
const USER_AGENT = 'AgentRelay/0.1';
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_TIMEOUT_MS = 20_000;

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

export function formatDiscordHttpError(err, action) {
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

export function prependMentions(text, mentionIds) {
  if (!Array.isArray(mentionIds) || mentionIds.length === 0) return text;
  const source = String(text || '');
  const missing = mentionIds.filter((id) => !source.includes(`<@${id}>`));
  if (missing.length === 0) return source;
  const prefix = missing.map((id) => `<@${id}>`).join(' ');
  return source ? `${prefix}\n${source}` : prefix;
}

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

function recordRestError(store) {
  store?.recordMetric?.('discord_rest_err', 1);
  store?.recordMetric?.('discord_error', 1);
}

// Count only the final outcome after the transport has exhausted its retries.
export async function trackedRest(store, request, ...args) {
  let result;
  try {
    result = await request(...args);
  } catch (err) {
    recordRestError(store);
    throw err;
  }
  if (result?.ok === false) recordRestError(store);
  return result;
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

export async function discordRestJson(method, endpoint, token, body, apiBase = DISCORD_API) {
  const res = await discordRest(method, endpoint, token, body, 3, apiBase);
  if (!res.ok) {
    throw new Error(`Discord ${method} ${endpoint} failed (${res.status}): ${String(res.raw || '').slice(0, 300)}`);
  }
  return res.data;
}

export async function putBinaryWithRetry(url, buffer, contentType, maxAttempts = 3) {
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

export function extractReplyDetail(msg, maxChars = 4000) {
  const ref = msg?.referenced_message;
  if (!ref || maxChars < 1) return null;
  const author = String(ref.author?.global_name || ref.author?.username || '').replace(/[\r\n|]+/g, ' ').trim();
  const parts = [];
  const body = String(ref.content || '');
  if (body.replace(/<@!?\d+>|<@&\d+>|<#\d+>/g, '').trim()) parts.push(body);
  for (const embed of Array.isArray(ref.embeds) ? ref.embeds : []) {
    for (const field of [embed?.title, embed?.description]) {
      if (typeof field === 'string' && field.trim()) parts.push(field);
    }
  }
  const files = Array.isArray(ref.attachments) ? ref.attachments : [];
  if (files.length) {
    const names = files.map(a => a?.filename).filter(Boolean);
    parts.push(names.length
      ? `[${files.length} attachment${files.length === 1 ? '' : 's'}: ${names.join(', ')}]`
      : `[${files.length} attachments]`);
  }
  if (!parts.length) return null;
  const chars = Array.from(parts.join('\n').replace(/\r\n/g, '\n'));
  const text = chars.length > maxChars ? chars.slice(0, maxChars - 1).join('') + '…' : chars.join('');
  return { author, text };
}

export function extractReplyContext(msg, maxChars = 4000) {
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

export async function discordRestMultipart(method, endpoint, token, payloadObj, filePaths, maxAttempts = 3, apiBase = DISCORD_API) {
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

export async function downloadAttachments(attachmentDir, channelId, messageId, attachments, store = null) {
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
        recordRestError(store);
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
      recordRestError(store);
      store?.log(`DISCORD_ATTACHMENT_ERR channel=${channelId} msg_id=${messageId} file=${att.filename || i} ${err?.message || err}`);
    }
  }
  return saved;
}
