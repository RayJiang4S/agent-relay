import { loadConfig } from '../../core/config.mjs';
import { collectQuota, formatQuotaHuman } from '../../core/quota.mjs';
import { collectStatusSummary } from '../../core/status.mjs';

import { trackedRest } from './discord-rest.mjs';

export const INTERACTION_TYPE_PING = 1;
export const INTERACTION_TYPE_APPLICATION_COMMAND = 2;
export const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;

export const INTERACTION_CALLBACK_PONG = 1;
export const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
export const INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE = 5;

export const EPHEMERAL_FLAG = 1 << 6; // 64
const VALID_BUILTIN_COMMANDS = ['quota', 'status'];

const COMMAND_DEFS = {
  status: {
    name: 'status',
    description: 'Show daemon, listeners, queues, dynamic threads, and voice usage (0-token)',
    options: [
      {
        type: 5, // BOOLEAN
        name: 'public',
        description: 'Post visibly to channel instead of ephemeral reply (default: false)',
        required: false,
      },
    ],
  },
  quota: {
    name: 'quota',
    description: 'Show live quota & window pacing for Antigravity, Codex, and Grok (0-token)',
    options: [
      {
        type: 3, // STRING
        name: 'engine',
        description: 'Optional engine filter (agy, codex, or grok)',
        required: false,
        choices: [
          { name: 'all (agy,codex,grok)', value: 'agy,codex,grok' },
          { name: 'agy', value: 'agy' },
          { name: 'codex', value: 'codex' },
          { name: 'grok', value: 'grok' },
        ],
      },
      {
        type: 5, // BOOLEAN
        name: 'public',
        description: 'Post visibly to channel instead of ephemeral reply (default: false)',
        required: false,
      },
    ],
  },
};

export function buildGuildSlashCommands(requested = VALID_BUILTIN_COMMANDS, { clear = false } = {}) {
  if (clear) return [];
  const rawList = Array.isArray(requested)
    ? requested
    : String(requested || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const picked = rawList.length > 0 ? rawList : VALID_BUILTIN_COMMANDS;
  const seen = new Set();
  const defs = [];
  for (const rawName of picked) {
    const name = String(rawName || '').trim().toLowerCase();
    if (!COMMAND_DEFS[name]) {
      throw new Error(
        `unknown slash command "${rawName}" (supported: ${VALID_BUILTIN_COMMANDS.join(', ')})`
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      defs.push(COMMAND_DEFS[name]);
    }
  }
  return defs;
}

/**
 * Authorize Discord slash command / component callers against `config.users` and optional
 * `channels.discord.slash_commands` overrides (`allowed_users`, `allowed_roles`).
 * By default (zero extra config), only users with `allowed_agents: ["*"]` may invoke ops commands.
 */
export function authorizeSlashInteraction(config, userId) {
  const uid = String(userId || '').trim();
  if (!uid) return { ok: false, reason: 'missing_user_id' };
  const user = config?.users?.[uid];
  if (!user || typeof user !== 'object') {
    return { ok: false, reason: 'sender_not_in_allowlist' };
  }

  const sc = config?.channels?.discord?.slash_commands;
  if (sc && typeof sc === 'object') {
    if (Array.isArray(sc.allowed_users) && sc.allowed_users.length > 0) {
      if (sc.allowed_users.map(String).includes(uid)) {
        return { ok: true, user };
      }
      return { ok: false, reason: 'user_not_allowed_for_slash_commands' };
    }
    if (Array.isArray(sc.allowed_roles) && sc.allowed_roles.length > 0) {
      const role = String(user.role || 'user');
      if (sc.allowed_roles.includes('*') || sc.allowed_roles.includes(role)) {
        return { ok: true, user };
      }
      return { ok: false, reason: 'role_not_allowed_for_slash_commands' };
    }
  }

  const allowedAgents = Array.isArray(user.allowed_agents) ? user.allowed_agents : [];
  if (allowedAgents.includes('*')) {
    return { ok: true, user };
  }
  return { ok: false, reason: 'slash_requires_wildcard_or_slash_role' };
}

function getOptionValue(interaction, name) {
  const opts = interaction?.data?.options;
  if (!Array.isArray(opts)) return undefined;
  const hit = opts.find((o) => o && o.name === name);
  return hit ? hit.value : undefined;
}

export function buildStatusEmbed(snapshot) {
  const daemonAlive = Boolean(snapshot?.daemon?.alive);
  const lines = [
    `**Daemon**: ${daemonAlive ? `online (pid=${snapshot.daemon.pid})` : 'offline'} · Outbox: ${snapshot?.outbox_pending ?? 0}`,
    `**Discord**: ${snapshot?.channels?.discord?.enabled ? 'enabled' : 'disabled'} · static=${snapshot?.channels?.discord?.enabled_bindings ?? 0}/${snapshot?.channels?.discord?.total_bindings ?? 0} · dynamic_threads=${snapshot?.channels?.discord?.dynamic_bindings ?? 0}`,
  ];
  if (snapshot?.voice) {
    lines.push(
      `**Voice (${snapshot.voice.mode})**: premium=${snapshot.voice.premium.today_chars}/${snapshot.voice.premium.daily_char_limit} chars · free=${snapshot.voice.free.today_chars} chars`
    );
  }
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  if (agents.length > 0) {
    lines.push('');
    for (const a of agents) {
      const stateTag =
        a.listener === 'listening' || a.listener === 'running'
          ? `🟢 ${a.listener}${a.pid ? `(${a.pid})` : ''}`
          : a.listener === 'ready'
            ? '🟢 ready'
            : a.listener === 'busy_grace'
              ? '🟡 busy_grace'
              : `🔴 ${a.listener || 'offline'}`;
      const q = a.queued > 0 ? ` · q=${a.queued}` : '';
      const err = a.consecutive_failures > 0 ? ` · fail=${a.consecutive_failures}` : '';
      lines.push(`• \`${a.id}\` (${a.runtime}) — ${stateTag}${q}${err}`);
    }
  }
  return {
    title: 'Agent Relay Status (0-token)',
    description: lines.join('\n').slice(0, 3900),
    color: daemonAlive ? 0x2ecc71 : 0xe67e22,
    timestamp: new Date().toISOString(),
  };
}

export function buildQuotaEmbed(report) {
  const text = formatQuotaHuman(report);
  return {
    title: 'Engine Quota & Pacing (0-token)',
    description: text.slice(0, 3900),
    color: 0x3498db,
    timestamp: new Date().toISOString(),
  };
}

export async function syncGuildCommands({
  token,
  guildId,
  commands = VALID_BUILTIN_COMMANDS,
  clear = false,
  apiBase,
  restJson,
}) {
  const app = await restJson('GET', '/applications/@me', token, undefined, apiBase);
  const appId = String(app?.id || '').trim();
  if (!appId) {
    throw new Error('Failed to resolve Discord application ID via GET /applications/@me');
  }
  const defs = buildGuildSlashCommands(commands, { clear });
  let synced;
  try {
    synced = await restJson('PUT', `/applications/${appId}/guilds/${guildId}/commands`, token, defs, apiBase);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes('(403)')) {
      throw new Error(
        `Discord returned 403 Forbidden during sync-commands. Ensure the Bot was invited with "applications.commands" OAuth2 scope in guild ${guildId}. Raw error: ${msg}`
      );
    }
    throw err;
  }
  return {
    application_id: appId,
    guild_id: String(guildId),
    cleared: Boolean(clear),
    commands: Array.isArray(synced) ? synced : defs,
  };
}

export async function handleDiscordInteraction({
  interaction,
  initConfig,
  token,
  store = null,
  apiBase,
  rest: request,
  onComponent = null,
  collectQuotaFn = collectQuota,
  collectStatusFn = collectStatusSummary,
}) {
  if (!interaction || typeof interaction !== 'object') return { handled: false };
  const interactionId = String(interaction.id || '');
  const interactionToken = String(interaction.token || '');
  if (!interactionId || !interactionToken) return { handled: false };

  const rest = (...args) => trackedRest(store, request, ...args);
  const respondCallback = async (body) => {
    const res = await rest('POST', `/interactions/${interactionId}/${interactionToken}/callback`, token, body, 2, apiBase);
    if (!res.ok) {
      throw new Error(`Discord interaction callback HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
    }
    return res;
  };

  if (interaction.type === INTERACTION_TYPE_PING) {
    await respondCallback({ type: INTERACTION_CALLBACK_PONG });
    return { handled: true, type: 'ping' };
  }

  let liveCfg = initConfig;
  if (initConfig?.configPath) {
    try { liveCfg = loadConfig(initConfig.configPath); } catch {}
  }

  const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
  const auth = authorizeSlashInteraction(liveCfg, userId);
  if (!auth.ok) {
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: {
        content: `⛔ Not authorized to invoke agent-relay commands (${auth.reason}).`,
        flags: EPHEMERAL_FLAG,
      },
    });
    store?.recordMetric?.('slash_denied', 1);
    store?.log(`DISCORD_INTERACTION_DENIED user=${userId || '-'} reason=${auth.reason}`);
    return { handled: true, authorized: false, reason: auth.reason };
  }

  if (interaction.type === INTERACTION_TYPE_MESSAGE_COMPONENT) {
    const customId = String(interaction.data?.custom_id || '');
    store?.log(`DISCORD_COMPONENT_INTERACTION user=${userId} custom_id=${customId}`);
    if (typeof onComponent === 'function') {
      return await onComponent({ interaction, user: auth.user, config: liveCfg, store, respondCallback, rest, apiBase });
    }
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: {
        content: `Component action "${customId || '-'}" is reserved for Phase 2 workflows.`,
        flags: EPHEMERAL_FLAG,
      },
    });
    return { handled: true, type: 'component', custom_id: customId };
  }

  if (interaction.type !== INTERACTION_TYPE_APPLICATION_COMMAND) {
    return { handled: false };
  }

  const cmdName = String(interaction.data?.name || '').trim().toLowerCase();
  const isPublic = getOptionValue(interaction, 'public') === true;
  const flags = isPublic ? 0 : EPHEMERAL_FLAG;

  if (cmdName === 'status') {
    const snapshot = collectStatusFn({ config: liveCfg, store });
    const embed = buildStatusEmbed(snapshot);
    await respondCallback({
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: { embeds: [embed], ...(flags ? { flags } : {}) },
    });
    store?.recordMetric?.('slash_ok', 1);
    store?.log(`DISCORD_SLASH_OK cmd=status user=${auth.user?.name || userId} public=${isPublic}`);
    return { handled: true, type: 'command', name: 'status', public: isPublic };
  }

  if (cmdName === 'quota') {
    // Always defer first so collectQuota CLI probes never hit Discord's 3-second interaction ACK limit
    await respondCallback({
      type: INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE,
      ...(flags ? { data: { flags } } : {}),
    });

    const appId = String(interaction.application_id || '');
    const patchOriginal = async (payload) => {
      const res = await rest('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, token, payload, 3, apiBase);
      if (!res.ok) {
        throw new Error(`Discord interaction patch HTTP ${res.status}: ${String(res.raw || '').slice(0, 200)}`);
      }
      return res;
    };

    try {
      const engineFilter = getOptionValue(interaction, 'engine');
      const cfgQuota = liveCfg?.quota || {};
      const report = await collectQuotaFn({
        engines: engineFilter ? String(engineFilter) : undefined,
        cacheFiles: cfgQuota.cache_files,
        ...(cfgQuota.cache_max_age_seconds !== undefined ? { cacheMaxAgeSeconds: cfgQuota.cache_max_age_seconds } : {}),
        timeoutMs: Number(cfgQuota.command_timeout_ms ?? 10_000),
      });
      await patchOriginal({ embeds: [buildQuotaEmbed(report)] });
      store?.recordMetric?.('slash_ok', 1);
      store?.log(`DISCORD_SLASH_OK cmd=quota user=${auth.user?.name || userId} public=${isPublic}`);
      return { handled: true, type: 'command', name: 'quota', public: isPublic };
    } catch (err) {
      await patchOriginal({ content: `✖ Quota check failed: ${String(err?.message || err).slice(0, 300)}` });
      store?.recordMetric?.('slash_err', 1);
      store?.log(`DISCORD_SLASH_ERR cmd=quota user=${auth.user?.name || userId} ${err?.message || err}`);
      return { handled: true, type: 'command', name: 'quota', error: err?.message || String(err) };
    }
  }

  await respondCallback({
    type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
    data: {
      content: `Unknown command "/${cmdName}". Supported: /status, /quota`,
      flags: EPHEMERAL_FLAG,
    },
  });
  return { handled: true, type: 'command', name: cmdName, unknown: true };
}
