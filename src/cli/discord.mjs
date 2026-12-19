import { cmdReply } from './commands.mjs';
import fs from 'node:fs';
import { createChannelAdapter } from '../adapters/channel/registry.mjs';
import { loadConfig, resolveConfigPath } from '../core/config.mjs';
import { collectListFlag, makeStore } from './flags.mjs';

export function resolveDiscordChannelType(rawType) {
  if (rawType === undefined || rawType === '') return 0;
  const s = String(rawType).trim().toLowerCase();
  if (s === 'text') return 0;
  if (s === 'voice') return 2;
  if (s === 'category') return 4;
  if (/^\d+$/.test(s)) return Number(s);
  throw new Error(`Invalid Discord channel --type: ${rawType} (expected text, voice, category, or integer)`);
}

export async function cmdDiscord(positionals, flags) {
  const [action, ...rest] = positionals;
  if (action === 'send') return cmdReply({ ...flags, channel: 'discord' });
  if (!action) {
    console.error(
      'discord requires an action: send, guilds, channels, create-channel, grant-channel, create-thread, prompt-create-thread, archive-thread, or sync-commands'
    );
    return 2;
  }

  const cfgPath = flags.config || resolveConfigPath();
  const config =
    flags.config || fs.existsSync(cfgPath)
      ? loadConfig(cfgPath)
      : { users: {}, agents: {}, channels: { discord: { bindings: [] } } };
  const store = config.state_dir ? makeStore(config, { quietStdout: Boolean(flags.json) }) : null;
  const adapter = createChannelAdapter('discord');
  const common = {
    config,
    tokenRef: flags['token-ref'] || '',
    agent: flags.agent || '',
    ...(flags['api-base'] ? { apiBase: flags['api-base'] } : {}),
  };

  if (action === 'guilds') {
    const guilds = await adapter.listGuilds(common);
    if (flags.json) {
      console.log(JSON.stringify(guilds, null, 2));
      return 0;
    }
    if (!Array.isArray(guilds) || guilds.length === 0) {
      console.log('(no guilds)');
      return 0;
    }
    for (const g of guilds) {
      console.log(`${g.id}\t${g.name}`);
    }
    return 0;
  }

  if (action === 'channels') {
    const res = await adapter.listChannels({ ...common, guildId: flags.guild || '' });
    if (flags.json) {
      console.log(JSON.stringify({ guild_id: res.guildId, channels: res.channels }, null, 2));
      return 0;
    }
    const sorted = [...res.channels].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    console.log(`guild=${res.guildId} count=${sorted.length}`);
    for (const ch of sorted) {
      console.log(`${ch.id}\ttype=${ch.type}\tparent=${ch.parent_id || '-'}\t${ch.name}`);
    }
    return 0;
  }

  const resolveUsers = (items) =>
    items.map((u) => (/^\d+$/.test(u) ? u : config.users?.[u]?.discord_id ? String(config.users[u].discord_id) : u));

  if (action === 'create-channel') {
    const name = flags.name || rest[0] || '';
    if (!name) {
      console.error('discord create-channel requires --name <channel_name>');
      return 2;
    }
    const type = resolveDiscordChannelType(flags.type);
    const allowUsers = resolveUsers(collectListFlag(flags, 'allow-user', 'allow-users'));
    const allowRoles = collectListFlag(flags, 'allow-role', 'allow-roles');
    const res = await adapter.createChannel({
      ...common,
      guildId: flags.guild || '',
      name,
      type,
      parentId: flags['parent-id'] || '',
      category: flags.category || '',
      topic: flags.topic || '',
      isPrivate: Boolean(flags.private),
      allowUsers,
      allowRoles,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `${res.created ? 'created' : 'existing'} guild=${res.guildId} channel_id=${res.channel?.id || ''} name=${res.channel?.name || name} type=${res.channel?.type ?? type} parent=${res.channel?.parent_id || '-'} private=${Boolean(flags.private)} overwrites=${res.overwrites.length}`
    );
    if (res.dropped_overwrites?.length > 0) {
      const droppedList = res.dropped_overwrites.map((d) => `${d.type === 0 ? 'role' : 'user'}:${d.id}`).join(', ');
      console.error(
        `warning: Discord silently dropped permission overwrites for [${droppedList}] (member/role may not be in the guild yet); run "agent-relay discord grant-channel --channel-id ${res.channel?.id || ''} --allow-user <id>" after they join.`
      );
    }
    return 0;
  }

  if (action === 'grant-channel') {
    const channelId = flags['channel-id'] || rest[0] || '';
    if (!channelId) {
      console.error('discord grant-channel requires --channel-id <id>');
      return 2;
    }
    const allowUsers = resolveUsers(collectListFlag(flags, 'allow-user', 'allow-users'));
    const allowRoles = collectListFlag(flags, 'allow-role', 'allow-roles');
    if (allowUsers.length === 0 && allowRoles.length === 0) {
      console.error('discord grant-channel requires at least one --allow-user or --allow-role');
      return 2;
    }
    const res = await adapter.grantChannelAccess({
      ...common,
      guildId: flags.guild || '',
      channelId,
      allowUsers,
      allowRoles,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(`granted channel_id=${res.channelId} updates=${res.updated.length}`);
    return 0;
  }

  if (action === 'create-thread') {
    const name = flags.name || rest[0] || '';
    if (!name) {
      console.error('discord create-thread requires --name <thread_title>');
      return 2;
    }
    const res = await adapter.createThread({
      ...common,
      store,
      channelId: flags['channel-id'] || '',
      name,
      bindAgent: flags.bind || '',
      preselected: Boolean(flags.preselected),
      model: flags.model || '',
      effort: flags.effort || '',
      orchestratorPlanner: flags['orchestrator-planner'] || '',
      allowHighCost: Boolean(flags['allow-high-cost']),
      slug: flags.slug, owner: flags.owner, cwd: flags.cwd, trustDomain: flags['trust-domain'],
      isPrivate: Boolean(flags.private),
      autoArchiveMinutes: flags['auto-archive-minutes'] !== undefined ? Number(flags['auto-archive-minutes']) : 10080,
      starter: flags.starter || '',
      fromMessageId: flags['from-message'] || '',
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `created_thread thread_id=${res.thread?.id || ''} parent=${res.parent_channel_id} name=${res.thread?.name || name} private=${Boolean(flags.private)}${res.binding ? ` bound=${res.binding.agent}` : ''}`
    );
    return 0;
  }

  if (action === 'prompt-create-thread') {
    const name = flags.name || rest[0] || '';
    if (!name) {
      console.error('discord prompt-create-thread requires --name <thread_title>');
      return 2;
    }
    let rayThread = null;
    if (flags['ray-thread-stdin']) {
      const fs = await import('node:fs');
      const rawStdin = fs.readFileSync(0, 'utf8').trim();
      if (!rawStdin) {
        console.error('--ray-thread-stdin requires non-empty JSON on stdin');
        return 2;
      }
      try {
        rayThread = JSON.parse(rawStdin);
      } catch {
        console.error('--ray-thread-stdin must be valid JSON');
        return 2;
      }
    }
    const res = await adapter.promptCreateThread({
      ...common,
      store,
      channelId: flags['channel-id'] || '',
      name,
      engine: flags.engine || flags.bind || '',
      model: flags.model || '',
      effort: flags.effort || '',
      orchestratorPlanner: flags['orchestrator-planner'] || '',
      slug: flags.slug || '',
      owner: flags.owner || '',
      cwd: flags.cwd || '',
      trustDomain: flags['trust-domain'] || '',
      isPrivate: Boolean(flags.private),
      autoArchiveMinutes: flags['auto-archive-minutes'] !== undefined ? Number(flags['auto-archive-minutes']) : 10080,
      starter: flags.starter || '',
      reason: flags.reason || '',
      rayThread,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `prompted_create_thread draft_id=${res.draft_id} parent=${res.parent_channel_id} message_id=${res.message_id || ''} candidates=${res.candidates.length}`
    );
    return 0;
  }

  if (action === 'archive-thread') {
    const threadId = flags['thread-id'] || flags['channel-id'] || rest[0] || '';
    if (!threadId) {
      console.error('discord archive-thread requires --thread-id <id>');
      return 2;
    }
    const shouldUnbind = Boolean(flags.unbind) || !Boolean(flags['keep-binding']);
    const res = await adapter.archiveThread({
      ...common,
      store,
      threadId,
      summary: flags.summary || '',
      lock: Boolean(flags.lock),
      unbind: shouldUnbind,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.log(
      `archived_thread thread_id=${res.thread_id} archived=${res.archived} locked=${res.locked} unbound=${res.unbound_agents.join(',') || '-'}`
    );
    return 0;
  }

  if (action === 'sync-commands') {
    const commands = collectListFlag(flags, 'commands', 'command');
    const res = await adapter.syncCommands({
      ...common,
      guildId: flags.guild || '',
      commands: commands.length > 0 ? commands : undefined,
      clear: Boolean(flags.clear),
      clearGlobal: Boolean(flags['clear-global']),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    const names = res.commands.map((c) => `/${c.name}`).join(',');
    console.log(
      `synced_commands app=${res.application_id} guild=${res.guild_id} cleared=${res.cleared} commands=${names || 'none'} global_cleared=${res.global_cleared} global_before=${JSON.stringify(res.global_before)} global_after=${res.global_after}`
    );
    return 0;
  }

  console.error(
    `unknown discord action: ${action} (expected send, guilds, channels, create-channel, grant-channel, create-thread, prompt-create-thread, archive-thread, or sync-commands)`
  );
  return 2;
}
