import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ackDiscordIngest,
  buildPrivateChannelOverwrites,
  computeChannelPermissions,
  DISCORD_PERM_ADMIN,
  DISCORD_PERM_MEMBER_DEFAULT,
  DISCORD_PERM_SEND_VOICE,
  DISCORD_PERM_VIEW_CHANNEL,
  DiscordChannelAdapter,
  handleDiscordReactionAdd,
  INTENTS,
  extractReplyContext,
  extractReplyDetail,
  resolveReplyDetail,
  groupBindingsByToken,
  missingChannelPermissions,
  resolveMentionUserIds,
  splitPlainChunks,
} from '../src/adapters/channel/discord.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter, listChannelAdapters } from '../src/adapters/channel/registry.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../src/adapters/runtime/registry.mjs';
import { extractPushResult } from '../src/adapters/runtime/push-runner.mjs';
import {
  computeDiscordWaveform,
  probeDurationSeconds,
  sanitizeTextForSpeech,
  transcodeToDiscordOpus,
} from '../src/adapters/voice/audio-utils.mjs';
import { DualTierVoiceRouter, resolveEffectiveVoiceConfig } from '../src/adapters/voice/router.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { createEnvelope, formatInboundBatch } from '../src/core/envelope.mjs';
import {
  authorizeHumanSender,
  authorizePeerSend,
  isVoiceMessage,
  shouldAcceptChannelMessage,
} from '../src/core/policy.mjs';
import { resolveSecret } from '../src/core/secrets.mjs';
import { RelayStateStore } from '../src/core/state.mjs';
import { ListenerDropWatchdog, runNotifyCommand } from '../src/core/watchdog.mjs';
import { pollUntil } from './helpers.mjs';

test('plain message chunking and cross-platform secret resolution', () => {
  const big = Array.from({ length: 12 }, (_, i) => `Section ${i}: ` + 'x'.repeat(300)).join('\n\n');
  const chunks = splitPlainChunks(big, 1900);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= 1900);

  process.env.__AGENT_RELAY_TEST_SECRET = 'demo-token-123';
  assert.equal(resolveSecret('env:__AGENT_RELAY_TEST_SECRET'), 'demo-token-123');
  delete process.env.__AGENT_RELAY_TEST_SECRET;

  const tmpFile = path.join(os.tmpdir(), `agent-relay-sec-${process.pid}.txt`);
  fs.writeFileSync(tmpFile, 'file-token-456\n', { mode: 0o600 });
  try {
    assert.equal(resolveSecret(`file:${tmpFile}`), 'file-token-456');
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test('discord extractReplyContext and envelope reply_ctx format compactly', () => {
  const ctx = extractReplyContext({
    referenced_message: {
      author: { global_name: 'Alice' },
      content: 'Line 1 |\nLine 2   with extra spaces and a very long ending that should be truncated cleanly',
    },
  }, 40);
  assert.match(ctx, /^Alice:"Line 1 Line 2.*…"$/);
  assert.doesNotMatch(ctx, /\n|\|/);

  const attCtx = extractReplyContext({
    referenced_message: {
      author: { username: 'Bob' },
      content: '',
      attachments: [{ filename: 'policy.pdf' }, { filename: 'chart.png' }],
    },
  });
  assert.equal(attCtx, 'Bob:"[2 attachments]"');

  const env = createEnvelope({
    channel: 'discord:#shared',
    source_type: 'human',
    sender: { id: 'u1', name: 'Alice', role: 'partner' },
    target: 'finance',
    msg_id: 'm2',
    reply_to: 'm1',
    content: 'What is the waiting period?',
    meta: { discord_channel_id: 'ch1', reply_to_ctx: attCtx },
  });
  const out = formatInboundBatch([env]);
  assert.match(out, /reply_to=m1 \| reply_ctx=Bob:"\[2 attachments\]" \| ch_id=ch1/);

  // Mention-only wrapper around an Embed card falls back to embeds[0].title / description
  const mentionEmbedCtx = extractReplyContext({
    referenced_message: {
      author: { global_name: 'AlertBot' },
      content: '<@123456> <@&999>',
      embeds: [{ title: 'Daily Risk Report', description: '2 items pending\nextra detail' }],
    },
  });
  assert.equal(mentionEmbedCtx, 'AlertBot:"Daily Risk Report — 2 items pending extra detail"');

  const emptyContentEmbedCtx = extractReplyContext({
    referenced_message: {
      author: { username: 'Notifier' },
      content: '',
      embeds: [{ title: 'Alert Card' }],
    },
  });
  assert.equal(emptyContentEmbedCtx, 'Notifier:"Alert Card"');

  // Normal non-mention text still takes precedence over embed
  const textWithEmbedCtx = extractReplyContext({
    referenced_message: {
      author: { username: 'Alice' },
      content: 'Look at this link',
      embeds: [{ title: 'Ignored Embed Title' }],
    },
  });
  assert.equal(textWithEmbedCtx, 'Alice:"Look at this link"');
});

test('discord groupBindingsByToken pools multiple channels sharing a bot token into one connection', () => {
  const bindings = [
    { agent: 'main-agent', channel_id: 'c1', bot_token_ref: 'ref:botA', enabled: true },
    { agent: 'sub-agent', channel_id: 'c2', bot_token_ref: 'ref:botA_alias', enabled: true },
    { agent: 'disabled-agent', channel_id: 'c3', bot_token_ref: 'ref:botA', enabled: false },
    { agent: 'other-agent', channel_id: 'c4', bot_token_ref: 'ref:botB', enabled: true },
  ];
  const resolver = (ref) => (ref.startsWith('ref:botA') ? 'TOKEN_A' : 'TOKEN_B');
  const groups = groupBindingsByToken(bindings, resolver);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].token, 'TOKEN_A');
  assert.equal(groups[0].bindings.length, 2);
  assert.deepEqual(groups[0].bindings.map((b) => b.agent), ['main-agent', 'sub-agent']);
  assert.equal(groups[0].tokenRefs.has('ref:botA'), true);
  assert.equal(groups[0].tokenRefs.has('ref:botA_alias'), true);
  assert.equal(groups[1].token, 'TOKEN_B');
  assert.equal(groups[1].bindings.length, 1);
});

test('DiscordChannelAdapter.send() uploads multipart attachments, retries 429, and adds reactions against live HTTP server', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-http-e2e-'));
  const attPath = path.join(tmp, 'report.txt');
  fs.writeFileSync(attPath, 'HELLO_MULTIPART_ATTACHMENT_BODY\n');

  let postAttempts = 0;
  let capturedPostBody = '';
  let capturedPostHeaders = null;
  let capturedReactionUrl = '';

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && req.url === '/channels/ch123/messages') {
      postAttempts++;
      if (postAttempts === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.5' });
        res.end(JSON.stringify({ message: 'rate limited', retry_after: 0.5 }));
        return;
      }
      capturedPostBody = body;
      capturedPostHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_999' }));
      return;
    }

    if (req.method === 'PUT' && req.url?.startsWith('/channels/ch123/messages/m_orig/reactions/')) {
      capturedReactionUrl = req.url;
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    process.env.__AGENT_RELAY_HTTP_TOKEN = 'test-bot-token';
    const adapter = new DiscordChannelAdapter();
    const config = {
      channels: {
        discord: {
          enabled: true,
          bindings: [{ agent: 'alpha', channel_id: 'ch123', bot_token_ref: 'env:__AGENT_RELAY_HTTP_TOKEN', enabled: true }],
        },
      },
    };
    const result = await adapter.send({
      config,
      agent: 'alpha',
      body: 'See attached report',
      replyTo: 'm_orig',
      react: '✅',
      attachments: [attPath],
      apiBase,
    });
    assert.equal(result.ok, true);
    assert.equal(postAttempts, 2);
    assert.equal(result.msg_ids[0], 'msg_999');
    assert.equal(result.reacted, '✅');
    assert.equal(capturedPostHeaders.authorization, 'Bot test-bot-token');
    assert.match(capturedPostHeaders['content-type'], /^multipart\/form-data/);
    assert.match(capturedPostBody, /See attached report/);
    assert.match(capturedPostBody, /"message_id":"m_orig"/);
    assert.match(capturedPostBody, /report\.txt/);
    assert.match(capturedPostBody, /HELLO_MULTIPART_ATTACHMENT_BODY/);
    assert.match(capturedReactionUrl, /reactions\/%E2%9C%85\/@me$/);
  } finally {
    delete process.env.__AGENT_RELAY_HTTP_TOKEN;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildPrivateChannelOverwrites deduplicates IDs and includes SEND_VOICE_MESSAGES permission bit', () => {
  const overwrites = buildPrivateChannelOverwrites({
    guildId: 'g1',
    botUserId: 'bot_99',
    allowUsers: ['u1', 'u2', 'u1', 'bot_99', ''],
    allowRoles: ['g1', 'role_1', 'role_1'],
  });

  // 1 @everyone deny + 1 deduped role + 3 deduped users (u1, u2, bot_99)
  assert.equal(overwrites.length, 5);
  assert.deepEqual(overwrites[0], {
    id: 'g1',
    type: 0,
    allow: '0',
    deny: String(DISCORD_PERM_VIEW_CHANNEL),
  });
  const roleOw = overwrites.find((o) => o.type === 0 && o.id === 'role_1');
  assert.ok(roleOw);
  assert.equal(roleOw.allow, String(DISCORD_PERM_MEMBER_DEFAULT));

  const botOw = overwrites.find((o) => o.type === 1 && o.id === 'bot_99');
  assert.ok(botOw);
  const allowBits = BigInt(botOw.allow);
  assert.notEqual(allowBits & (1n << 10n), 0n); // VIEW_CHANNEL
  assert.notEqual(allowBits & (1n << 11n), 0n); // SEND_MESSAGES
  assert.notEqual(allowBits & (1n << 46n), 0n); // SEND_VOICE_MESSAGES (64-bit)
});

test('DiscordChannelAdapter createChannel resolves category by name, sets 64-bit private voice-enabled overwrites, enforces idempotency, and reports 403 clearly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-discord-provision-'));
  const prevToken = process.env.TEST_PROVISION_TOKEN;
  process.env.TEST_PROVISION_TOKEN = 'mock-provision-token';

  const channelsState = [
    { id: 'cat_1', name: 'Shared Family', type: 4, position: 1, parent_id: null },
    { id: 'ch_existing', name: 'general', type: 0, position: 0, parent_id: null },
  ];
  const requests = [];
  let force403 = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const jsonBody = rawBody ? JSON.parse(rawBody) : null;
    requests.push({ method: req.method, url: req.url, body: jsonBody });

    if (req.url === '/users/@me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot_99', username: 'relay-bot' }));
      return;
    }
    if (req.url === '/users/@me/guilds' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'g1', name: 'Test Guild' }]));
      return;
    }
    if (req.url === '/guilds/g1/channels' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(channelsState));
      return;
    }
    if (req.url === '/guilds/g1/channels' && req.method === 'POST') {
      if (force403) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Missing Permissions', code: 50013 }));
        return;
      }
      const created = {
        id: `ch_${channelsState.length + 1}`,
        name: jsonBody.name,
        type: jsonBody.type,
        parent_id: jsonBody.parent_id || null,
        permission_overwrites: (jsonBody.permission_overwrites || []).filter((ow) => ow.id !== 'u_nonmember'),
      };
      channelsState.push(created);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }
    if (req.url?.startsWith('/channels/') && req.url?.includes('/permissions/') && req.method === 'PUT') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    const adapter = new DiscordChannelAdapter();
    const cfg = { users: {}, agents: {}, channels: { discord: { bindings: [] } } };

    // 1. Create private channel resolving category case-insensitively
    const first = await adapter.createChannel({
      config: cfg,
      tokenRef: 'env:TEST_PROVISION_TOKEN',
      name: 'family-budget',
      category: 'shared family',
      isPrivate: true,
      allowUsers: ['u1', 'u2'],
      allowRoles: ['role_1'],
      apiBase,
    });
    assert.equal(first.created, true);
    assert.equal(first.guildId, 'g1');
    assert.equal(first.channel.parent_id, 'cat_1');
    assert.equal(first.overwrites.length, 5);
    assert.notEqual(BigInt(first.overwrites.find((o) => o.id === 'u2').allow) & (1n << 46n), 0n);

    // 2. Idempotent second call must not issue POST /guilds/g1/channels
    const postsBefore = requests.filter((r) => r.method === 'POST').length;
    const second = await adapter.createChannel({
      config: cfg,
      tokenRef: 'env:TEST_PROVISION_TOKEN',
      name: 'family-budget',
      category: 'Shared Family',
      isPrivate: true,
      allowUsers: ['u1'],
      apiBase,
    });
    assert.equal(second.created, false);
    assert.equal(second.channel.id, first.channel.id);
    assert.equal(requests.filter((r) => r.method === 'POST').length, postsBefore);

    // 3. Grant additional access via PUT /channels/:id/permissions/:target
    const granted = await adapter.grantChannelAccess({
      config: cfg,
      tokenRef: 'env:TEST_PROVISION_TOKEN',
      channelId: first.channel.id,
      allowUsers: ['u3'],
      apiBase,
    });
    assert.equal(granted.updated.length, 1);
    assert.equal(requests.some((r) => r.method === 'PUT' && r.url === `/channels/${first.channel.id}/permissions/u3`), true);

    // 4. End-to-end CLI smoke test without existing config.json + dropped-overwrite warning (async execFile so local HTTP server event loop runs)
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
    const cliRun = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          cliPath,
          'discord',
          'create-channel',
          '--token-ref',
          'env:TEST_PROVISION_TOKEN',
          '--api-base',
          apiBase,
          '--category',
          'shared family',
          '--name',
          'cli-private-room',
          '--private',
          '--allow-user',
          'u1',
          '--allow-user',
          'u_nonmember',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, AGENT_RELAY_CONFIG: path.join(tmp, 'missing-config.json') },
        },
        (err, stdout, stderr) => {
          if (err) {
            err.message += `\nstderr: ${stderr}`;
            return reject(err);
          }
          resolve({ stdout, stderr });
        }
      );
    });
    assert.match(cliRun.stdout, /^created guild=g1 channel_id=ch_\d+ name=cli-private-room /);
    assert.match(cliRun.stderr, /warning: Discord silently dropped permission overwrites for \[user:u_nonmember\]/);

    // 5. 403 permission error surfaces actionable Manage Channels + Manage Permissions hint
    force403 = true;
    await assert.rejects(
      adapter.createChannel({
        config: cfg,
        tokenRef: 'env:TEST_PROVISION_TOKEN',
        name: 'blocked-room',
        isPrivate: true,
        allowUsers: ['u1'],
        apiBase,
      }),
      /Manage Channels.*Manage Permissions/
    );
  } finally {
    if (prevToken === undefined) delete process.env.TEST_PROVISION_TOKEN;
    else process.env.TEST_PROVISION_TOKEN = prevToken;
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DiscordChannelAdapter.send() enables replied_user ping by default, respects ping_on_reply=false, and formats proactive mentions for plain & embed messages', async () => {
  const prevTok = process.env.TEST_BADGE_TOKEN;
  process.env.TEST_BADGE_TOKEN = 'mock-badge-token';
  const postedPayloads = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/channels/c_ping/messages' && req.method === 'POST') {
      postedPayloads.push({ ch: 'c_ping', data: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `m_${postedPayloads.length}` }));
      return;
    }
    if (req.url === '/channels/c_quiet/messages' && req.method === 'POST') {
      postedPayloads.push({ ch: 'c_quiet', data: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `m_${postedPayloads.length}` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;

  try {
    const adapter = new DiscordChannelAdapter();
    const cfg = {
      users: {
        10001: { name: 'OwnerUser', role: 'owner', allowed_agents: ['*'] },
        10002: { name: 'PartnerUser', role: 'partner', allowed_agents: ['shared'] },
      },
      channels: {
        discord: {
          bindings: [
            {
              agent: 'chief',
              channel_id: 'c_ping',
              bot_token_ref: 'env:TEST_BADGE_TOKEN',
              default_mention_users: ['10001'],
            },
            {
              agent: 'quiet-bot',
              channel_id: 'c_quiet',
              bot_token_ref: 'env:TEST_BADGE_TOKEN',
              ping_on_reply: false,
            },
          ],
        },
      },
    };

    assert.deepEqual(resolveMentionUserIds(cfg, ['owner', '10002', 'OwnerUser']), ['10001', '10002']);

    // 1. Reply defaults to replied_user: true and skips default_mention_users
    await adapter.send({ config: cfg, agent: 'chief', body: 'Direct reply', replyTo: 'orig_1', apiBase });
    assert.deepEqual(postedPayloads[0].data.allowed_mentions, { parse: ['users'], replied_user: true });
    assert.equal(postedPayloads[0].data.content, 'Direct reply');

    // 2. Explicit ping_on_reply: false mutes reply ping
    await adapter.send({ config: cfg, agent: 'quiet-bot', body: 'Quiet reply', replyTo: 'orig_2', apiBase });
    assert.deepEqual(postedPayloads[1].data.allowed_mentions, { parse: ['users'], replied_user: false });

    // 3. Proactive plain push uses default_mention_users when no replyTo and no explicit mentions
    await adapter.send({ config: cfg, agent: 'chief', body: 'Daily summary', apiBase });
    assert.equal(postedPayloads[2].data.content, '<@10001>\nDaily summary');
    assert.deepEqual(postedPayloads[2].data.allowed_mentions, { parse: ['users'] });

    // 4. Proactive embed push puts <@id> in top-level content with explicit alias mention
    await adapter.send({
      config: cfg,
      agent: 'chief',
      body: 'Alert body',
      title: 'Alert Title',
      plain: false,
      mentions: ['partner'],
      apiBase,
    });
    assert.equal(postedPayloads[3].data.content, '<@10002>');
    assert.equal(postedPayloads[3].data.embeds[0].title, 'Alert Title');
    assert.deepEqual(postedPayloads[3].data.allowed_mentions, { parse: ['users'] });
  } finally {
    if (prevTok === undefined) delete process.env.TEST_BADGE_TOKEN;
    else process.env.TEST_BADGE_TOKEN = prevTok;
    server.close();
  }
});

test('computeChannelPermissions handles role base bits, ADMINISTRATOR bypass, and 64-bit SEND_VOICE_MESSAGES overwrites', () => {
  const textBits = String(
    (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 15n) | (1n << 16n) | (1n << 6n)
  );
  // Base grants text only; user overwrite adds 64-bit SEND_VOICE_MESSAGES
  const permsWithVoice = computeChannelPermissions({
    guildId: 'g1',
    botUserId: 'bot1',
    botRoleIds: ['r_bot'],
    guildRoles: [
      { id: 'g1', permissions: '0' },
      { id: 'r_bot', permissions: textBits },
    ],
    overwrites: [
      { id: 'g1', type: 0, allow: '0', deny: String(DISCORD_PERM_VIEW_CHANNEL) },
      { id: 'bot1', type: 1, allow: String(DISCORD_PERM_VIEW_CHANNEL | DISCORD_PERM_SEND_VOICE), deny: '0' },
    ],
  });
  assert.deepEqual(missingChannelPermissions(permsWithVoice, { checkVoice: true }), {
    missingRequired: [],
    missingVoice: false,
  });

  // Missing SEND_VOICE_MESSAGES without user overwrite
  const permsNoVoice = computeChannelPermissions({
    guildId: 'g1',
    botUserId: 'bot1',
    botRoleIds: ['r_bot'],
    guildRoles: [
      { id: 'g1', permissions: '0' },
      { id: 'r_bot', permissions: textBits },
    ],
    overwrites: [],
  });
  assert.deepEqual(missingChannelPermissions(permsNoVoice, { checkVoice: true }), {
    missingRequired: [],
    missingVoice: true,
  });

  // ADMINISTRATOR bypasses channel denies
  const adminPerms = computeChannelPermissions({
    guildId: 'g1',
    botUserId: 'bot1',
    botRoleIds: ['r_admin'],
    guildRoles: [
      { id: 'g1', permissions: '0' },
      { id: 'r_admin', permissions: String(DISCORD_PERM_ADMIN) },
    ],
    overwrites: [{ id: 'g1', type: 0, allow: '0', deny: String(DISCORD_PERM_VIEW_CHANNEL) }],
  });
  assert.deepEqual(missingChannelPermissions(adminPerms, { checkVoice: true }), {
    missingRequired: [],
    missingVoice: false,
  });
});

test('Discord Thread lifecycle and hot dynamic bindings route replies without daemon restart and clean up cleanly', async () => {
  const http = await import('node:http');
  const { DiscordChannelAdapter, resolveDiscordBinding } = await import('../src/adapters/channel/discord.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-thread-'));
  const requests = [];
  let server = null;
  const origEnvToken = process.env.RELAY_TEST_THREAD_TOKEN;
  process.env.RELAY_TEST_THREAD_TOKEN = 'mock-thread-bot-token';

  try {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        requests.push({ method: req.method, url: req.url, body });

        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/channels/1001/threads') {
          res.end(JSON.stringify({ id: '9001', parent_id: '1001', name: body.name, type: body.type }));
          return;
        }
        if (req.method === 'POST' && req.url === '/channels/1001/messages/555/threads') {
          res.end(JSON.stringify({ id: '9002', parent_id: '1001', name: body.name, type: 11 }));
          return;
        }
        if (req.method === 'POST' && (req.url === '/channels/9001/messages' || req.url === '/channels/9002/messages')) {
          res.end(JSON.stringify({ id: String(8000 + requests.length), channel_id: req.url.split('/')[2] }));
          return;
        }
        if (req.method === 'PATCH' && req.url === '/channels/9001') {
          res.end(
            JSON.stringify({
              id: '9001',
              thread_metadata: { archived: Boolean(body.archived), locked: Boolean(body.locked) },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'unexpected endpoint' }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const apiBase = `http://127.0.0.1:${server.address().port}`;
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const cli = path.resolve('bin/agent-relay.mjs');

    const config = {
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      defaults: { max_hops: 3 },
      agents: {
        parent: { name: 'Parent Lead', runtime: 'wait-queue' },
        sub1: { name: 'Sub Lead 1', runtime: 'wait-queue' },
        sub2: { name: 'Sub Lead 2', runtime: 'wait-queue' },
      },
      users: {
        '777': { name: 'Owner', role: 'owner', allowed_agents: ['*'] },
      },
      channels: {
        discord: {
          enabled: true,
          bindings: [
            {
              agent: 'parent',
              channel_id: '1001',
              label: 'discord:#parent',
              bot_token_ref: 'env:RELAY_TEST_THREAD_TOKEN',
              allowed_roles: ['owner'],
              require_mention: false,
              ping_on_reply: true,
            },
          ],
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const runCli = (args) =>
      new Promise((resolve, reject) => {
        execFile(process.execPath, [cli, ...args], { encoding: 'utf8' }, (err, stdout, stderr) =>
          err ? reject(new Error(stderr || err.message)) : resolve(stdout)
        );
      });

    const outCreate = await runCli([
      'discord',
      'create-thread',
      '--config',
      cfgPath,
      '--agent',
      'parent',
      '--name',
      'sub-task-alpha',
      '--bind',
      'sub1',
      '--starter',
      'Thread starter message',
      '--api-base',
      apiBase,
    ]);
    assert.match(outCreate, /created_thread thread_id=9001 parent=1001 name=sub-task-alpha private=false bound=sub1/);

    const createReq = requests.find((r) => r.method === 'POST' && r.url === '/channels/1001/threads');
    assert.equal(createReq.body.type, 11);
    assert.equal(createReq.body.auto_archive_duration, 10080);
    await runCli(['discord', 'create-thread', '--config', cfgPath, '--agent', 'parent', '--name', 'daily',
      '--auto-archive-minutes', '1440', '--api-base', apiBase]);
    assert.equal(requests.findLast(r => r.url === '/channels/1001/threads').body.auto_archive_duration, 1440);
    const starterReq = requests.find((r) => r.method === 'POST' && r.url === '/channels/9001/messages');
    assert.equal(starterReq.body.content, 'Thread starter message');

    // Hot-reload verification: existing store instance picks up dynamic binding created by separate CLI process
    const resolved = resolveDiscordBinding(config, 'sub1', '', store);
    assert.equal(resolved.channel_id, '9001');
    assert.equal(resolved.bot_token_ref, 'env:RELAY_TEST_THREAD_TOKEN');
    assert.deepEqual(resolved.allowed_roles, ['owner']);

    const adapter = new DiscordChannelAdapter();
    const sent = await adapter.send({
      config,
      store,
      agent: 'sub1',
      body: 'Reply straight into bound thread',
      apiBase,
    });
    assert.equal(sent.channel_id, '9001');

    const statusOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'status', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(statusOut.channels.discord.dynamic_bindings, 1);

    await assert.rejects(
      () =>
        adapter.createThread({
          config,
          store,
          agent: 'parent',
          name: 'bad-combo',
          isPrivate: true,
          fromMessageId: '555',
          apiBase,
        }),
      /cannot create a --private thread from --from-message/
    );

    const outFromMsg = await runCli([
      'discord',
      'create-thread',
      '--config',
      cfgPath,
      '--agent',
      'parent',
      '--name',
      'from-msg-beta',
      '--from-message',
      '555',
      '--bind',
      'sub2',
      '--slug', 'review',
      '--owner', 'parent',
      '--cwd', tmp,
      '--trust-domain', 'lab',
      '--api-base',
      apiBase,
    ]);
    assert.match(outFromMsg, /created_thread thread_id=9002/);
    assert.equal(store.readDynamicBindings().length, 2);

    const clone = store.findCloneByThread('discord:thread:9002', { runtimeAgent: 'sub2' });
    assert.equal(clone.clone_id, 'parent/review');
    assert.equal(clone.cwd, tmp);
    assert.equal(clone.trust_domain, 'lab');

    // Unregister sub2 automatically cleans up its dangling dynamic binding
    await runCli(['unregister', '--config', cfgPath, '--id', 'sub2']);
    assert.equal(store.readDynamicBindings().length, 1);

    const outArchive = await runCli([
      'discord',
      'archive-thread',
      '--config',
      cfgPath,
      '--agent',
      'parent',
      '--thread-id',
      '9001',
      '--summary',
      'Task done cleanly',
      '--api-base',
      apiBase,
    ]);
    assert.match(outArchive, /archived_thread thread_id=9001 archived=true locked=false unbound=sub1/);
    const patchReq = requests.find((r) => r.method === 'PATCH' && r.url === '/channels/9001');
    assert.deepEqual(patchReq.body, { archived: true });
    assert.equal(store.readDynamicBindings().length, 0);
  } finally {
    if (origEnvToken === undefined) delete process.env.RELAY_TEST_THREAD_TOKEN;
    else process.env.RELAY_TEST_THREAD_TOKEN = origEnvToken;
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Discord 0-token slash commands sync cleanly, enforce authorization & deferred ACK on /quota, and answer /status locally', async () => {
  const http = await import('node:http');
  const {
    EPHEMERAL_FLAG,
    INTERACTION_CALLBACK_CHANNEL_MESSAGE,
    INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE,
    INTERACTION_CALLBACK_PONG,
    authorizeSlashInteraction,
    buildGuildSlashCommands,
    handleDiscordInteraction,
  } = await import('../src/adapters/channel/discord-interactions.mjs');
  const { discordRest } = await import('../src/adapters/channel/discord.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-slash-'));
  const calls = [];
  let server = null;
  const origEnvToken = process.env.RELAY_TEST_SLASH_TOKEN;
  process.env.RELAY_TEST_SLASH_TOKEN = 'mock-slash-bot-token';

  try {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        calls.push({ method: req.method, url: req.url, body });

        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && req.url === '/applications/@me') {
          res.end(JSON.stringify({ id: '4444' }));
          return;
        }
        if (req.url === '/applications/4444/commands') {
          res.end(JSON.stringify(req.method === 'GET' ? [{ name: 'legacy' }] : body));
          return;
        }
        if (req.method === 'PUT' && req.url === '/applications/4444/guilds/2222/commands') {
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === 'POST' && req.url.startsWith('/interactions/')) {
          res.statusCode = 204;
          res.end('');
          return;
        }
        if (req.method === 'PATCH' && req.url.startsWith('/webhooks/4444/')) {
          res.end(JSON.stringify({ id: '9999', embeds: body.embeds }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const apiBase = `http://127.0.0.1:${server.address().port}`;
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const cli = path.resolve('bin/agent-relay.mjs');

    assert.throws(() => buildGuildSlashCommands(['invalid_cmd']), /unknown slash command/);
    assert.deepEqual(buildGuildSlashCommands(['quota'], { clear: true }), []);

    const config = {
      configPath: cfgPath,
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      defaults: { max_hops: 3 },
      agents: {
        coord: { name: 'Coordinator', runtime: 'wait-queue' },
      },
      users: {
        '777': { name: 'Owner', role: 'owner', allowed_agents: ['*'] },
        '888': { name: 'Guest', role: 'guest', allowed_agents: ['guest-bot'] },
      },
      channels: {
        discord: {
          enabled: true,
          bindings: [
            {
              agent: 'coord',
              channel_id: '1001',
              bot_token_ref: 'env:RELAY_TEST_SLASH_TOKEN',
            },
          ],
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const syncOut = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, 'discord', 'sync-commands', '--config', cfgPath, '--agent', 'coord', '--guild', '2222', '--api-base', apiBase],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))
      );
    });
    assert.match(syncOut, /synced_commands app=4444 guild=2222 cleared=false commands=\/quota,\/status/);
    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/applications/4444/guilds/2222/commands');
    assert.deepEqual(putCall.body.map(c => c.name), ['quota', 'status', 'task', 'switch']);

    const cleanup = await new Promise((resolve, reject) => {
      execFile(process.execPath, [cli, 'discord', 'sync-commands', '--config', cfgPath,
        '--token-ref', 'env:RELAY_TEST_SLASH_TOKEN', '--clear-global', '--api-base', apiBase, '--json'],
      { timeout: 5000 }, (err, stdout) => err ? reject(err) : resolve(stdout));
    });
    const report = JSON.parse(cleanup);
    assert.deepEqual(report.global_before, { count: 1, names: ['legacy'] });
    assert.equal(report.global_after, 0);
    assert.deepEqual(report.commands, []);
    assert.equal(calls.filter(c => c.url.includes('/guilds/')).length, 1);
    assert.equal(authorizeSlashInteraction(config, '777').ok, true);
    assert.equal(authorizeSlashInteraction(config, '888').ok, false);

    // PING
    const pingRes = await handleDiscordInteraction({
      interaction: { id: 'int-0', token: 'tok-0', type: 1 },
      initConfig: config,
      token: 'mock-slash-bot-token',
      store,
      apiBase,
      rest: discordRest,
    });
    assert.equal(pingRes.type, 'ping');
    assert.equal(calls[calls.length - 1].body.type, INTERACTION_CALLBACK_PONG);

    // Unauthorized guest caller -> immediate ephemeral deny
    const denyRes = await handleDiscordInteraction({
      interaction: { id: 'int-1', token: 'tok-1', type: 2, member: { user: { id: '888' } }, data: { name: 'status' } },
      initConfig: config,
      token: 'mock-slash-bot-token',
      store,
      apiBase,
      rest: discordRest,
    });
    assert.equal(denyRes.authorized, false);
    assert.equal(calls[calls.length - 1].body.data.flags, EPHEMERAL_FLAG);

    // /status (default ephemeral)
    await handleDiscordInteraction({
      interaction: { id: 'int-2', token: 'tok-2', type: 2, member: { user: { id: '777' } }, data: { name: 'status' } },
      initConfig: config,
      token: 'mock-slash-bot-token',
      store,
      apiBase,
      rest: discordRest,
    });
    const statusCallback = calls.find((c) => c.url === '/interactions/int-2/tok-2/callback');
    assert.equal(statusCallback.body.type, INTERACTION_CALLBACK_CHANNEL_MESSAGE);
    assert.equal(statusCallback.body.data.flags, EPHEMERAL_FLAG);
    assert.match(statusCallback.body.data.embeds[0].title, /运行状态总览/);
    assert.match(statusCallback.body.data.embeds[0].description, /• Coordinator — 🔴 离线/);
    assert.doesNotMatch(statusCallback.body.data.embeds[0].description, /`coord`/);

    // /quota (private deferred ACK type=5, then PATCH @original)
    await handleDiscordInteraction({
      interaction: {
        id: 'int-3',
        token: 'tok-3',
        application_id: '4444',
        type: 2,
        member: { user: { id: '777' } },
        data: { name: 'quota', options: [{ name: 'engine', value: 'codex' }, { name: 'public', value: true }] },
      },
      initConfig: config,
      token: 'mock-slash-bot-token',
      store,
      apiBase,
      rest: discordRest,
      collectQuotaFn: async ({ engines }) => {
        assert.equal(engines, undefined);
        return {
          checked_at: '2026-12-16T00:00:00.000Z',
          engines: {
            codex: {
              status: 'ok',
              source: 'session_log',
              observed_at: '2026-12-16T00:00:00.000Z',
              age_seconds: 5,
              plan_type: 'pro',
              windows: [{ id: 'primary', window_minutes: 300, remaining_percent: 88 }],
            },
          },
        };
      },
    });
    const quotaAck = calls.find((c) => c.url === '/interactions/int-3/tok-3/callback');
    const quotaPatch = calls.find((c) => c.url === '/webhooks/4444/tok-3/messages/@original');
    assert.equal(quotaAck.body.type, INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE);
    assert.equal(quotaAck.body.data.flags, 64);
    assert.match(quotaPatch.body.embeds[0].title, /AI 额度总览 · 08:00/);
    assert.match(quotaPatch.body.embeds[0].description, /\*\*⚡ Codex Pro\*\*\n🟩{9}⬜ \*\*88%\*\*/u);

    // Phase 2 hook reservation (MESSAGE_COMPONENT type=3)
    const compRes = await handleDiscordInteraction({
      interaction: {
        id: 'int-4',
        token: 'tok-4',
        type: 3,
        member: { user: { id: '777' } },
        data: { custom_id: 'approve:task-1' },
      },
      initConfig: config,
      token: 'mock-slash-bot-token',
      store,
      apiBase,
      rest: discordRest,
    });
    assert.equal(compRes.type, 'component');
    assert.equal(compRes.custom_id, 'approve:task-1');
  } finally {
    if (origEnvToken === undefined) delete process.env.RELAY_TEST_SLASH_TOKEN;
    else process.env.RELAY_TEST_SLASH_TOKEN = origEnvToken;
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Discord Threads isolate push runtime thread_sessions, inherit_parent_threads covers sub-threads & Forum posts, and deletion cleans up sessions', async () => {
  const http = await import('node:http');
  const { DiscordChannelAdapter, cleanupThreadState, matchDiscordInboundBindings } = await import(
    '../src/adapters/channel/discord.mjs'
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-thread-push-'));
  const postedMsgs = [];
  let server = null;
  const origEnvToken = process.env.RELAY_TEST_INHERIT_TOKEN;
  process.env.RELAY_TEST_INHERIT_TOKEN = 'mock-inherit-bot-token';

  try {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        postedMsgs.push({ method: req.method, url: req.url, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: String(7000 + postedMsgs.length), channel_id: req.url.split('/')[2] }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const apiBase = `http://127.0.0.1:${server.address().port}`;
    const stateDir = path.join(tmp, 'state');
    const mockAgy = path.join(tmp, 'mock-agy.mjs');
    const captureLog = path.join(tmp, 'agy-calls.jsonl');

    fs.writeFileSync(
      mockAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const rIdx = argv.indexOf('-r');
const resumed = rIdx >= 0 ? argv[rIdx + 1] : '';
const pArg = argv.find((a) => a.startsWith('-p=')) || '';
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv, resumed, pArg }) + '\\n');
const chMatch = pArg.match(/ch_id=([^\\s|\\]]+)/);
const cid = chMatch ? chMatch[1] : 'unknown';
const outSid = resumed || ('agy-sid-' + cid.replace(/[^a-zA-Z0-9_-]/g, '-'));
console.log(JSON.stringify({ session_id: outSid, result: 'Reply for ' + cid }));
`,
      { mode: 0o755 }
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const tokenRefs = new Set(['env:RELAY_TEST_INHERIT_TOKEN']);
    const staticBindings = [
      {
        agent: 'parent-lead',
        channel_id: '1001',
        label: 'discord:#parent-room',
        bot_token_ref: 'env:RELAY_TEST_INHERIT_TOKEN',
        inherit_parent_threads: true,
      },
      {
        agent: 'forum-lead',
        channel_id: '1500',
        label: 'discord:#forum-wall',
        bot_token_ref: 'env:RELAY_TEST_INHERIT_TOKEN',
        inherit_parent_threads: true,
      },
      {
        agent: 'strict-lead',
        channel_id: '2001',
        label: 'discord:#strict-room',
        bot_token_ref: 'env:RELAY_TEST_INHERIT_TOKEN',
      },
    ];
    await store.upsertDynamicBinding({
      channel_id: '9001',
      parent_channel_id: '1001',
      parent_agent: 'parent-lead',
      agent: 'agy-worker',
      label: 'discord:#parent-room/sub-9001',
      bot_token_ref: 'env:RELAY_TEST_INHERIT_TOKEN',
    });

    const threadParentCache = new Map([
      ['9001', { parentId: '1001', type: 11, archived: false }], // also has explicit dynamic binding
      ['9002', { parentId: '1001', type: 11, archived: false }], // unbound sub-thread under parent-lead
      ['9003', { parentId: '1500', type: 11, archived: false }], // unbound Forum type=15 post under forum-lead
      ['9004', { parentId: '2001', type: 11, archived: false }], // unbound sub-thread under strict-lead (inherit=false)
    ]);

    const allLive = [...staticBindings, ...store.readDynamicBindings()];

    // Explicit dynamic binding wins over inherit_parent_threads on parent 1001
    const m1 = matchDiscordInboundBindings({ channelId: '9001', tokenRefs, allLiveBindings: allLive, threadParentCache });
    assert.equal(m1.length, 1);
    assert.equal(m1[0].binding.agent, 'agy-worker');
    assert.equal(m1[0].inheritedFromParent, false);

    // Unbound child thread inherits parent-lead
    const m2 = matchDiscordInboundBindings({ channelId: '9002', tokenRefs, allLiveBindings: allLive, threadParentCache });
    assert.equal(m2.length, 1);
    assert.equal(m2[0].binding.agent, 'parent-lead');
    assert.equal(m2[0].inheritedFromParent, true);
    assert.equal(m2[0].parentChannelId, '1001');

    // Unbound Forum post inherits forum-lead
    const m3 = matchDiscordInboundBindings({ channelId: '9003', tokenRefs, allLiveBindings: allLive, threadParentCache });
    assert.equal(m3.length, 1);
    assert.equal(m3[0].binding.agent, 'forum-lead');
    assert.equal(m3[0].inheritedFromParent, true);

    // Unbound child thread under strict parent (inherit_parent_threads omitted) is ignored
    const m4 = matchDiscordInboundBindings({ channelId: '9004', tokenRefs, allLiveBindings: allLive, threadParentCache });
    assert.equal(m4.length, 0);

    // Outbound send for inherited thread posts directly to thread 9003 (not parent 1500)
    const cfg = {
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      defaults: { max_hops: 3 },
      agents: {
        'parent-lead': { name: 'Parent Lead', runtime: 'wait-queue' },
        'forum-lead': { name: 'Forum Lead', runtime: 'wait-queue' },
        'agy-worker': {
          name: 'Agy Worker',
          runtime: 'agy-cli',
          runtime_options: { command: mockAgy, cwd: tmp, output_format: 'json', sandbox: true },
        },
      },
      channels: { discord: { enabled: true, bindings: staticBindings } },
    };
    const discordAdapter = new DiscordChannelAdapter();
    const sentForum = await discordAdapter.send({
      config: cfg,
      store,
      agent: 'forum-lead',
      channelId: '9003',
      body: 'Reply directly inside Forum post 9003',
      apiBase,
    });
    assert.equal(sentForum.channel_id, '9003');
    assert.ok(postedMsgs.some((r) => r.method === 'POST' && r.url === '/channels/9003/messages'));

    // Capability A: two distinct Discord threads routed to the same agy-cli worker isolate thread_sessions
    const agyAdapter = getRuntimeAdapter('agy-cli');
    const mkThreadEnv = (tid, text) =>
      createEnvelope({
        channel: `discord:#parent-room/thread-${tid}`,
        source_type: 'human',
        sender: { id: '777', name: 'Owner', role: 'owner' },
        target: 'agy-worker',
        kind: 'message',
        thread_id: `discord:thread:${tid}`,
        content: text,
        meta: { discord_channel_id: tid, discord_parent_channel_id: '1001' },
      });

    await agyAdapter.deliver('agy-worker', cfg.agents['agy-worker'], mkThreadEnv('9001', 'Turn 1 on 9001'), store, {
      awaitCompletion: true,
    });
    await agyAdapter.deliver('agy-worker', cfg.agents['agy-worker'], mkThreadEnv('9005', 'Turn 1 on 9005'), store, {
      awaitCompletion: true,
    });
    await agyAdapter.deliver('agy-worker', cfg.agents['agy-worker'], mkThreadEnv('9001', 'Turn 2 on 9001'), store, {
      awaitCompletion: true,
    });

    const agyCalls = fs.readFileSync(captureLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(agyCalls.length, 3);
    assert.equal(agyCalls[0].resumed, '');
    assert.equal(agyCalls[1].resumed, ''); // 9005 starts clean instead of inheriting 9001's session
    assert.equal(agyCalls[2].resumed, 'agy-sid-9001'); // 9001 resumes its own session

    const stBefore = store.readListenerState('agy-worker');
    assert.ok(stBefore.thread_sessions['discord:thread:9001']);
    assert.ok(stBefore.thread_sessions['discord:thread:9005']);

    // Capability C: THREAD_DELETE / cleanupThreadState prunes binding + thread_sessions for 9001 only
    const cleaned = await cleanupThreadState({ store, threadId: '9001', reason: 'THREAD_DELETE' });
    assert.deepEqual(cleaned.unboundAgents, ['agy-worker']);
    assert.deepEqual(cleaned.prunedSessions, ['agy-worker']);

    const stAfter = store.readListenerState('agy-worker');
    assert.equal(stAfter.thread_sessions['discord:thread:9001'], undefined);
    assert.ok(stAfter.thread_sessions['discord:thread:9005']);
    assert.equal(store.readDynamicBindings().length, 0);
  } finally {
    if (origEnvToken === undefined) delete process.env.RELAY_TEST_INHERIT_TOKEN;
    else process.env.RELAY_TEST_INHERIT_TOKEN = origEnvToken;
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Discord socket and REST failures persist separately alongside the legacy stats total', async (t) => {
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-discord-stats-'));
  const cfg = path.join(tmp, 'config.json');
  const adapter = new DiscordChannelAdapter();
  const original = globalThis.WebSocket;
  t.after(() => {
    adapter.stop();
    globalThis.WebSocket = original;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
  fs.writeFileSync(cfg, JSON.stringify({ state_dir: tmp, attachment_dir: path.join(tmp, 'att') }));
  let socket;
  globalThis.WebSocket = class extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
  };
  adapter._startTokenGroup({ bindings: [] }, {}, store, () => {});
  socket.dispatchEvent(new Event('error'));
  for (const rest of [async () => ({ ok: false, status: 403 }), async () => { throw new Error('offline'); }]) {
    await assert.rejects(handleDiscordInteraction({
      interaction: { type: 1, id: 'ping', token: 'test' }, store, rest,
    }), /HTTP 403|offline/);
  }
  const stats = (...flags) => execFileSync(process.execPath, ['bin/agent-relay.mjs', 'stats', '--config', cfg, ...flags], { encoding: 'utf8' });
  const { totals } = JSON.parse(stats('--json'));
  assert.equal(totals.discord_ws_err, 1);
  assert.equal(totals.discord_rest_err, 2);
  assert.equal(totals.discord_error, 3);
  assert.match(stats(), /Discord: .* err=3 ws_err=1 rest_err=2/);
});

test('global cleanup snapshots names, clears only globals without a guild, and omits runtime arguments', async () => {
  const { syncGuildCommands, buildGuildSlashCommands } = await import('../src/adapters/channel/discord-interactions.mjs');
  const calls = [];
  const result = await syncGuildCommands({ clearGlobal: true, restJson: async (method, route, token, body) => {
    calls.push([method, route, body]);
    if (route === '/applications/@me') return { id: 'app' };
    return method === 'GET' ? [{ name: 'old' }] : [];
  } });
  assert.deepEqual(calls, [['GET', '/applications/@me', undefined], ['GET', '/applications/app/commands', undefined],
    ['PUT', '/applications/app/commands', []]]);
  assert.deepEqual(result.global_before, { count: 1, names: ['old'] });
  assert.equal(result.global_after, 0);
  assert.equal(result.global_cleared, true);
  const agents = { a: {}, ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['worker' + i, { runtime: 'codex-exec' }])) };
  const [def] = buildGuildSlashCommands(['switch'], { config: { agents } });
  assert.deepEqual(def.options, []);
});

function interactionFixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-discord-actions-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const initConfig = {
    users: { admin: { role: 'Owner', allowed_agents: ['*'] }, reader: { allowed_agents: ['*'] }, delegate: {} },
    channels: { discord: { slash_commands: { owner_users: ['delegate', 'unknown'] } } },
    agents: { worker: { runtime: 'codex-exec' }, next: { runtime: 'agy-cli' } },
    watchdog: { notify_agent: 'hub' },
  };
  const defaultCatalogFn = async (agentId, agentCfg) => {
    if (agentCfg?.runtime === 'agy-cli') {
      return {
        agentId, runtime: 'agy-cli', source: 'mock', defaultModel: 'gemini-4-carbon-medium',
        models: [
          { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (medium)', efforts: [], defaultEffort: '', embeddedEffort: 'medium', isDefault: true },
          { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (high)', efforts: [], defaultEffort: '', embeddedEffort: 'high', isDefault: false },
        ],
      };
    }
    return {
      agentId, runtime: agentCfg?.runtime || 'codex-exec', source: 'mock', defaultModel: 'gpt-6.3-astra',
      models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', embeddedEffort: '', isDefault: true },
      ],
    };
  };
  const defaultHandoffFn = async ({ store: s, clone }) => {
    fs.mkdirSync(s.managedHandoffsDir(), { recursive: true });
    const handoffPath = path.join(s.managedHandoffsDir(), `handoff-${clone.clone_id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.md`);
    fs.writeFileSync(handoffPath, '# AGENT_RELAY_HANDOFF\n\n## 当前目标\n测试交接\n');
    return { ok: true, handoffPath, managed: true, mode: 'session_summary', bytes: 64 };
  };
  const switchDrafts = new Map();
  const delivered = [];
  const invoke = async (name, options = {}, user = 'admin', agent = 'local', channel_id = 'room') => {
    const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
    const calls = [];
    const component = name.startsWith('relay:');
    await handleDiscordInteraction({
      initConfig, store, botBindings: [{ agent }],
      collectStatusFn: () => ({ daemon: { alive: false } }),
      collectQuotaFn: async ({ engines }) => {
        calls.push({ method: 'collect', engines });
        return { engines: {} };
      },
      getCatalogFn: options.getCatalogFn || defaultCatalogFn,
      buildHandoffFn: options.buildHandoffFn || defaultHandoffFn,
      switchDrafts,
      interaction: { id: 'interaction', application_id: 'app1', token: 'mock', user: { id: user }, channel_id,
        message: { id: 'card', components: options.rows, embeds: [{ title: 'Alert', description: 'details' }] },
        type: component ? 3 : 2,
        data: component ? { custom_id: name, values: options.values } : { name, options: Object.entries(options).map(([name, value]) => ({ name, value })) },
      },
      rest: async (method, route, token, body) => { calls.push({ method, route, body }); return { ok: true }; },
      deliver: async envelope => delivered.push(envelope),
    });
    return { ...calls[0].body, calls };
  };
  return { store, delivered, invoke, initConfig, switchDrafts };
}

const controls = res => res.data.components.flatMap(row => row.components);
const findId = (res, label) => controls(res).find(b => b.label?.includes(label)).custom_id;
const patched = res => ({ ...res, data: res.calls.findLast(c => c.method === 'PATCH').body });

test('all five commands use Chinese descriptions and no arguments', async () => {
  const { buildGuildSlashCommands } = await import('../src/adapters/channel/discord-interactions.mjs');
  const expected = {
    flow: '查看全队后台协作流水（点选筛选与翻页，仅自己可见）',
    task: '只读查看任务卡片（筛选、查看已归档与跳转，仅自己可见）',
    switch: '在当前任务线程内点选调整执行引擎、模型与思考强度（仅 Owner）',
    quota: '查看与点选切换各引擎实时额度（仅自己可见）',
    status: '查看守护进程、监听、队列与语音运行状态（仅自己可见）',
  };
  assert.deepEqual(buildGuildSlashCommands(Object.keys(expected)),
    Object.entries(expected).map(([name, description]) => ({ name, description, options: [] })));
});

test('task mobile card groups owners, sorts work and omits invalid activity times', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  Object.assign(initConfig.agents, {
    hub: { name: '📡 协调员' }, local: { name: '🧰 开发' }, empty: { name: '空组' },
    third: { name: 'grok-worker' },
  });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  store.readClones = () => [
    { owner: 'local', status: 'waiting', runtime_agent: 'next', updated_at: now + 60001 },
    { owner: 'local', status: 'failed', runtime_agent: 'third', name: '检查', updated_at: now - 3600000 },
    { owner: 'local', status: 'queued', runtime_agent: 'next', channel_id: '12', last_run_at: now - 86400000 },
    { owner: 'local', status: 'running', runtime_agent: 'worker', channel_id: '11',
      updated_at: now - 120000, last_run_at: now - 60000 },
    { owner: 'local', status: 'running', runtime_agent: 'worker', channel_id: '10', updated_at: now },
    { owner: 'beta', status: 'done', runtime_agent: 'grok-cli', name: '隐藏', slug: '隐藏' },
    { owner: 'alpha', status: 'done', runtime_agent: 'next', name: '整理', updated_at: Infinity },
    { owner: 'hub', status: 'archived', runtime_agent: 'worker', channel_id: '13', clone_id: 'hub/hidden' },
  ];
  const { data } = await invoke('task', { all: true }, 'reader', 'hub');
  assert.equal(data.flags, 64);
  assert.deepEqual(data.allowed_mentions, { parse: [] });
  assert.equal(data.components.length, 2);
  assert.equal(data.embeds[0].title, '📋 全部任务 · 7');
  assert.equal(data.embeds[0].description, [
    '🟢 执行中 2 · ⏳ 排队中 1 · 💤 待命中 1 · ✅ 已完成 2 · 🔴 执行失败 1',
    '**🧰 开发**', '🟢 <#10>', '　Codex · 执行中 · 刚刚', '🟢 <#11>', '　Codex · 执行中 · 1分钟前',
    '⏳ <#12>', '　AGY · 排队中 · 1天前', '🔴 检查', '　Grok · 执行失败 · 1小时前',
    '💤 未命名任务', '　AGY · 待命中', '**alpha**', '✅ 整理', '　AGY · 已完成',
    '**beta**', '✅ 未命名任务', '　Grok · 已完成',
  ].join('\n'));
  const single = await invoke('relay:task:owner:0:1', { values: ['alpha'] }, 'reader', 'hub');
  assert.equal(single.data.flags, undefined);
  assert.equal(single.data.embeds[0].description, '**alpha**\n✅ 整理\n　AGY · 已完成');
});

test('task truncation preserves whole links, rows, headings and omitted count', async t => {
  const { store, invoke } = interactionFixture(t);
  store.readClones = () => Array.from({ length: 300 }, (_, i) => ({
    owner: 'group' + Math.floor(i / 10), channel_id: String(i + 1), status: 'queued', runtime_agent: 'worker',
  }));
  const { description } = (await invoke('task', {}, 'reader', 'hub')).data.embeds[0];
  assert.ok(description.length <= 3800 && description.length > 3700);
  const shown = [...description.matchAll(/⏳ <#\d+>\n　Codex · 排队中/g)].length;
  assert.match(description, /^⏳ 排队中 300\n(?:\*\*group\d+\*\*\n(?:⏳ <#\d+>\n　Codex · 排队中\n)+)+… 其余 \d+ 条已省略$/);
  assert.ok(description.endsWith(`… 其余 ${300 - shown} 条已省略`));
});

test('task scope, coordinator, owner archive, thread switch and busy rejection', async t => {
  const { store, invoke } = interactionFixture(t);
  await store.upsertClone({ clone_id: 'local/one', runtime_agent: 'worker', channel_id: 'room', status: 'running' });
  await store.upsertClone({ clone_id: 'remote/two', runtime_agent: 'worker', channel_id: 'other' });
  const list = async (agent, options) => (await invoke('task', options, 'reader', agent)).data.embeds[0].description;
  assert.equal(await list('local'), '**local**\n🟢 <#room>\n　Codex · 执行中 · 刚刚');
  assert.equal((await invoke('task', {}, 'reader')).data.embeds[0].title, '📋 local 任务 · 1');
  assert.match(await list('hub'), /^🟢 执行中 1 · 💤 待命中 1\n/);
  const denied = [];
  store.recordMetric = key => denied.push(key);
  for (const key of ['*', 'remote']) {
    assert.match((await invoke('relay:task:refresh:0:' + key)).data.content, /⛔/);
  }
  assert.deepEqual(denied, ['slash_denied', 'slash_denied']);
  assert.match((await invoke('switch', {}, 'reader')).data.content, /Owner/);
  assert.match((await invoke('switch', {}, 'admin', 'local', 'missing')).data.content, /未绑定/);
  const busyRes = await invoke('switch');
  assert.equal(busyRes.type, 5);
  assert.equal(busyRes.data.flags, 64);
  const busyPanel = patched(busyRes);
  assert.match(busyPanel.data.embeds[0].description, /正在执行中/);
  assert.ok(findId(busyPanel, '本轮结束后生效'));

  await store.updateClone('local/one', { status: 'waiting' });
  const emptyPreview = patched(await invoke('switch'));
  const emptySelected = patched(await invoke(controls(emptyPreview)[0].custom_id, { values: ['next'] }));
  assert.match(emptySelected.data.embeds[0].description, /暂不可跨引擎切换/);
  assert.equal(controls(emptySelected).some(c => c.label?.includes('全新开始')), false);
  assert.equal(controls(emptySelected).find(c => c.label?.includes('应用更改')).disabled, true);

  await store.writeListenerState('worker', { thread_sessions: { room: { session_id: 'sess-worker-1' } } });
  const preview = patched(await invoke('switch'));
  assert.equal(preview.type, 5);
  assert.equal(controls(preview).find(c => c.label?.includes('应用更改')).disabled, true);
  const selected = patched(await invoke(controls(preview)[0].custom_id, { values: ['next'] }));
  assert.match(selected.data.embeds[0].description, /跨引擎智能交接.*AGY/s);
  const chosen = patched(await invoke(controls(selected)[1].custom_id, { values: ['gemini-4-carbon'] }));
  assert.equal(store.findCloneByThread('room').runtime_agent, 'worker');
  const ok = findId(chosen, '应用更改');
  assert.equal((await invoke(ok, {}, 'reader')).data.flags, 64);
  assert.equal((await invoke(ok, {}, 'admin', 'local', 'other')).data.flags, 64);
  for (const legacy of ['relay:switch:mode:fresh:next', 'relay:switch:ok:next', 'relay:switch:rt:next', 'relay:switch:cancel']) {
    const legRes = await invoke(legacy);
    assert.equal(legRes.data.flags, 64);
    assert.match(legRes.data.content, /旧版切换卡片|已过期/);
  }
  const switched = patched(await invoke(ok));
  assert.equal(switched.type, 6);
  assert.deepEqual(switched.data.components, []);
  assert.equal(store.findCloneByThread('room').runtime_agent, 'next');
  assert.equal((await invoke(ok)).data.flags, 64);

  const card = await invoke('task');
  assert.equal(card.data.components.length, 1);
  assert.equal(controls(card).some(b => b.label?.includes('归档当前任务')), false);
  assert.deepEqual(controls(card).map(b => b.label), ['📦 查看已归档', '🔄 刷新']);
  const origArchive = store.archiveClone.bind(store);
  let archiveCalls = 0;
  store.archiveClone = async (...args) => { archiveCalls += 1; return origArchive(...args); };
  for (const legacyTask of ['relay:task:arch:room:0:local', 'relay:task:archok:room', 'relay:task:archno:0:local']) {
    for (const user of ['admin', 'delegate', 'reader']) {
      const legacyRes = await invoke(legacyTask, {}, user);
      assert.equal(legacyRes.data.flags, 64);
      assert.match(legacyRes.data.content, user === 'delegate' ? /已停用|只读|无权/ : /已停用|只读/);
    }
  }
  assert.equal(archiveCalls, 0);
  assert.ok(store.findCloneByThread('room'));
  await origArchive('local/one');
  assert.equal(store.findCloneByThread('room'), null);
  const empty = await invoke(findId(card, '刷新'));
  assert.equal(empty.data.embeds[0].description, '暂无未归档任务。');
  const archived = await invoke(findId(empty, '查看已归档'));
  assert.equal(archived.data.embeds[0].title, '📦 local 已归档 · 1');
  assert.match(archived.data.embeds[0].description, /📦 <#room>\n　AGY · 已归档/);
  const backToActive = await invoke(findId(archived, '返回未归档'));
  assert.equal(backToActive.data.embeds[0].description, '暂无未归档任务。');
  assert.equal((await invoke('task', {}, 'reader', 'hub')).data.components.length, 1);
});

test('quota defers before collection and status updates in place', async t => {
  const { invoke } = interactionFixture(t);
  for (const [name, engine] of [['quota'], ['relay:quota:grok', 'grok'], ['relay:quota:refresh:grok', 'grok']]) {
    const { type, calls } = await invoke(name, {}, 'reader');
    assert.equal(type, engine ? 6 : 5);
    assert.deepEqual(calls.map(c => c.method), ['POST', 'collect', 'PATCH']);
    assert.equal(calls[1].engines, engine);
    const buttons = calls[2].body.components[0].components;
    assert.equal(buttons.length, 5);
    assert.equal(buttons.find(b => b.style === 1).custom_id, 'relay:quota:' + (engine || 'all'));
  }
  const status = await invoke('status', {}, 'reader');
  assert.equal(status.data.flags, 64);
  assert.equal((await invoke(findId(status, '刷新'), {}, 'reader')).type, 7);
});

test('invalid components fail privately without dispatch', async t => {
  const { store, invoke, delivered } = interactionFixture(t);
  const metrics = [];
  store.recordMetric = key => metrics.push(key);
  for (const id of ['relay:flow:bad', 'relay:flow:next:99:1:all', 'relay:task:view:0:h:0123456789ab',
    'relay:switch:ok:bad', 'relay:quota:refresh:any', 'relay:status:refresh:1']) {
    const res = await invoke(id, {}, /quota|status/.test(id) ? 'reader' : 'admin', 'hub');
    assert.equal(res.data.flags, 64);
    assert.equal(res.calls.length, 1);
  }
  assert.deepEqual(metrics, Array(6).fill('slash_err'));
  assert.deepEqual(delivered, []);
});

test('alert cards update inline, reject non-owners and dispatch only inspect', async t => {
  const { invoke, delivered } = interactionFixture(t);
  for (const user of ['reader', 'unknown']) {
    const denied = await invoke('relay:alert:inspect:worker', {}, user);
    assert.equal(denied.data.flags, 64);
    assert.equal(denied.calls.length, 1);
  }
  assert.equal((await invoke('relay:alert:inspect:missing')).data.flags, 64);
  for (const [action, emoji] of [['defer', '⏸️'], ['resolve', '✅'], ['inspect', '🔧']]) {
    const res = await invoke('relay:alert:' + action + ':worker');
    assert.equal(res.type, 7);
    const buttons = res.data.components[0].components;
    assert.deepEqual(buttons.map(b => b.disabled), action === 'inspect' ? [true]
      : action === 'defer' ? [false, false, true] : [true, true, true]);
    assert.equal(buttons.find(b => b.custom_id === 'relay:alert:' + action + ':worker').label,
      { inspect: '🔧 已派发去查并修复', resolve: '✅ 已解决', defer: '⏸️ 稍后再看' }[action]);
    assert.equal(res.calls[1].method, 'PUT');
    assert.equal(decodeURIComponent(res.calls[1].route), '/channels/room/messages/card/reactions/' + emoji + '/@me');
    assert.equal(delivered.length, action === 'inspect' ? 1 : 0);
  }
  const [e] = delivered;
  assert.deepEqual([e.target, e.id, e.channel, e.sender.role, e.meta.interaction_action],
    ['worker', 'card', 'discord:room', 'owner', 'alert_inspect']);
  assert.match(e.content, /details/);
});

test('confirm cards deny non-owners and only dispatch approval', async t => {
  const { invoke, delivered, store } = interactionFixture(t);
  const metrics = [];
  store.recordMetric = (...args) => metrics.push(args);
  for (const action of ['approve', 'reject']) {
    const denied = await invoke('relay:confirm:' + action + ':worker', {}, 'reader');
    assert.equal(denied.data.flags, 64);
    assert.equal(denied.calls.length, 1);
  }
  assert.deepEqual(metrics, [['slash_denied', 1], ['slash_denied', 1]]);
  assert.equal(delivered.length, 0);
  for (const [action, emoji, labels] of [
    ['reject', '❌', ['✅ 同意执行', '❌ 已取消']],
    ['approve', '✅', ['✅ 已同意执行', '❌ 先不做']],
  ]) {
    const res = await invoke('relay:confirm:' + action + ':worker', {}, 'delegate');
    assert.equal(res.type, 7);
    const buttons = res.data.components[0].components;
    assert.deepEqual(buttons.map(b => b.label), labels);
    assert.deepEqual(buttons.map(b => b.disabled), [true, true]);
    assert.equal(res.calls[1].method, 'PUT');
    assert.equal(decodeURIComponent(res.calls[1].route), '/channels/room/messages/card/reactions/' + emoji + '/@me');
    assert.equal(delivered.length, action === 'approve' ? 1 : 0);
  }
  const [e] = delivered;
  assert.deepEqual([e.target, e.id, e.meta.interaction_action], ['worker', 'card', 'confirm_approve']);
  assert.match(e.content, /Owner 已同意.*msg_id=card.*Alert.*details/s);
});

test('discord send posts buttons on the final text chunk and the only embed', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-card-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const posts = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push(JSON.parse(body));
    res.end(JSON.stringify({ id: 'message' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const cfg = path.join(tmp, 'config.json');
  const bindings = [{ agent: 'worker', channel_id: 'room', bot_token_ref: 'env:TEST_CARD_TOKEN' }];
  fs.writeFileSync(cfg, JSON.stringify({ state_dir: tmp, agents: { worker: {} }, channels: { discord: { bindings } } }));
  const send = (...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [path.resolve('bin/agent-relay.mjs'), ...args, '--config', cfg,
      '--api-base', 'http://127.0.0.1:' + server.address().port, '--agent', 'worker', '--buttons', 'alert', '--json'],
    { timeout: 5000, env: { ...process.env, TEST_CARD_TOKEN: 'mock' } },
    (err, stdout) => err ? reject(err) : resolve(stdout));
  });
  assert.equal(JSON.parse(await send('discord', 'send', '--body', 'x'.repeat(2000))).msg_ids.length, 2);
  await send('reply', '--channel', 'discord', '--embed', '--title', 'Issue', '--body', 'details');
  assert.equal(posts.length, 3);
  assert.equal(posts[0].components, undefined);
  assert.equal(posts[1].components[0].components.length, 1);
  assert.deepEqual(posts[1].components, posts[2].components);
  assert.equal(posts[2].embeds[0].title, 'Issue');
});

test('only coordinator defaults include flow and explicit selections override defaults', async () => {
  const { buildGuildSlashCommands } = await import('../src/adapters/channel/discord-interactions.mjs');
  const config = { watchdog: { notify_agent: 'hub' } };
  const names = (agent, commands) => buildGuildSlashCommands(commands, { agent, config }).map(def => def.name);
  const base = ['quota', 'status', 'task', 'switch'];
  assert.deepEqual(names('hub'), [...base, 'flow']);
  assert.deepEqual(names('worker'), base);
  assert.deepEqual(names(undefined), base);
  assert.deepEqual(names('worker', 'flow'), ['flow']);
  assert.deepEqual(names('hub', 'quota'), ['quota']);

});

test('flow checks owner and coordinator on both commands and buttons', async t => {
  const { store, invoke } = interactionFixture(t);
  const metrics = [];
  store.recordMetric = key => metrics.push(key);
  for (const name of ['flow', 'relay:flow:next:2:']) {
    for (const [user, agent] of [['reader', 'hub'], ['admin', 'local']]) {
      const { type, data } = await invoke(name, {}, user, agent);
      assert.equal(type, 4);
      assert.equal(data.flags, 64);
      assert.match(data.content, /⛔/);
    }
  }
  assert.deepEqual(metrics, Array(4).fill('slash_denied'));
});

test('flow privately pages and refreshes current records without delivery', async t => {
  const { store, invoke, delivered } = interactionFixture(t);
  const metrics = [];
  store.recordMetric = key => metrics.push(key);
  const run = (name, options) => invoke(name, options, 'admin', 'hub');
  const add = i => store.recordPeerFlow({ from: 'alpha', to: 'beta', summary: String(i) });
  assert.equal((await run('flow')).data.embeds[0].description, '暂无协作流水。');
  for (let i = 1; i <= 6; i++) add(i);
  const { data } = await run('relay:flow:filter:1', { values: ['a:alpha'] });
  assert.equal(data.flags, undefined);
  assert.deepEqual(data.allowed_mentions, { parse: [] });
  assert.equal(data.embeds[0].title, '📡 协作流水 · 筛选「alpha」 · 1/2 页 · 6 条');
  assert.deepEqual(data.embeds[0].description.match(/↳ \d/g), ['↳ 6', '↳ 5', '↳ 4', '↳ 3', '↳ 2']);
  const buttons = data.components[1].components;
  assert.deepEqual(buttons.map(b => b.disabled), [true, false, false]);
  assert.deepEqual(buttons.map(b => b.label), ['◀️ 上一页', '下一页 ▶️', '🔄 刷新']);
  assert.ok(buttons.every(b => b.style === 2 && b.custom_id.endsWith(':a:alpha')));
  const last = await run(buttons[1].custom_id);
  assert.equal(last.type, 7);
  assert.match(last.data.embeds[0].description, /↳ 1$/);
  const controls = last.data.components[1].components;
  assert.deepEqual(controls.map(b => b.disabled), [false, true, false]);
  assert.deepEqual((await run(controls[0].custom_id)).data.embeds, data.embeds);
  add(7);
  const refreshed = await run(controls[2].custom_id);
  assert.equal(refreshed.type, 7);
  assert.match(refreshed.data.embeds[0].title, / · 2\/2 页 · 7 条$/);
  assert.match(refreshed.data.embeds[0].description, /↳ 2/);
  assert.deepEqual(refreshed.data.allowed_mentions, { parse: [] });
  assert.deepEqual(metrics, Array(5).fill('slash_ok'));
  assert.deepEqual(delivered, []);
});

test('flow resolves names, sanitizes mobile entries and preserves whole Unicode characters', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  initConfig.agents.worker.name = '*协_调`';
  store.readClones = opts => {
    assert.deepEqual(opts, { includeArchived: true });
    return [{ clone_id: 'worker', name: '备用' }, { clone_id: 'task1', name: '~助|手' }];
  };
  const run = async agent => (await invoke('flow', { agent }, 'admin', 'hub')).data.embeds[0];
  store.recordPeerFlow({ from: 'worker', to: 'task1', kind: 'request', summary: '`*|~_' });
  store.recordPeerFlow({ from: 'task1', to: 'worker', kind: 'reply', summary: '🔍'.repeat(71), delivered: 'error:offline' });
  store.recordPeerFlow({ from: 'worker', to: 'task1', kind: 'notify', summary: '`未*闭_合~|',
    delivered: 'rejected:blocked', thread_id: 'discord:thread:101' });
  const embed = await run('');
  assert.equal(embed.title, '📡 协作流水 · 1/1 页 · 3 条');
  assert.equal(embed.description.replace(/\d\d:\d\d/g, 'HH:MM'), [
    '**🚫 HH:MM · 协 调 → 助手（通知）**\n↳ 未闭 合 <#101>',
    '**🚫 HH:MM · 助手 → 协 调（回复）**\n↳ ' + '🔍'.repeat(69) + '…',
    '**HH:MM · 协 调 → 助手（请求）**\n↳ （无内容）',
  ].join('\n\n'));
  initConfig.agents.worker.name = '长'.repeat(1600);
  const bounded = (await run('')).description;
  assert.ok(bounded.length <= 3800);
  assert.match(bounded, /…/);
});

test('flow exact endpoints, historical owners, long tokens and menu navigation retain page', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  initConfig.agents.unit = { name: '📡 协调员' };
  initConfig.agents.unit2 = {};
  const long = 'x'.repeat(150);
  store.readClones = () => [{ clone_id: 'old', owner: 'unit', status: 'archived' }];
  const actors = ['unit2', 'unit', 'unit/sub', 'old', 'old2', 'node', 'node2', long,
    ...Array.from({ length: 50 }, (_, i) => 'other' + i), ...Array(6).fill('unit')];
  store.readPeerFlow = () => actors.map((a, i) => ({ from: i % 2 ? a : 'bot', to: i % 2 ? 'bot' : a, summary: a }));
  const run = (id, value, rows) => invoke(id, value ? { values: [value], rows } : {}, 'admin', 'hub');
  const card = await run('flow');
  assert.equal(card.data.flags, 64);
  const menu = controls(card)[0];
  assert.equal(menu.options[0].label, '🌐 全部成员');
  assert.equal(menu.options.find(o => o.value === 'o:unit')?.label, '📡 协调员');
  assert.equal(menu.options.find(o => o.value === 'c:old')?.label, '具体分身 · old');
  const pick = value => run(menu.custom_id, value);
  for (const [key, count] of [['o:unit', 9], ['c:old', 1], ['a:node', 1]]) {
    assert.match((await pick(key)).data.embeds[0].title, new RegExp(' · ' + count + ' 条$'));
  }
  const hashed = menu.options.find(o => o.value.startsWith('h:')).value;
  assert.match(hashed, /^h:[a-f0-9]{12}$/);
  assert.match((await pick(hashed)).data.embeds[0].title, / · 1 条$/);
  const last = await run(findId(await pick('o:unit'), '下一页'));
  const moved = await run(menu.custom_id, '__optnext:2', last.data.components);
  assert.deepEqual(moved.data.embeds, last.data.embeds);
  const second = controls(moved)[0];
  assert.equal(second.options.length, 25);
  assert.equal(second.options[0].value, 'all');
  assert.equal(second.options[1].value, '__optprev:1');
  const ids = controls(moved).map(c => c.custom_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => id.length <= 100));
  assert.equal((await run(second.custom_id, '__optnext:9', moved.data.components)).data.flags, 64);
});

test('team and engine menus page safely, preserve long targets and reject expired selections', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  const long = 'target'.repeat(25);
  const ids = [...Array.from({ length: 30 }, (_, i) => 'agent' + i), long];
  for (const id of ids) initConfig.agents[id] = { runtime: 'codex-exec' };
  store.readClones = () => ids.map(owner => ({ owner, status: 'waiting', runtime_agent: 'worker' }));
  store.findCloneByThread = () => ({ clone_id: 'local/a', owner: 'local', runtime_agent: 'worker', status: 'waiting' });
  await store.writeListenerState('worker', { thread_sessions: { room: { session_id: 'sess-worker-1' } } });
  const select = async (res, value) => {
    const out = await invoke(controls(res)[0].custom_id, { rows: res.data.components, values: [value] }, 'admin', 'hub');
    return out.calls.some(c => c.method === 'PATCH') ? patched(out) : out;
  };
  for (const cmd of ['task', 'switch']) {
    const firstRaw = await invoke(cmd, {}, 'admin', 'hub');
    const first = firstRaw.calls.some(c => c.method === 'PATCH') ? patched(firstRaw) : firstRaw;
    const second = await select(first, '__optnext:2');
    const hashed = controls(second)[0].options.find(o => o.value.startsWith('h:')).value;
    const selected = await select(second, hashed);
    const back = await select(selected, '__optprev:1');
    const buttons = controls(back);
    assert.ok(buttons.every(b => b.custom_id.length <= 100));
    assert.equal(new Set(buttons.map(b => b.custom_id)).size, buttons.length);
    if (cmd === 'task') {
      assert.deepEqual(back.data.embeds, selected.data.embeds);
      assert.ok(buttons.some(b => b.custom_id.endsWith(hashed)));
    } else {
      assert.match(back.data.embeds[0].description, /Codex #\d+/);
      delete initConfig.agents[long];
      assert.equal((await invoke(findId(back, '应用更改'))).data.flags, 64);
    }
  }
});

test('flow deduplicates verified thread endpoints cleanly and preserves uncertain cases', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  initConfig.agents.chief = { name: '总管' };
  initConfig.agents['chief/overridden'] = { name: '静态覆盖名' };
  const longName = '超长分身专题名称'.repeat(15); // 120 chars >100, truncated by short()
  store.readClones = () => [
    { clone_id: 'chief/topic', owner: 'chief', slug: 'topic', name: '专项排查', channel_id: '9001', thread_id: 'discord:thread:9001', thread_name: '专项排查', status: 'active' },
    { clone_id: 'chief/renamed', owner: 'chief', slug: 'renamed', name: '原名分身', channel_id: '9002', thread_id: 'discord:thread:9002', thread_name: '改名后Thread', status: 'active' },
    { clone_id: 'chief/overridden', owner: 'chief', slug: 'overridden', name: '原始分身名', channel_id: '9003', thread_id: 'discord:thread:9003', thread_name: '原始分身名', status: 'active' },
    { clone_id: 'chief/long', owner: 'chief', slug: 'long', name: longName, channel_id: '9004', thread_id: 'discord:thread:9004', thread_name: longName, status: 'active' },
  ];
  const rows = [
    // Page 2 (oldest): non-discord thread, verified outbound & inbound
    { ts: '2026-04-01T00:00:00.000Z', from: 'chief', to: 'chief/topic', kind: 'notify', summary: '内部线索', delivered: 'ok', thread_id: 'rel_internal_1' },
    { ts: '2026-04-01T00:01:00.000Z', from: 'chief', to: 'chief/topic', kind: 'request', summary: '发往VerifiedThread', delivered: 'ok', thread_id: 'discord:thread:9001' },
    { ts: '2026-04-01T00:02:00.000Z', from: 'chief/topic', to: 'chief', kind: 'reply', summary: '来自VerifiedThread', delivered: 'ok', thread_id: 'discord:thread:9001' },
    // Page 1 (newest 5): edge cases that MUST keep original endpoint + trailing <#tid>
    { ts: '2026-04-01T00:03:00.000Z', from: 'chief/topic', to: 'chief', kind: 'notify', summary: '跨Thread不合并', delivered: 'ok', thread_id: 'discord:thread:9999' },
    { ts: '2026-04-01T00:04:00.000Z', from: 'chief/renamed', to: 'chief', kind: 'reply', summary: '改名Thread保留尾标', delivered: 'ok', thread_id: 'discord:thread:9002' },
    { ts: '2026-04-01T00:05:00.000Z', from: 'chief/overridden', to: 'chief', kind: 'reply', summary: '静态名覆盖保留尾标', delivered: 'ok', thread_id: 'discord:thread:9003' },
    { ts: '2026-04-01T00:06:00.000Z', from: 'chief/long', to: 'chief', kind: 'reply', summary: '超长截断保留尾标', delivered: 'ok', thread_id: 'discord:thread:9004' },
    { ts: '2026-04-01T00:07:00.000Z', from: 'external', to: 'chief', kind: 'notify', summary: '非分身保留尾标', delivered: 'error:timeout', thread_id: 'discord:thread:9005' },
  ];
  for (const r of rows) store.recordPeerFlow(r);

  const page1 = await invoke('flow', {}, 'admin', 'hub');
  assert.equal(page1.data.embeds[0].title, '📡 协作流水 · 1/2 页 · 8 条');
  const d1 = page1.data.embeds[0].description.replace(/\d\d:\d\d/g, 'HH:MM');
  assert.equal(d1, [
    '**🚫 HH:MM · external → 总管（通知）**\n↳ 非分身保留尾标 <#9005>',
    `**HH:MM · ${longName.slice(0, 100)} → 总管（回复）**\n↳ 超长截断保留尾标 <#9004>`,
    '**HH:MM · 静态覆盖名 → 总管（回复）**\n↳ 静态名覆盖保留尾标 <#9003>',
    '**HH:MM · 原名分身 → 总管（回复）**\n↳ 改名Thread保留尾标 <#9002>',
    '**HH:MM · 专项排查 → 总管（通知）**\n↳ 跨Thread不合并 <#9999>',
  ].join('\n\n'));
  assert.equal(controls(page1)[0].options.some(o => o.value === 'c:chief/topic'), true);
  assert.equal(controls(page1).find(c => c.custom_id?.startsWith('relay:flow:prev:')).disabled, true);
  assert.equal(controls(page1).find(c => c.custom_id?.startsWith('relay:flow:next:')).disabled, false);

  const nextId = controls(page1).find(c => c.custom_id?.startsWith('relay:flow:next:')).custom_id;
  const page2 = await invoke(nextId, {}, 'admin', 'hub');
  assert.equal(page2.data.embeds[0].title, '📡 协作流水 · 2/2 页 · 8 条');
  const d2 = page2.data.embeds[0].description.replace(/\d\d:\d\d/g, 'HH:MM');
  assert.equal(d2, [
    '**HH:MM · <#9001> → 总管（回复）**\n↳ 来自VerifiedThread',
    '**HH:MM · 总管 → <#9001>（请求）**\n↳ 发往VerifiedThread',
    '**HH:MM · 总管 → 专项排查（通知）**\n↳ 内部线索',
  ].join('\n\n'));
});

test('Discord push registers 🟥 and removes only its own reaction after completion', async t => {
  assert.ok(INTENTS & (1 << 10));
  const adapter = new DiscordChannelAdapter();
  process.env.RELAY_TEST_PUSH_TOKEN = 'demo';
  t.after(() => { delete process.env.RELAY_TEST_PUSH_TOKEN; });
  const run = { agentId: 'worker', channelId: 'room', msgId: 'msg' };
  const binding = { agent: 'worker', channel_id: 'room', bot_token_ref: 'env:RELAY_TEST_PUSH_TOKEN' };
  const config = { channels: { discord: { bindings: [binding] } } };
  const calls = [];
  const rest = async (method, path) => { calls.push([method, path]); return { ok: true }; };
  const path = '/channels/room/messages/msg/reactions/' + encodeURIComponent('🟥') + '/@me';
  const starting = adapter.registerPushRun({ config, run, rest });
  await adapter.finishPushRun({ run: { ...run }, rest });
  assert.equal(adapter._activePushRuns.get('room:msg').run, run);
  await adapter.finishPushRun({ run, rest, aborted: false });
  await starting;
  assert.deepEqual(calls, [['PUT', path], ['DELETE', path]]);
  assert.equal(adapter._activePushRuns.size, 0);
  await adapter.registerPushRun({ config, run, rest });
  adapter.stop();
  assert.equal(adapter._activePushRuns.size, 0);
});

test('Discord stop checks live owner and bot scope, deduplicates clicks and falls back on 403', async () => {
  const calls = [];
  let attempts = 0;
  const run = { abort: () => ++attempts === 1 };
  const entry = { run, tokenRef: 'ref', token: 'demo' };
  const activePushRuns = new Map([['room:msg', entry]]);
  const payload = { emoji: { name: '🟥' }, user_id: 'owner', channel_id: 'room', message_id: 'msg' };
  const initConfig = { users: { owner: { role: 'owner' }, bot: { role: 'owner' }, guest: { role: 'user' } } };
  const click = (change = {}, opts = {}) => handleDiscordReactionAdd({
    payload: { ...payload, ...change }, initConfig, botUserId: 'bot', tokenRefs: new Set(['ref']), activePushRuns,
    rest: async (method, path, token, body) => {
      calls.push([method, path, body]);
      return { ok: calls.length !== 1, status: calls.length === 1 ? 403 : 204 };
    }, ...opts,
  });
  for (const user_id of ['guest', 'bot', '']) await click({ user_id });
  for (const name of ['⏹️', '✅', '']) await click({ emoji: { name }, content: '🟥' });
  await click({ message_id: 'stale' });
  await click({}, { tokenRefs: new Set(['other']) });
  await click({}, { initConfig: { ...initConfig, configPath: '/missing/test-config.json' } });
  assert.equal(attempts, 0);
  assert.equal(calls.length, 0);
  await Promise.all(Array.from({ length: 30 }, () => click()));
  assert.equal(attempts, 1);
  assert.equal(activePushRuns.size, 0);
  const base = '/channels/room/messages/msg/reactions/';
  const red = base + encodeURIComponent('🟥');
  assert.deepEqual(calls, [
    ['DELETE', red, undefined], ['DELETE', red + '/@me', undefined],
    ['PUT', base + encodeURIComponent('⏹️') + '/@me', undefined],
    ['POST', '/channels/room/messages', {
      content: '⏹️ 已停止，前面那段话已替你留着，直接说怎么改就行。',
      message_reference: { message_id: 'msg', fail_if_not_exists: false },
      allowed_mentions: { parse: [], replied_user: false },
    }],
  ]);
  activePushRuns.set('room:msg', entry);
  await click();
  assert.equal(calls.length, 4);
  assert.equal(activePushRuns.get('room:msg'), entry);
});

test('reply detail preserves all fields and counts Unicode code points including ellipsis', () => {
  const detail = ref => extractReplyDetail({ referenced_message: ref });
  const suffix = '\nA\nB\nC\nD\n[2 attachments: a.pdf, b.png]';
  const body = '🚀'.repeat(4000 - suffix.length - 2) + '\nx';
  const ref = { author: { global_name: ' team|\nlead ' }, content: body.replace('\n', '\r\n'),
    embeds: [{ title: 'A', description: 'B' }, { title: 'C', description: 'D' }],
    attachments: [{ filename: 'a.pdf' }, { filename: 'b.png' }] };
  assert.deepEqual(detail(ref), { author: 'team lead', text: body + suffix });
  assert.equal(detail({ content: '🚀'.repeat(4001) }).text, '🚀'.repeat(3999) + '…');
  assert.equal(detail({ content: '<@123>', embeds: ref.embeds }).text, 'A\nB\nC\nD');
  assert.equal(detail({ attachments: [{}] }).text, '[1 attachments]');
  assert.equal(detail({ content: '<@123>' }), null);
  assert.equal(extractReplyContext({ referenced_message: { content: 'a'.repeat(4000) } }), '"' + 'a'.repeat(4000) + '"');
});

test('missing reply reference uses one GET and degrades on REST failures', async () => {
  const args = { channelId: 'room', replyTo: 'id', msg: { content: 'main' }, token: 'mock', apiBase: 'mock' };
  const calls = [];
  const data = { content: 'source' };
  const rest = async (...params) => { calls.push(params); return { ok: true, data }; };
  assert.equal((await resolveReplyDetail({ ...args, rest })).text, 'source');
  await resolveReplyDetail({ ...args, rest, msg: { referenced_message: data } });
  await resolveReplyDetail({ ...args, rest, replyTo: '-' });
  assert.deepEqual(calls, [['GET', '/channels/room/messages/id', 'mock', undefined, 1, 'mock']]);
  for (const status of [403, 404, 'network', 'timeout']) {
    let count = 0;
    assert.equal(await resolveReplyDetail({ ...args, rest: async () => {
      count++;
      if (typeof status === 'string') throw new Error(status);
      return { ok: false, status };
    } }), null);
    assert.equal(count, 1);
  }
  assert.deepEqual(args.msg, { content: 'main' });
});

test('full and legacy quotes render under the header before the body', () => {
  for (const meta of [{ reply_to_full: 'a\nb', reply_to_author: 'team' },
    { reply_to_ctx: 'x'.repeat(81) }, { reply_to_ctx: 'a\nb' }]) {
    const out = formatInboundBatch([createEnvelope({ channel: 'discord:test', target: 'worker',
      sender: { id: 'u' }, content: 'main', reply_to: 'q', meta })]);
    assert.doesNotMatch(out, /reply_ctx=/);
    assert.equal(out.slice(out.indexOf('\n') + 1),
      `[QUOTED_REPLY msg_id=q${meta.reply_to_author ? ' from=team' : ''}]\n${meta.reply_to_full || meta.reply_to_ctx}\n[/QUOTED_REPLY]\nmain`);
  }
});

test('merged batch retains each quote with its own reference ID', () => {
  const message = (reply_to, meta) => createEnvelope({ channel: 'discord:test', target: 'worker',
    sender: { id: 'u' }, content: 'main', reply_to, meta });
  const out = formatInboundBatch([message('one', { reply_to_ctx: 'short' }),
    message('two', { reply_to_full: 'long\ntext' })]);
  assert.doesNotMatch(out, /reply_ctx=/);
  assert.match(out, /msg_id=one\]\nshort\n\[\/QUOTED_REPLY\]\n\[QUOTED_REPLY msg_id=two\]\nlong\ntext/);
});

test('hung quote lookup releases the incoming message', { timeout: 5000 }, async () => {
  assert.equal(await resolveReplyDetail({ msg: {}, channelId: 'room', replyTo: 'id',
    rest: () => new Promise(() => {}) }), null);
});

test('Discord push reactions retry on 429, log failures and skip remove when add failed', async t => {
  const adapter = new DiscordChannelAdapter();
  process.env.RELAY_TEST_PUSH_RETRY_TOKEN = 'demo';
  t.after(() => { delete process.env.RELAY_TEST_PUSH_RETRY_TOKEN; });
  const logs = [];
  const store = { log: line => logs.push(line), recordMetric: () => {} };
  const binding = { agent: 'worker', channel_id: 'room', bot_token_ref: 'env:RELAY_TEST_PUSH_RETRY_TOKEN' };
  const config = { channels: { discord: { bindings: [binding] } } };
  let serverCalls = 0;
  const server = http.createServer((req, res) => {
    serverCalls++;
    if (serverCalls === 1) {
      res.writeHead(429, { 'Retry-After': '0.01' });
      res.end(JSON.stringify({ message: 'rate limited' }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const apiBase = 'http://127.0.0.1:' + server.address().port;
  const run = { agentId: 'worker', channelId: 'room', msgId: 'm1' };
  await adapter.registerPushRun({ config, store, run, apiBase });
  assert.equal(serverCalls, 2);
  await adapter.finishPushRun({ store, run, aborted: false, apiBase });
  assert.equal(serverCalls, 3);
  assert.deepEqual(logs, []);

  // When PUT 🟥 fails after retries, log error and skip DELETE 🟥 on finish.
  const failCalls = [];
  const failRest = async (method, endpoint, _tok, _body, maxAttempts) => {
    failCalls.push([method, endpoint, maxAttempts]);
    return { ok: false, status: 500 };
  };
  const run2 = { agentId: 'worker', channelId: 'room', msgId: 'm2' };
  await adapter.registerPushRun({ config, store, run: run2, rest: failRest });
  await adapter.finishPushRun({ store, run: run2, aborted: false, rest: failRest });
  assert.equal(failCalls.length, 1);
  assert.equal(failCalls[0][2], 3);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^DISCORD_PUSH_REACTION_ERR action=add_red channel=room msg_id=m2 status=500$/);
});

test('task panel shows ⏳ 等待协作中 for waiting clones with unresolved outbound SLA and reverts after resolution', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  initConfig.agents.local = { name: '👑 本尊' };
  await store.upsertClone({ clone_id: 'local/coop', runtime_agent: 'worker', channel_id: 'room1', status: 'waiting' });
  await store.upsertClone({ clone_id: 'local/idle', runtime_agent: 'worker', channel_id: 'room2', status: 'waiting' });
  store.recordSlaRequest({
    id: 'sla-1', thread_id: 'rel_1', from_actor: 'local/coop', from_agent: 'worker',
    to_actor: 'hub', to_agent: 'hub', created_at: Date.now(), expires_at: Date.now() + 60_000, sla_sec: 60, alerted_at: 0,
  });
  const activeDesc = (await invoke('task', {}, 'reader', 'local')).data.embeds[0].description;
  assert.match(activeDesc, /⏳ 等待协作中 1 · 💤 待命中 1/);
  assert.match(activeDesc, /⏳ <#room1>\n　Codex · 等待协作中/);
  assert.match(activeDesc, /💤 <#room2>\n　Codex · 待命中/);

  store.resolveSlaByThread('rel_1');
  const settledDesc = (await invoke('task', {}, 'reader', 'local')).data.embeds[0].description;
  assert.doesNotMatch(settledDesc, /等待协作中/);
  assert.match(settledDesc, /💤 待命中 2/);
  assert.match(settledDesc, /💤 <#room1>\n　Codex · 待命中/);
});

test('ackDiscordIngest shows ⏳ only for queued push runs and registerPushRun clears ⏳ across merged batches', async t => {
  const adapter = new DiscordChannelAdapter();
  process.env.RELAY_TEST_QUEUED_PUSH = 'demo';
  t.after(() => { delete process.env.RELAY_TEST_QUEUED_PUSH; });
  const config = {
    channels: { discord: { bindings: [{ agent: 'worker', channel_id: 'room', bot_token_ref: 'env:RELAY_TEST_QUEUED_PUSH' }] } },
  };
  const calls = [];
  let releaseM2Put;
  const m2PutPromise = new Promise(r => { releaseM2Put = r; });
  const rest = async (method, endpoint, _tok, body) => {
    calls.push([method, decodeURIComponent(endpoint), body]);
    if (method === 'PUT' && endpoint.includes('/messages/m2/')) await m2PutPromise;
    if (method === 'PUT' && endpoint.includes('/messages/m_fail/')) return { ok: false, status: 500 };
    return { ok: true, status: 204 };
  };

  // Seed an expired entry (>1h old) to verify opportunistic pruning.
  adapter._queuedPushMsgs.set('room:old', { token: 'old', queuedAdded: true, at: Date.now() - 3_600_001, ready: Promise.resolve() });

  // Dispatched push adds 👀 directly; pull awake adds 👀; pull offline adds ⏸️ + notice.
  await ackDiscordIngest({
    res: { delivered: 'dispatched', status: { alive: true, runtime_mode: 'push' } },
    channelId: 'room', msgId: 'm1', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  await ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: true, runtime_mode: 'pull' } },
    channelId: 'room', msgId: 'pull1', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  await ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: false, runtime_mode: 'pull' } },
    channelId: 'room', msgId: 'pull2', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  assert.equal(adapter._queuedPushMsgs.has('room:old'), false);
  assert.equal(adapter._queuedPushMsgs.has('room:m1'), false);
  assert.equal(adapter._queuedPushMsgs.has('room:pull1'), false);
  assert.equal(adapter._queuedPushMsgs.has('room:pull2'), false);
  assert.deepEqual(calls, [
    ['PUT', '/channels/room/messages/m1/reactions/👀/@me', undefined],
    ['PUT', '/channels/room/messages/pull1/reactions/👀/@me', undefined],
    ['PUT', '/channels/room/messages/pull2/reactions/⏸️/@me', undefined],
    ['POST', '/channels/room/messages', {
      content: '⏸️ Target live session is not currently armed (app may have restarted). Message is safely queued and will be processed automatically once the listener re-arms.',
      message_reference: { message_id: 'pull2', fail_if_not_exists: false },
      allowed_mentions: { replied_user: false },
    }],
  ]);

  // Queued push adds ONLY ⏳ and transitions m2 + m3 -> 👀, plus 🟥 on m3 when batch starts.
  calls.length = 0;
  const m2Ack = ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: true, runtime_mode: 'push' } },
    channelId: 'room', msgId: 'm2', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  await ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: true, runtime_mode: 'push' } },
    channelId: 'room', msgId: 'm3', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  assert.deepEqual(calls, [
    ['PUT', '/channels/room/messages/m2/reactions/⏳/@me', undefined],
    ['PUT', '/channels/room/messages/m3/reactions/⏳/@me', undefined],
  ]);

  const run = { agentId: 'worker', channelId: 'room', msgId: 'm3', batchMsgIds: ['m1', 'm2', 'm3'] };
  const regPromise = adapter.registerPushRun({ config, run, rest });
  // While m2's initial PUT ⏳ is still in-flight, registerPushRun must not delete ⏳ yet.
  await Promise.resolve();
  assert.equal(calls.some(([m, p]) => m === 'DELETE' && p.includes('/m2/')), false);
  releaseM2Put();
  await Promise.all([m2Ack, regPromise]);
  await adapter.finishPushRun({ run, aborted: false, rest });
  assert.equal(adapter._queuedPushMsgs.size, 0);
  assert.deepEqual(calls, [
    ['PUT', '/channels/room/messages/m2/reactions/⏳/@me', undefined],
    ['PUT', '/channels/room/messages/m3/reactions/⏳/@me', undefined],
    ['DELETE', '/channels/room/messages/m2/reactions/⏳/@me', undefined],
    ['PUT', '/channels/room/messages/m2/reactions/👀/@me', undefined],
    ['DELETE', '/channels/room/messages/m3/reactions/⏳/@me', undefined],
    ['PUT', '/channels/room/messages/m3/reactions/👀/@me', undefined],
    ['PUT', '/channels/room/messages/m3/reactions/🟥/@me', undefined],
    ['DELETE', '/channels/room/messages/m3/reactions/🟥/@me', undefined],
  ]);

  // If initial PUT ⏳ failed, skip DELETE ⏳ and still add 👀 + 🟥, and verify stop() clears queued map.
  calls.length = 0;
  await ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: true, runtime_mode: 'push' } },
    channelId: 'room', msgId: 'm_fail', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  await adapter.registerPushRun({
    config, run: { agentId: 'worker', channelId: 'room', msgId: 'm_fail', batchMsgIds: ['m_fail'] }, rest,
  });
  assert.deepEqual(calls, [
    ['PUT', '/channels/room/messages/m_fail/reactions/⏳/@me', undefined],
    ['PUT', '/channels/room/messages/m_fail/reactions/👀/@me', undefined],
    ['PUT', '/channels/room/messages/m_fail/reactions/🟥/@me', undefined],
  ]);
  await ackDiscordIngest({
    res: { delivered: 'queued', status: { alive: true, runtime_mode: 'push' } },
    channelId: 'room', msgId: 'm_pending', token: 'demo', queuedPushMsgs: adapter._queuedPushMsgs, rest,
  });
  assert.equal(adapter._queuedPushMsgs.size, 1);
  adapter.stop();
  assert.equal(adapter._queuedPushMsgs.size, 0);
});

test('quota mobile card renders structured bars, Beijing reset times, and grey stale/missing notices', async () => {
  const { buildQuotaEmbed, renderQuotaBar } = await import('../src/adapters/channel/discord-panels.mjs');
  assert.equal(renderQuotaBar(0), '⬜'.repeat(10));
  assert.equal(renderQuotaBar(0.4), '🟥' + '⬜'.repeat(9));
  assert.equal(renderQuotaBar(19.9), '🟥🟥' + '⬜'.repeat(8));
  assert.equal(renderQuotaBar(20), '🟨🟨' + '⬜'.repeat(8));
  assert.equal(renderQuotaBar(50), '🟩🟩🟩🟩🟩' + '⬜'.repeat(5));
  assert.equal(renderQuotaBar(100), '🟩'.repeat(10));

  const report = {
    checked_at: '2026-12-18T15:48:48.933Z', // 23:48 BJT
    engines: {
      agy: {
        status: 'ok',
        observed_at: '2026-12-18T15:48:48.933Z',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'g-w', window: 'weekly', remaining_percent: 5.7, reset_time: '2026-12-20T00:48:01Z', window_remaining_percent: 19.6, pace_ratio: 0.29, reset_passed: false },
              { id: 'g-5', window: '5h', remaining_percent: 93.7, reset_time: '2026-12-18T19:00:30Z', window_remaining_percent: 63.9, pace_ratio: 1.47, reset_passed: false },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: 'c-w', window: 'weekly', remaining_percent: 22.6, reset_time: '2026-12-22T14:37:09Z', window_remaining_percent: 56.4, pace_ratio: 0.4, reset_passed: false },
              { id: 'c-5', window: '5h', remaining_percent: 100, reset_time: '2026-12-18T20:00:00Z', window_remaining_percent: 100, pace_ratio: 1, reset_passed: false },
            ],
          },
        ],
      },
      codex: {
        status: 'ok',
        observed_at: '2026-12-18T15:48:36.118Z',
        plan_type: 'pro',
        windows: [
          { id: 'primary', window_minutes: 10080, remaining_percent: 84, reset_time: '2026-12-22T02:35:52.000Z', window_remaining_percent: 49.3, pace_ratio: 1.7, reset_passed: false },
        ],
        credits: { has_credits: true, unlimited: false, balance: '58584.1596825' },
      },
      grok: {
        status: 'ok',
        plan_remaining_available: true,
        plan_type: 'ultra',
        plan_observed_at: '2026-12-15T16:47:14.000Z', // 12/16 00:47 BJT
        stale: true,
        stale_reason: 'reset_passed',
        windows: [{ id: 'weekly', window_minutes: 10080, remaining_percent: 91.53, reset_passed: true }],
        last_24h: { sessions: 10, model_calls: 107, total_tokens: 8033877 },
        last_7d: { sessions: 89, model_calls: 908, total_tokens: 71570617 },
      },
    },
  };

  const all = buildQuotaEmbed(report, 'all');
  assert.equal(all.title, '📊 AI 额度总览 · 23:48');
  assert.equal(all.timestamp, undefined);
  assert.match(all.description, /\*\*💎 Gemini（AGY）\*\*\n🟥⬜{9} \*\*5\.7%\*\*\n周日 08:48 重置 · 还剩1天8小时\n5小时：93\.7% · 明天 03:00 重置/u);
  assert.match(all.description, /\*\*🟠 Claude & GPT（AGY）\*\*\n🟨🟨⬜{8} \*\*22\.6%\*\*\n周二 22:37 重置 · 还剩3天22小时\n5小时：100% · 明天 04:00 重置/u);
  assert.match(all.description, /\*\*⚡ Codex Pro\*\*\n🟩{8}⬜⬜ \*\*84%\*\*\n周二 10:35 重置 · 还剩3天10小时/u);
  assert.match(all.description, /\*\*🚀 Grok\*\*\n⚪ 快照已过期（上次记录 12\/16 00:47，重置时间已过，待重新采样）/);
  assert.doesNotMatch(all.description, /91\.5|Ultra|UTC|CLI|plan=|observed=|resets_in=|pace=|STALE:|local:/i);

  // Near-term countdowns (<24h, <1h, <1m) and missing reset_time
  const near = buildQuotaEmbed({
    checked_at: '2026-12-18T16:00:00.000Z', // 2026-12-19 00:00 BJT
    engines: {
      agy: {
        status: 'ok',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'w', window: 'weekly', remaining_percent: 45, reset_time: '2026-12-19T00:00:30.000Z', reset_passed: false },
              { id: '5', window: '5h', remaining_percent: 90, reset_time: null, reset_passed: false },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [{ id: 'w', window: 'weekly', remaining_percent: 60, reset_time: '2026-12-18T16:45:00.000Z', reset_passed: false }],
          },
        ],
      },
      codex: {
        status: 'ok',
        windows: [{ id: 'primary', window_minutes: 10080, remaining_percent: 70, reset_time: null, reset_passed: false }],
      },
    },
  }, 'all');
  assert.match(near.description, /今天 08:00 重置 · 还剩8小时\n5小时：90%/);
  assert.doesNotMatch(near.description, /今天 08:00 重置 · 还剩8小时\n5小时：90% ·/);
  assert.match(near.description, /今天 00:45 重置 · 还剩45分钟/);
  assert.match(near.description, /\*\*⚡ Codex\*\*\n🟩{7}⬜{3} \*\*70%\*\*\n\n\*\*🚀 Grok\*\*/u);
  const subMin = buildQuotaEmbed({
    checked_at: '2026-12-18T16:00:00.000Z',
    engines: { codex: { status: 'ok', windows: [{ id: 'primary', window_minutes: 10080, remaining_percent: 70, reset_time: '2026-12-18T16:00:45.000Z', reset_passed: false }] } },
  }, 'codex');
  assert.match(subMin.description, /今天 00:00 重置 · 还剩不足1分钟/);

  const codexOnly = buildQuotaEmbed(report, 'codex');
  assert.equal(codexOnly.title, '📊 Codex 额度详情 · 23:48');
  assert.match(codexOnly.description, /节奏：余量充裕（1\.7×） · 周期剩余 49\.3%/);
  assert.match(codexOnly.description, /积分余额：58,584/);

  const grokOnly = buildQuotaEmbed(report, 'grok');
  assert.match(grokOnly.description, /⚪ 快照已过期（上次记录 12\/16 00:47，重置时间已过，待重新采样）/);
  assert.match(grokOnly.description, /近24小时：10 次会话 · 107 次调用 · 8\.0M tokens/);
  assert.match(grokOnly.description, /近7天：89 次会话 · 908 次调用 · 71\.6M tokens/);

  const agyOnly = buildQuotaEmbed(report, 'agy');
  assert.match(agyOnly.description, /节奏：消耗偏快（0\.3×） · 周期剩余 19\.6%/);

  // Stale by age and missing plan availability must not report 0% or live bars.
  const edge = buildQuotaEmbed({
    checked_at: '2026-12-18T15:48:48.933Z',
    engines: {
      agy: { status: 'unavailable' },
      codex: { status: 'ok', windows: [{ id: 'primary', remaining_percent: null }] },
      grok: { status: 'ok', plan_remaining_available: false, last_7d: { sessions: 2, model_calls: 4, total_tokens: 500 } },
    },
  }, 'all');
  assert.doesNotMatch(edge.description, /\*\*0%\*\*|🟩|🟨|🟥/);
  assert.match(edge.description, /暂不可用/);
  assert.match(edge.description, /暂无套餐实时余量/);
  const ageExpired = buildQuotaEmbed({
    checked_at: '2026-12-18T15:48:48.933Z',
    engines: { grok: { status: 'ok', stale: true, stale_reason: 'age_exceeded', plan_observed_at: '2026-12-17T10:00:00Z' } },
  }, 'grok');
  assert.match(ageExpired.description, /已超有效期/);

  // Live SuperGrok Heavy and semantics=unknown rendering
  const superGrok = buildQuotaEmbed({
    checked_at: '2026-12-18T16:05:00.000Z', // 2026-12-19 00:05 BJT
    engines: {
      grok: {
        status: 'ok',
        plan_source: 'pty_tui',
        plan_remaining_available: true,
        plan_type: 'SuperGrok Heavy',
        plan_observed_at: '2026-12-18T16:05:00.000Z',
        stale: false,
        windows: [{ id: 'weekly', window: 'weekly', remaining_percent: 99, used_percent: 1, semantics: 'used', reset_time: '2026-12-23T12:41:00.000Z', reset_passed: false }],
      },
    },
  }, 'all');
  assert.match(superGrok.description, /\*\*🚀 SuperGrok Heavy\*\*\n🟩{10} \*\*99%\*\*\n周三 20:41 重置 · 还剩4天20小时/u);

  const unknownGrok = buildQuotaEmbed({
    checked_at: '2026-12-18T16:00:00.000Z',
    engines: {
      grok: {
        status: 'ok',
        plan_source: 'pty_tui',
        plan_remaining_available: false,
        plan_type: 'SuperGrok Heavy',
        stale: false,
        windows: [{ id: 'weekly', window: 'weekly', remaining_percent: null, used_percent: null, raw_percent: 1, semantics: 'unknown', reset_passed: false }],
      },
    },
  }, 'grok');
  assert.match(unknownGrok.description, /\*\*🚀 SuperGrok Heavy\*\*\n⚪ 已读取进度 1%（语义未确认，暂不换算余量）/);
  assert.doesNotMatch(unknownGrok.description, /\*\*0%\*\*|🟩|🟨|🟥/);
});

test('handleDiscordInteraction /quota resolves three live engines even under launchd-stripped PATH', async t => {
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const { collectQuota, resolveQuotaBins } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-launchd-quota-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeHome = path.join(tmp, 'home');
  const grokHome = path.join(fakeHome, '.grok');
  const codexHome = path.join(fakeHome, '.codex');
  const staleUltra = path.join(tmp, 'grok-stale.json');
  fs.mkdirSync(path.join(fakeHome, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(grokHome, 'bin'), { recursive: true });
  fs.writeFileSync(staleUltra, JSON.stringify({
    observed_at: '2026-12-15T16:47:14.000Z',
    plan_type: 'ultra',
    windows: [{ id: 'weekly', remaining_percent: 91.53, reset_time: '2026-12-16T12:41:51.829Z' }],
  }));

  fs.writeFileSync(path.join(fakeHome, '.local', 'bin', 'agy'), `#!/usr/bin/env node
console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [{ id: 'gw', window: 'weekly', remaining_fraction: 0.057, reset_time: '2026-12-20T00:48:01Z' }] },
  { name: 'Claude and GPT models', buckets: [{ id: 'cw', window: 'weekly', remaining_fraction: 0.226, reset_time: '2026-12-22T14:37:09Z' }] }
] } } }));
`, { mode: 0o755 });

  fs.writeFileSync(path.join(fakeHome, '.local', 'bin', 'codex'), `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === 'account/rateLimits/read') {
    console.log(JSON.stringify({ id: msg.id, result: { rateLimits: { planType: 'pro', primary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: 1797906952 } } } }));
  }
});
`, { mode: 0o755 });

  fs.writeFileSync(path.join(grokHome, 'bin', 'grok'), `#!/usr/bin/env node
if (process.argv[2] === 'usage') { console.error("Run /usage inside grok instead."); process.exit(1); }
process.stdout.write('❯ ');
process.stdin.on('data', (c) => {
  if (String(c).includes('/usage')) {
    process.stdout.write('Weekly limit (SuperGrok Heavy)' + '░'.repeat(30) + '1%Resets: December 23, 20:41\\n');
  }
});
setTimeout(() => process.exit(0), 3000);
`, { mode: 0o755 });

  const strippedEnv = { HOME: fakeHome, PATH: '/usr/bin:/bin' };
  const liveCfg = {
    users: { reader: { allowed_agents: ['*'] } },
    agents: { g: { runtime: 'grok-cli', runtime_options: { bin: 'grok' } } },
    quota: { cache_files: { grok: staleUltra } },
  };
  const restCalls = [];
  const now = Date.parse('2026-12-18T16:08:00.000Z'); // 2026-12-19 00:08 BJT

  await handleDiscordInteraction({
    initConfig: liveCfg,
    token: 'mock-tok',
    interaction: { id: 'i-q', token: 't-q', application_id: 'app1', type: 2, user: { id: 'reader' }, channel_id: 'ch1', data: { name: 'quota' } },
    rest: async (method, route, _tok, body) => { restCalls.push({ method, route, body }); return { ok: true }; },
    collectQuotaFn: (opts) => collectQuota({
      ...opts,
      ...resolveQuotaBins(liveCfg, { env: strippedEnv, homeDir: fakeHome }),
      codexHome,
      grokHome,
      now,
    }),
  });

  assert.equal(restCalls.length, 2);
  const embed = restCalls[1].body.embeds[0];
  assert.equal(embed.title, '📊 AI 额度总览 · 00:08');
  assert.match(embed.description, /\*\*💎 Gemini（AGY）\*\*\n🟥⬜{9} \*\*5\.7%\*\*\n明天 08:48 重置 · 还剩1天8小时/u);
  assert.match(embed.description, /\*\*🟠 Claude & GPT（AGY）\*\*\n🟨🟨⬜{8} \*\*22\.6%\*\*\n周二 22:37 重置 · 还剩3天22小时/u);
  assert.match(embed.description, /\*\*⚡ Codex Pro\*\*\n🟩{8}⬜⬜ \*\*84%\*\*\n周二 10:35 重置 · 还剩3天10小时/u);
  assert.match(embed.description, /\*\*🚀 SuperGrok Heavy\*\*\n🟩{10} \*\*99%\*\*\n周三 20:41 重置 · 还剩4天20小时/u);
  assert.doesNotMatch(embed.description, /Ultra|快照已过期/);
});

test('status card highlights abnormal/queued/offline members, toggles member expansion and hides technical IDs', async t => {
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const snapshot = {
    daemon: { alive: true, pid: 25684 },
    outbox_pending: 2,
    channels: { discord: { enabled: true, enabled_bindings: 8, total_bindings: 8, dynamic_bindings: 1 } },
    voice: { mode: 'auto', premium: { today_chars: 120, daily_char_limit: 20000 }, free: { today_chars: 0 } },
    agents: [
      { id: 'worker-a', name: '👑 总协调', runtime: 'wait-queue', listener: 'listening', alive: true, pid: 1001, queued: 0, consecutive_failures: 0 },
      { id: 'worker-b', name: '⚡ 编码助手', runtime: 'codex-exec', listener: 'ready', alive: true, queued: 0, consecutive_failures: 0 },
      { id: 'worker-c', name: '⚡ 编码助手', runtime: 'agy-cli', listener: 'running', alive: true, queued: 0, consecutive_failures: 0 },
      { id: 'worker-q', name: '📡 研发助理', runtime: 'wait-queue', listener: 'busy_grace', alive: true, queued: 3, consecutive_failures: 0 },
      { id: 'worker-off', name: '🛠️ 运维助理', runtime: 'wait-queue', listener: 'offline', alive: false, queued: 1, consecutive_failures: 2 },
    ],
  };
  const callStatus = async (name, rows) => {
    const calls = [];
    const component = name.startsWith('relay:');
    await handleDiscordInteraction({
      initConfig: { users: { reader: { allowed_agents: ['*'] } } },
      collectStatusFn: () => snapshot,
      interaction: {
        id: 'i1', token: 'tok', user: { id: 'reader' }, channel_id: 'room',
        message: { id: 'm1', components: rows, flags: 64 },
        type: component ? 3 : 2,
        data: component ? { custom_id: name } : { name },
      },
      rest: async (_m, _r, _tok, body) => { calls.push(body); return { ok: true }; },
    });
    return calls[0];
  };

  const summary = await callStatus('status');
  const embed = summary.data.embeds[0];
  assert.equal(embed.timestamp, undefined);
  assert.match(embed.title, /^📡 运行状态总览 · \d{2}:\d{2}$/);
  assert.match(embed.description, /存在异常，需要关注/);
  assert.match(embed.description, /⚠️ \*\*需关注（2）\*\*/);
  assert.match(embed.description, /• 🛠️ 运维助理 — 🔴 离线 · 排队 1 · 连续失败 2/);
  assert.match(embed.description, /• 📡 研发助理 — 🟡 忙碌过渡 · 排队 3/);
  assert.match(embed.description, /✅ \*\*正常在线（3 位）\*\*\n👑 总协调 · ⚡ 编码助手 #1 · ⚡ 编码助手 #2/);
  assert.doesNotMatch(embed.description, /25684|1001|pid=|wait-queue|codex-exec|agy-cli|worker-a|worker-off/);

  const detail = await callStatus('relay:status:detail', summary.data.components);
  assert.equal(detail.type, 7);
  assert.match(detail.data.embeds[0].description, /• 👑 总协调 — 监听中\n• ⚡ 编码助手 #1 — 就绪\n• ⚡ 编码助手 #2 — 运行中/);
  const refreshedDetail = await callStatus('relay:status:refresh:detail', detail.data.components);
  assert.match(refreshedDetail.data.embeds[0].description, /• ⚡ 编码助手 #2 — 运行中/);
  const collapsed = await callStatus('relay:status:summary', refreshedDetail.data.components);
  assert.match(collapsed.data.embeds[0].description, /👑 总协调 · ⚡ 编码助手 #1 · ⚡ 编码助手 #2/);
});

test('switch, archive confirm and flow hide technical IDs and disambiguate duplicate display names', async t => {
  const { store, invoke, initConfig } = interactionFixture(t);
  initConfig.agents = {
    'codex-main': { name: '⚡ 极速助手', runtime: 'codex-exec' },
    'agy-dup': { name: '通用专家', runtime: 'agy-cli' },
    'codex-dup': { name: '通用专家', runtime: 'codex-exec' },
  };
  await store.upsertClone({ clone_id: 'local/t1', runtime_agent: 'codex-main', channel_id: 'room', status: 'waiting' });
  await store.writeListenerState('codex-main', { thread_sessions: { room: { session_id: 'sess-codex-main' } } });

  const preview = patched(await invoke('switch'));
  const menu = controls(preview)[0];
  assert.deepEqual(menu.options.map(o => o.label), ['Codex · ⚡ 极速助手（当前）', 'AGY CLI', 'Codex · 通用专家']);
  assert.match(preview.data.embeds[0].description, /・引擎：Codex · ⚡ 极速助手/);
  assert.doesNotMatch(preview.data.embeds[0].description, /codex-main/);

  const picked = patched(await invoke(menu.custom_id, { values: [menu.options[1].value] }));
  assert.match(picked.data.embeds[0].description, /・引擎：Codex · ⚡ 极速助手 → \*\*AGY CLI\*\*/);
  const chosen = patched(await invoke(controls(picked)[1].custom_id, { values: ['gemini-4-carbon'] }));
  const ok = patched(await invoke(findId(chosen, '应用更改')));
  assert.match(ok.data.embeds[0].description, /Codex → \*\*AGY CLI\*\*/);
  assert.doesNotMatch(ok.data.embeds[0].description, /codex-main|agy-dup/);

  const taskCard = await invoke('task');
  assert.equal(controls(taskCard).some(b => b.label?.includes('归档当前任务')), false);
  assert.match(taskCard.data.embeds[0].description, /<#room>\n　AGY · 待命中/);
  assert.doesNotMatch(taskCard.data.embeds[0].description, /agy-dup/);

  // Verify residual system fields cleaned in /flow (unknown kind -> 消息).
  store.recordPeerFlow({ from: 'codex-main', to: 'agy-dup', kind: 'custom_internal', summary: 'hello' });
  const flowEmbed = (await invoke('flow', {}, 'admin', 'hub')).data.embeds[0];
  assert.match(flowEmbed.description, /⚡ 极速助手 → 通用专家（消息）/);
});

test('quota card handles dual-window Codex cross-day 5h reset and labels 5h-only windows explicitly', async () => {
  const { buildQuotaEmbed } = await import('../src/adapters/channel/discord-panels.mjs');
  const dualCodex = buildQuotaEmbed({
    checked_at: '2026-12-18T15:48:00.000Z', // 2026-12-18 23:48 BJT
    engines: {
      codex: {
        status: 'ok',
        plan_type: 'pro',
        windows: [
          { id: 'primary', window_minutes: 10080, remaining_percent: 84, reset_time: '2026-12-22T02:35:00.000Z', reset_passed: false },
          { id: 'secondary', window_minutes: 300, remaining_percent: 95, reset_time: '2026-12-18T18:30:00.000Z', reset_passed: false },
        ],
      },
    },
  }, 'codex');
  assert.match(dualCodex.description, /\*\*⚡ Codex Pro\*\*\n🟩{8}⬜⬜ \*\*84%\*\*\n周二 10:35 重置 · 还剩3天10小时\n5小时：95% · 明天 02:30 重置/u);

  const weeklyOnly = buildQuotaEmbed({
    checked_at: '2026-12-18T15:48:00.000Z',
    engines: {
      codex: {
        status: 'ok',
        plan_type: 'pro',
        windows: [{ id: 'primary', window_minutes: 10080, remaining_percent: 84, reset_time: '2026-12-22T02:35:00.000Z', reset_passed: false }],
      },
    },
  }, 'codex');
  assert.doesNotMatch(weeklyOnly.description, /5小时/);

  const fiveHourOnly = buildQuotaEmbed({
    checked_at: '2026-12-18T15:48:00.000Z',
    engines: {
      agy: {
        status: 'ok',
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'g-5', window: '5h', remaining_percent: 92, reset_time: '2026-12-18T18:30:00.000Z', reset_passed: false }] }],
      },
      codex: {
        status: 'ok',
        plan_type: 'pro',
        windows: [{ id: 'primary', window_minutes: 300, remaining_percent: 88, reset_time: '2026-12-18T18:30:00.000Z', reset_passed: false }],
      },
    },
  }, 'all');
  assert.match(fiveHourOnly.description, /\*\*💎 Gemini（AGY）\*\*\n🟩{9}⬜ \*\*92%\*\*（5小时）\n明天 02:30 重置 · 还剩2小时42分钟/u);
  assert.match(fiveHourOnly.description, /\*\*⚡ Codex Pro\*\*\n🟩{9}⬜ \*\*88%\*\*（5小时）\n明天 02:30 重置 · 还剩2小时42分钟/u);
});

function threadGateway(t) {
  const { store } = interactionFixture(t);
  const adapter = new DiscordChannelAdapter();
  const original = globalThis.WebSocket;
  let receive;
  globalThis.WebSocket = class {
    addEventListener(type, fn) { if (type === 'message') receive = fn; }
    close() {}
  };
  t.after(() => { adapter.stop(); globalThis.WebSocket = original; });
  const binding = { agent: 'owner', channel_id: '10', bot_token_ref: 'mock', inherit_parent_threads: true };
  const bindings = [binding];
  const config = { configPath: path.join(store.stateDir, 'unused.json'), attachment_dir: store.stateDir,
    users: { user: { allowed_agents: ['*'] } }, channels: { discord: { bindings } },
    agents: { owner: { runtime: 'wait-queue', trust_domain: 'personal', cwd: process.cwd() } } };
  const delivered = [], jobs = [], requests = [], logs = [];
  const enqueue = store.enqueueOutbox.bind(store);
  store.enqueueOutbox = job => { jobs.push(job); return enqueue(job); };
  store.log = line => logs.push(line);
  adapter._startTokenGroup({ bindings, tokenRefs: new Set(['mock']), token: 'mock' }, config, store,
    async item => { delivered.push(item); return { delivered: 'dispatched', status: { alive: true } }; },
    { rest: async (...args) => { requests.push(args); return { ok: true }; } });
  const emit = (type, d) => receive({ data: JSON.stringify({ op: 0, t: type, d }) });
  const update = (id, archived = false) => emit('THREAD_UPDATE', { id, parent_id: '10', thread_metadata: { archived } });
  const send = (channel_id, id, content, attachments = []) => emit('MESSAGE_CREATE',
    { channel_id, id, content, attachments, author: { id: 'user' } });
  return { store, config, delivered, jobs, logs, requests, update, send };
}

test('manual thread pauses are visible, throttled by reason and never reach the desktop queue', async t => {
  const { store, config, delivered, jobs, logs, requests, update, send } = threadGateway(t);
  await update('20');
  await send('20', '21', 'hello');
  await send('20', '22', 'hello');
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].body, /暂停.*未进入主会话.*后台引擎/);
  assert.deepEqual(jobs[0], { channel: 'discord', channelId: '20', replyTo: '21', plain: true,
    agent: 'owner', body: jobs[0].body });
  config.agents.worker = { runtime: 'codex-exec', allowed_cwds: ['..'] };
  await send('20', '23', '用 Codex');
  assert.match(jobs[1].body, /信任域/);
  config.agents.worker.trust_domain = 'personal';
  await send('20', '24', '用 Codex');
  assert.match(jobs[2].body, /目录/);
  for (const reason of ['no_matching_headless_runtime', 'trust_domain_mismatch', 'cwd_escalation']) {
    assert.ok(logs.some(line => line.includes(reason)));
  }
  assert.equal(requests.length, 0);
  store.enqueueOutbox = undefined;
  await update('30');
  await send('30', '31', 'hello');
  assert.deepEqual(requests[0].slice(0, 2), ['POST', '/channels/30/messages']);
  assert.equal(requests[0][3].message_reference.message_id, '31');
  assert.equal(store.readThreadRoute('20'), null);
  assert.equal(delivered.length, 0);
  assert.equal(store.peekCount('owner'), 0);
});

test('voice locks the inherited worker and parent bot while formal clones survive archive and reopen', async t => {
  const { enqueueDiscordReply } = await import('../src/cli/daemon.mjs');
  const { taskPanel } = await import('../src/adapters/channel/discord-panels.mjs');
  const { store, config, delivered, jobs, update, send } = threadGateway(t);
  const worker = { runtime: 'agy-cli', trust_domain: 'personal', runtime_options: { cwd: process.cwd() } };
  config.agents.worker = worker;
  config.channels.discord.bindings[0].voice_first_turn = 'inherit_default';
  config.agents.other = { ...worker, runtime: 'codex-exec' };
  await update('20');
  await send('20', '21', '', [{ filename: 'voice.ogg', content_type: 'audio/ogg', duration_secs: 2 }]);
  assert.equal(store.readThreadRoute('20').runtime_agent, 'worker');
  assert.equal(delivered[0].meta.input_mode, 'voice');
  assert.equal(delivered[0].meta.voice_duration_secs, 2);
  await update('20', true);
  await update('20');
  await send('20', '22', '/use codex');
  assert.equal(delivered.length, 2);
  for (const item of delivered) {
    assert.equal(item.target, 'worker');
    assert.equal(item.meta.discord_reply_agent, 'owner');
    enqueueDiscordReply({ store, latestCfg: config, agentId: item.target, agentCfg: worker, lastHuman: item, replyText: 'ok' });
  }
  assert.deepEqual(jobs.map(j => [j.agent, j.channelId, j.replyTo, j.voice]),
    [['owner', '20', '21', true], ['owner', '20', '22', false]]);

  await store.upsertClone({ owner: 'owner', slug: 'task', runtime_agent: 'worker', channel_id: '30',
    parent_channel_id: '10', bot_token_ref: 'mock' });
  const key = 'discord:thread:30';
  store.writeListenerState('worker', { thread_sessions: { [key]: { session_id: 'preserved' } } });
  await update('30', true);
  assert.equal(store.findCloneByThread('30').dormant, true);
  assert.match(taskPanel(config, store.readClones(), '*', false).embeds[0].description, /💤.*\n.*休眠/);
  await update('30');
  assert.equal(store.findCloneByThread('30').dormant, false);
  await update('30', true);
  await send('30', '31', '/use codex');
  assert.equal(store.findCloneByThread('30').dormant, false);
  assert.equal(store.readThreadRoute('30'), null);
  const item = delivered[2];
  assert.equal(item.target, 'worker');
  assert.equal(item.meta.session_key, key);
  const spec = await getRuntimeAdapter('agy-cli').buildCommand({ agentCfg: worker, items: [item], prompt: 'hello',
    sessionKey: item.meta.session_key, prevState: store.readListenerState('worker') });
  assert.deepEqual(spec.args.slice(spec.args.indexOf('-r'), spec.args.indexOf('-r') + 2), ['-r', 'preserved']);
  delete config.channels.discord.bindings[0].voice_first_turn;
  await send('30', '32', '', voiceClip);
  assert.equal(delivered[3].target, 'worker');
  assert.equal(delivered[3].meta.input_mode, 'voice');
  assert.equal(store.readPendingThreadTurn('30'), null);
  assert.equal(store.readThreadRoute('30'), null);
});

async function pickVoice(gateway, tid, choice, user = 'user') {
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const { config, store, delivered, jobs } = gateway;
  const responses = [];
  const result = await handleDiscordInteraction({
    interaction: { id: '1', token: 'mock', type: 3, channel_id: tid, user: { id: user },
      data: { custom_id: 'relay:thread:pick:' + tid + ':' + choice },
      message: { components: jobs.at(-1).components, message_reference: { message_id: jobs.at(-1).replyTo } } },
    initConfig: { ...config, configPath: '' }, store, botBindings: config.channels.discord.bindings,
    rest: async (...args) => { responses.push(args[3]); return { ok: true }; },
    deliver: async item => delivered.push(item),
  });
  return { result, response: responses[0] };
}

const voiceClip = [{ filename: 'voice.ogg', content_type: 'audio/ogg', duration_secs: 2, url: 'data:audio/ogg;base64,dGVzdA==' }];

test('manual voice waits for an authorized choice and delivers concurrent clips once in order', async t => {
  const gateway = threadGateway(t);
  const { store, config, delivered, jobs, update, send } = gateway;
  const worker = { trust_domain: 'personal', runtime_options: { cwd: process.cwd() } };
  config.agents.primary = { ...worker, runtime: 'agy-cli' };
  config.agents.secondary = { ...worker, runtime: 'codex-exec',
    runtime_options: { cwd: process.cwd(), model: 'gpt-6.3-astra', reasoning_effort: 'high' } };
  config.agents.blocked = { ...worker, runtime: 'grok-cli', trust_domain: 'work' };
  await update('40');
  await Promise.all(['41', '42'].map(id => send('40', id, '', voiceClip)));
  assert.equal(delivered.length, 0);
  assert.equal(store.peekCount('owner'), 0);
  assert.equal(store.readThreadRoute('40'), null);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].replyTo, '41');
  assert.deepEqual(jobs[0].components.flatMap(row => row.components.map(b => b.custom_id)),
    ['default', 'codex', 'cancel'].map(choice => 'relay:thread:pick:40:' + choice));
  assert.equal((await pickVoice(gateway, '40', 'codex', 'stranger')).result.authorized, false);
  assert.equal(store.readThreadRoute('40'), null);
  config.agents.secondary.runtime_options.reasoning_effort = 'xhigh';
  assert.match((await pickVoice(gateway, '40', 'codex')).response.data.content, /高耗额/);
  assert.equal(store.readPendingThreadTurn('40').msgId, '41');
  config.agents.secondary.runtime_options.reasoning_effort = 'high';
  assert.match((await pickVoice(gateway, '40', 'codex')).response.data.content, /已锁定/);
  assert.equal(store.readPendingThreadTurn('40'), null);
  await pickVoice(gateway, '40', 'agy');
  assert.deepEqual(delivered.map(item => item.id), ['41', '42']);
  for (const item of delivered) {
    assert.equal(item.meta.input_mode, 'voice');
    assert.equal(fs.readFileSync(item.attachments[0], 'utf8'), 'test');
    assert.equal(item.meta.discord_reply_agent, 'owner');
    assert.equal(item.meta.session_key, 'discord:thread:40');
    assert.equal(item.meta.runtime_overrides.model, 'gpt-6.3-astra');
    assert.equal(item.meta.runtime_overrides.reasoning_effort, 'high');
  }
  await send('40', '43', '/use grok');
  await send('40', '44', '', voiceClip);
  assert.deepEqual(delivered.map(item => item.target), Array(4).fill('secondary'));
  assert.equal(jobs.length, 1);
});

test('voice without a scoped worker pauses until cancellation or thread cleanup', async t => {
  const { cleanupThreadState } = await import('../src/adapters/channel/discord-bindings.mjs');
  const gateway = threadGateway(t);
  const { store, delivered, jobs, update, send } = gateway;
  await update('50');
  await send('50', '51', '', voiceClip);
  assert.match(jobs[0].body, /暂停.*已保留/);
  assert.equal(jobs[0].components[0].components.length, 1);
  assert.match((await pickVoice(gateway, '50', 'cancel')).response.data.content, /已取消/);
  assert.equal(store.readPendingThreadTurn('50'), null);
  await send('50', '52', '', voiceClip);
  assert.equal(store.readPendingThreadTurn('50').msgId, '52');
  await cleanupThreadState({ store, threadId: '50' });
  assert.equal(store.readPendingThreadTurn('50'), null);
  assert.equal(delivered.length, 0);
});

test('CLI preselection validates parent and runtime before REST and persists the exact selection', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-selection-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, body: JSON.parse(body) });
    res.end(JSON.stringify({ id: String(9000 + requests.length) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const cfg = path.join(tmp, 'config.json');
  const cwd = path.join(tmp, 'task');
  fs.mkdirSync(cwd);
  const worker = { runtime: 'codex-exec', trust_domain: 'local', allowed_roles: ['owner'],
    runtime_options: { cwd: tmp, model: 'gpt-astra', allowed_models: ['gpt-astra'] } };
  const orchestrator = 'gemini-pro-orchestrator-neon';
  const planner = 'gemini-4-neon-high';
  const binding = { agent: 'parent', channel_id: '100', cwd, allowed_roles: ['owner'],
    bot_token_ref: 'env:RELAY_MOCK_TOKEN' };
  const stateDir = path.join(tmp, 'state');
  fs.writeFileSync(cfg, JSON.stringify({
    state_dir: stateDir, attachment_dir: path.join(tmp, 'att'),
    agents: {
      parent: { runtime: 'wait-queue', trust_domain: 'local', cwd: tmp },
      worker, remote: { ...worker, trust_domain: 'remote' }, broad: { ...worker, cwd: path.dirname(tmp) },
      other: worker, unrestricted: { ...worker, allowed_roles: ['*'] },
      gem: { ...worker, runtime: 'agy-cli', runtime_options: { cwd: tmp, model: planner,
        allowed_models: [planner, orchestrator, 'gemini-4-carbon-high'] } },
    },
    channels: { discord: { enabled: true, bindings: [binding, { ...binding, channel_id: '101', enabled: false },
      { ...binding, channel_id: '102', agent: 'other' }] } },
  }));
  const run = (...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['bin/agent-relay.mjs', ...args, '--config', cfg, '--json'],
      { timeout: 5000, env: { ...process.env, RELAY_MOCK_TOKEN: 'mock' } }, (err, stdout, stderr) =>
        err ? reject(Object.assign(new Error(stderr || stdout), { code: err.code, stdout })) : resolve(stdout));
  });
  const preview = (...args) => run('clones', 'preselect', ...args);
  for (const cid of ['101', '102', '999']) {
    await assert.rejects(preview('--owner', 'parent', '--channel-id', cid), err => {
      assert.equal(err.code, 1);
      assert.deepEqual(JSON.parse(err.stdout), { ok: false, action: 'pause', reason: 'unknown_parent_binding' });
      return true;
    });
  }
  await assert.rejects(preview('--channel-id', '100', '--engine', 'unrestricted'), /roles_restricted/);
  const route = JSON.parse(await preview('--owner', 'parent', '--channel-id', '100', '--text', '用 Codex Astra，强度 High'));
  assert.equal(route.cwd, cwd);
  assert.equal(route.runtime_agent, 'worker');
  const create = (...args) => run('discord', 'create-thread', '--agent', 'parent', '--channel-id', '100',
    '--name', 'sample', '--api-base', 'http://127.0.0.1:' + server.address().port, ...args);
  await assert.rejects(create('--preselected'), /requires --bind/);
  await assert.rejects(create('--bind', 'worker', '--model', 'invalid', '--from-message', '11'), /model_mismatch/);
  for (const [id, reason, ...args] of [
    ['remote', /trust_domain_mismatch/], ['broad', /cwd_escalation/], ['missing', /no_matching_headless_runtime/],
    ['other', /static_owner_forbidden/], ['codex', /runtime_agent_mismatch/],
    ['worker', /confirm_high_cost/, '--effort', 'xhigh'],
    ['gem', /confirm_high_cost/, '--model', orchestrator, '--orchestrator-planner', planner],
    ['gem', /planner_disallowed/, '--model', orchestrator, '--orchestrator-planner', 'gemini-4-carbon-high', '--allow-high-cost'],
    ['gem', /planner_disallowed/, '--model', orchestrator, '--orchestrator-planner', 'gemini-4-neon-low', '--allow-high-cost'],
  ]) await assert.rejects(create('--preselected', '--bind', id, ...args), reason);
  assert.equal(requests.length, 0);
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
  for (const [id, model, effort, expectedPlanner, ...args] of [
    [route.runtime_agent, route.model, 'high', '', '--effort', route.effort],
    ['gem', planner, '', '', '--effort', 'high'],
    ['gem', orchestrator, '', planner, '--orchestrator-planner', planner, '--allow-high-cost'],
  ]) {
    const { binding: clone } = JSON.parse(await create('--preselected', '--bind', id, '--model', model, '--cwd', cwd, ...args));
    const cid = String(9000 + requests.length);
    assert.deepEqual(requests.at(-1), { method: 'POST', url: '/channels/100/threads',
      body: { name: 'sample', type: 11, auto_archive_duration: 10080 } });
    assert.match(clone.clone_id, /^parent\//);
    for (const [key, value] of Object.entries({ agent: id, runtime_agent: id, model, reasoning_effort: effort,
      orchestrator_planner: expectedPlanner, cwd, trust_domain: 'local', channel_id: cid, thread_id: 'discord:thread:' + cid })) {
      assert.equal(clone[key], value, key);
    }
    assert.deepEqual(store.findCloneByThread(cid), clone);
  }
});

test('manual thread clones materialize on auto-takeover and confirm_high_cost/pause cards preserve text, attachments, and family privacy', async t => {
  const gateway = threadGateway(t);
  const { store, config, delivered, jobs, update, send } = gateway;
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const { resolveActor } = await import('../src/core/clones.mjs');
  const { taskPanel } = await import('../src/adapters/channel/discord-panels.mjs');
  const baseOpts = { cwd: process.cwd(), model: 'gpt-6.3-astra', allowed_models: ['gpt-6.3-astra'] };
  config.agents.agyPool = { trust_domain: 'personal', runtime: 'agy-cli', runtime_options: { cwd: process.cwd(), model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high', 'gemini-pro-orchestrator-neon'] } };
  config.agents.codexPool = { trust_domain: 'personal', runtime: 'codex-exec', runtime_options: { ...baseOpts, allowed_efforts: ['medium', 'xhigh'] } };

  // 1. Normal auto-takeover creates a canonical clone usable via clones resolve & /task without duplicates.
  await update('60');
  await send('60', '61', 'normal first turn');
  await send('60', '62', 'follow up');
  assert.equal(delivered.length, 2);
  const autoClone = store.findCloneByThread('60');
  assert.ok(autoClone);
  assert.equal(autoClone.runtime_agent, 'agyPool');
  assert.equal(autoClone.source, 'manual_thread');
  assert.equal(store.readClones().filter(c => c.channel_id === '60').length, 1);
  assert.equal(resolveActor(autoClone.slug, { config, store, callerActor: 'owner' }).actor, autoClone.clone_id);
  assert.match(taskPanel(config, store.readClones(), '*', false).embeds[0].description, /<#60>/);

  // 2. High-cost text + attachment preserves content & attachments + follow-up turns, and owner approval completes delivery.
  const imgAtt = [{ filename: 'spec.txt', content_type: 'text/plain', url: 'data:text/plain;base64,aGVsbG8tdGV4dA==' }];
  await update('65');
  await send('65', '66', '用 Codex Astra，强度 极高 检查这段代码', imgAtt);
  await send('65', '67', '补充说明也要保留');
  assert.equal(delivered.length, 2);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].replyTo, '66');
  const ids65 = jobs[0].components.flatMap(r => r.components.map(b => b.custom_id));
  assert.ok(ids65.includes('relay:thread:pick:65:approve_high_cost'));
  assert.ok(ids65.includes('relay:thread:pick:65:cancel'));
  assert.match(jobs[0].body, /已保留消息与附件/);

  // Non-owner cannot approve high-cost; owner approval delivers both retained turns with attachment intact.
  const click65 = async (choice, userId) => {
    const res = [];
    const out = await handleDiscordInteraction({
      interaction: { id: 'i-' + userId, token: 'mock', type: 3, channel_id: '65', user: { id: userId },
        data: { custom_id: 'relay:thread:pick:65:' + choice },
        message: { components: jobs[0].components, message_reference: { message_id: '66' } } },
      initConfig: { ...config, users: { user: { name: 'Member', role: 'partner', allowed_agents: ['*'] }, boss: { name: 'Boss', role: 'owner', allowed_agents: ['*'] } }, configPath: '' },
      store, botBindings: config.channels.discord.bindings,
      rest: async (...a) => { res.push(a[3]); return { ok: true }; },
      deliver: async item => delivered.push(item),
    });
    return { out, res };
  };
  assert.equal((await click65('approve_high_cost', 'user')).out.authorized, false);
  const approved = await click65('approve_high_cost', 'boss');
  assert.equal(approved.out.handled, true);
  assert.equal(delivered.length, 4);
  assert.equal(delivered[2].content, '用 Codex Astra，强度 极高 检查这段代码');
  assert.equal(fs.readFileSync(delivered[2].attachments[0], 'utf8'), 'hello-text');
  assert.equal(delivered[3].content, '补充说明也要保留');
  assert.equal(delivered[2].target, 'codexPool');
  assert.ok(store.findCloneByThread('65'));

  // 3. Neutral Orchestrator confirm uses 编排 wording (not 高耗) & family_restricted hides internal domain/cwd.
  const { formatThreadPauseNotice } = await import('../src/core/thread-preselect.mjs');
  const neutralText = formatThreadPauseNotice(
    { ok: false, action: 'confirm_high_cost', is_high_cost: false, warning: '自动编排的 Executor 模型由系统自动路由' },
    { ownerId: 'fam', ownerName: '家庭管家', trustDomain: 'family_restricted' },
  );
  assert.match(neutralText, /请确认子区编排配置（家庭管家）/);
  assert.doesNotMatch(neutralText, /family_restricted|高耗/);
});

test('discord prompt-create-thread posts parent-channel card, supports --ray-thread-stdin continuation, guards double clicks, and handles cancel', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-prompt-ct-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { handleDiscordInteraction } = await import('../src/adapters/channel/discord-interactions.mjs');
  const posted = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body || '{}');
    posted.push({ method: req.method, url: req.url, data });
    res.end(JSON.stringify({ id: String(8000 + posted.length), name: data.name || 'created-thread' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const cwd = path.join(tmp, 'threads');
  fs.mkdirSync(cwd, { recursive: true });
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const liveCfg = {
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    users: {
      boss: { role: 'owner', name: 'Boss', allowed_agents: ['*'] },
      member: { role: 'partner', name: 'Member', allowed_agents: ['*'] },
    },
    agents: {
      coord: { runtime: 'wait-queue', trust_domain: 'personal', cwd: tmp },
      agySafe: { runtime: 'agy-cli', trust_domain: 'personal', allowed_roles: ['owner', 'partner'], runtime_options: { cwd, allowed_cwds: [cwd], model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high'] } },
      codexSafe: { runtime: 'codex-exec', trust_domain: 'personal', allowed_roles: ['owner', 'partner'], runtime_options: { cwd, allowed_cwds: [cwd], model: 'gpt-6.3-astra', allowed_models: ['gpt-6.3-astra'], allowed_efforts: ['medium', 'xhigh'] } },
    },
    channels: { discord: { enabled: true, bindings: [{ agent: 'coord', channel_id: '500', cwd, bot_token_ref: 'env:RELAY_MOCK_TOKEN', allowed_roles: ['owner', 'partner'] }] } },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(liveCfg));

  // Reject invalid unexpected key in --ray-thread-stdin
  await assert.rejects(new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [
      'bin/agent-relay.mjs', 'discord', 'prompt-create-thread', '--name', 'bad', '--agent', 'coord',
      '--channel-id', '500', '--ray-thread-stdin', '--config', cfgPath, '--json',
    ], { timeout: 5000, env: { ...process.env, RELAY_MOCK_TOKEN: 'mock' } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || stdout)) : resolve(stdout));
    child.stdin.end(JSON.stringify({ goal: 'x', extra_cmd: 'evil' }));
  }), /ray_thread_unexpected_key/);

  // Prompt with --ray-thread-stdin and high-cost request -> posts parent channel card
  const promptRes = JSON.parse(await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [
      'bin/agent-relay.mjs', 'discord', 'prompt-create-thread', '--name', 'audit-task', '--agent', 'coord',
      '--channel-id', '500', '--cwd', cwd, '--engine', 'codexSafe', '--effort', 'xhigh',
      '--ray-thread-stdin', '--api-base', 'http://127.0.0.1:' + server.address().port, '--config', cfgPath, '--json',
    ], { timeout: 5000, env: { ...process.env, RELAY_MOCK_TOKEN: 'mock' } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || stdout)) : resolve(stdout));
    child.stdin.end(JSON.stringify({ goal: 'Audit subsystem', acceptance: 'All pass', no_bootstrap: false }));
  }));
  assert.equal(promptRes.ok, true);
  assert.equal(posted.at(-1).url, '/channels/500/messages');
  const buttons = posted.at(-1).data.components.flatMap(r => r.components);
  assert.ok(buttons.some(b => b.custom_id === `relay:ct:${promptRes.draft_id}:approve_high_cost`));
  assert.ok(buttons.some(b => b.custom_id === `relay:ct:${promptRes.draft_id}:default`));
  assert.ok(buttons.some(b => b.custom_id === `relay:ct:${promptRes.draft_id}:cancel`));

  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
  const spawnedCalls = [];
  const restCalls = [];
  const clickCt = (draftId, choice, userId = 'boss', extra = {}) => handleDiscordInteraction({
    interaction: { id: 'ct-' + choice + '-' + userId, application_id: 'app1', token: 'tok', type: 3, channel_id: '500',
      user: { id: userId }, data: { custom_id: `relay:ct:${draftId}:${choice}` }, message: { components: posted.at(-1).data.components } },
    token: 'mock-tok',
    initConfig: { ...liveCfg, configPath: '' }, store, botBindings: liveCfg.channels.discord.bindings,
    rest: async (...args) => { restCalls.push(args); return { ok: true, data: { id: '9911', name: 'audit-task' } }; },
    spawnHelperFn: async (bin, args) => {
      spawnedCalls.push({ bin, args });
      return { thread_id: '7788', clone_id: 'coord/audit-task', bind: 'codexSafe' };
    },
    ...extra,
  });

  // Member cannot approve high-cost; owner approval executes fixed spawn args cleanly & blocks both concurrent and post-completion replays.
  assert.equal((await clickCt(promptRes.draft_id, 'approve_high_cost', 'member')).authorized, false);
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const slowRun = clickCt(promptRes.draft_id, 'approve_high_cost', 'boss', {
    spawnHelperFn: async (bin, args) => {
      spawnedCalls.push({ bin, args });
      await slowGate;
      return { thread_id: '7788', clone_id: 'coord/audit-task', bind: 'codexSafe' };
    },
  });
  await new Promise(r => setTimeout(r, 20));
  const concurrentReplay = await clickCt(promptRes.draft_id, 'approve_high_cost', 'boss');
  assert.match(concurrentReplay.error, /已处理|已过期/);
  releaseSlow();
  const okCt = await slowRun;
  assert.equal(okCt.handled, true);
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].args[0], 'spawn');
  assert.ok(spawnedCalls[0].args.includes('--no-prompt'));
  assert.ok(spawnedCalls[0].args.includes('--allow-high-cost'));
  assert.ok(spawnedCalls[0].args.includes('Audit subsystem'));
  assert.ok(restCalls.some(c => c[0] === 'PATCH' && c[1].endsWith('/messages/@original') && /7788/.test(c[3].content)));
  const postReplay = await clickCt(promptRes.draft_id, 'approve_high_cost', 'boss');
  assert.match(postReplay.error, /已失效/);

  // Plain prompt-create-thread without --ray-thread-stdin invokes createThread directly & cancel deletes draft.
  const plainPrompt = JSON.parse(await new Promise((resolve, reject) => {
    execFile(process.execPath, [
      'bin/agent-relay.mjs', 'discord', 'prompt-create-thread', '--name', 'plain-task', '--agent', 'coord',
      '--channel-id', '500', '--cwd', cwd, '--api-base', 'http://127.0.0.1:' + server.address().port,
      '--config', cfgPath, '--json',
    ], { timeout: 5000, env: { ...process.env, RELAY_MOCK_TOKEN: 'mock' } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || stdout)) : resolve(stdout));
  }));
  const createdPlain = await clickCt(plainPrompt.draft_id, 'default', 'boss');
  assert.equal(createdPlain.handled, true);
  assert.ok(createdPlain.created?.binding?.clone_id);
  assert.equal(store.findCloneByThread(createdPlain.created.thread.id).runtime_agent, 'agySafe');

  const cancelPrompt = JSON.parse(await new Promise((resolve, reject) => {
    execFile(process.execPath, [
      'bin/agent-relay.mjs', 'discord', 'prompt-create-thread', '--name', 'cancel-task', '--agent', 'coord',
      '--channel-id', '500', '--cwd', cwd, '--api-base', 'http://127.0.0.1:' + server.address().port,
      '--config', cfgPath, '--json',
    ], { timeout: 5000, env: { ...process.env, RELAY_MOCK_TOKEN: 'mock' } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || stdout)) : resolve(stdout));
  }));
  assert.equal((await clickCt(cancelPrompt.draft_id, 'cancel', 'member')).handled, true);
  assert.equal(store.readCreateThreadDrafts()[cancelPrompt.draft_id], undefined);
});
