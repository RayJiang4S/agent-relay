import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildPrivateChannelOverwrites,
  computeChannelPermissions,
  DISCORD_PERM_ADMIN,
  DISCORD_PERM_MEMBER_DEFAULT,
  DISCORD_PERM_SEND_VOICE,
  DISCORD_PERM_VIEW_CHANNEL,
  DiscordChannelAdapter,
  extractReplyContext,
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

test('same-sender burst merges while multi-sender batch stays separated', () => {
  const e1 = createEnvelope({
    channel: 'discord:#chief',
    source_type: 'human',
    sender: { id: 'u1', name: 'Alice', role: 'owner' },
    target: 'chief',
    msg_id: '101',
    content: '',
    attachments: ['/tmp/photo.png'],
  });
  const e2 = createEnvelope({
    channel: 'discord:#chief',
    source_type: 'human',
    sender: { id: 'u1', name: 'Alice', role: 'owner' },
    target: 'chief',
    msg_id: '102',
    content: 'Please review this screenshot',
  });
  const merged = formatInboundBatch([e1, e2]);
  assert.match(merged, /merged=2/);
  assert.match(merged, /msg_id=102/);
  assert.match(merged, /attachments: \/tmp\/photo\.png/);
  assert.doesNotMatch(merged, /MULTI_SENDER_BATCH/);

  const e3 = createEnvelope({
    channel: 'discord:#family',
    source_type: 'human',
    sender: { id: 'u2', name: 'Bob', role: 'family-adult', soft_hint: 'concise' },
    target: 'chief',
    msg_id: '103',
    content: 'What is tomorrow weather?',
  });
  const multi = formatInboundBatch([e1, e3, e2]);
  assert.match(multi, /MULTI_SENDER_BATCH \| count=2/);
  assert.match(multi, /from=Alice \(owner, uid=u1\) \| msg_id=102 \| reply_to=- \| merged=2/);
  assert.match(multi, /from=Bob \(family-adult, uid=u2\) \| msg_id=103 \| reply_to=- \| hint=concise/);
});

test('local-peer send delivers to queue and enforces max_hops anti-loop guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-test-'));
  try {
    const store = new RelayStateStore({ stateDir: path.join(tmp, 'state'), attachmentDir: path.join(tmp, 'att') });
    const config = {
      defaults: { max_hops: 3, peer_mesh: true },
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        ops: { name: 'Ops', runtime: 'wait-queue' },
      },
      users: {},
    };

    const r1 = await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'ops',
      kind: 'request',
      body: 'Check server status',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.delivered, 'queued_offline');
    assert.equal(store.peekCount('ops'), 1);

    const drained = store.drain('ops');
    const formatted = formatInboundBatch(drained);
    assert.match(formatted, /INBOUND_PEER/);
    assert.match(formatted, /from=Chief \(agent:chief\)/);
    assert.match(formatted, new RegExp(`req_id=${r1.id}`));
    assert.match(formatted, new RegExp(`reply_cmd=agent-relay send --from ops --to chief --kind reply .*--reply-to ${r1.id}`));

    // Self-send blocked
    const selfRes = await sendPeerMessage({ config, store, fromAgent: 'chief', toAgent: 'chief', body: 'hi' });
    assert.equal(selfRes.ok, false);
    assert.equal(selfRes.error, 'self_send_blocked');

    // Anti-loop hop guard blocks request at hop === max_hops
    const loopRes = await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'ops',
      kind: 'request',
      hop: 3,
      body: 'looping?',
    });
    assert.equal(loopRes.ok, false);
    assert.match(loopRes.error, /max_hops_exceeded/);

    // Reply at hop === max_hops is still allowed so final answer can land
    const finalReply = await sendPeerMessage({
      config,
      store,
      fromAgent: 'ops',
      toAgent: 'chief',
      kind: 'reply',
      hop: 3,
      threadId: r1.thread_id,
      body: 'All healthy.',
    });
    assert.equal(finalReply.ok, true);
    assert.deepEqual(store.readPeerFlow().map(row => row.delivered), [
      r1.delivered, 'rejected:' + selfRes.error, 'rejected:' + loopRes.error, finalReply.delivered,
    ]);
    store.enqueue = () => { throw new Error('queue unavailable'); };
    await assert.rejects(sendPeerMessage({ config, store, fromAgent: 'chief', toAgent: 'ops' }), /queue unavailable/);
    assert.equal(store.readPeerFlow().at(-1).delivered, 'error:queue unavailable');
    const chiefFormatted = formatInboundBatch(store.drain('chief'));
    assert.match(chiefFormatted, /no_reply_needed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy gates: human allowlist, require_mention, and busy_grace listener status', () => {
  const config = {
    defaults: { peer_mesh: true, max_hops: 3 },
    agents: { a: {}, b: { allow_peer_from: ['a'] }, c: {} },
    users: {
      '100': { name: 'Owner', role: 'owner', allowed_agents: ['*'] },
      '200': { name: 'Guest', role: 'guest', allowed_agents: ['a'] },
    },
  };
  assert.equal(authorizeHumanSender(config, '100', 'b').ok, true);
  assert.equal(authorizeHumanSender(config, '200', 'a').ok, true);
  assert.equal(authorizeHumanSender(config, '200', 'b').ok, false);
  assert.equal(authorizeHumanSender(config, '999', 'a').ok, false);

  assert.equal(authorizePeerSend(config, { fromAgent: 'a', toAgent: 'b', kind: 'request', hop: 0 }).ok, true);
  assert.equal(authorizePeerSend(config, { fromAgent: 'c', toAgent: 'b', kind: 'request', hop: 0 }).ok, false);

  assert.equal(shouldAcceptChannelMessage({ mentions: [] }, { require_mention: false }, 'bot1'), true);
  assert.equal(shouldAcceptChannelMessage({ mentions: [] }, { require_mention: true }, 'bot1'), false);
  assert.equal(shouldAcceptChannelMessage({ mentions: [{ id: 'bot1' }] }, { require_mention: true }, 'bot1'), true);
  assert.equal(
    shouldAcceptChannelMessage({ mentions: [], referenced_message: { author: { id: 'bot1' } } }, { require_mention: true }, 'bot1'),
    true
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-state-'));
  try {
    const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
    store.writeListenerState('a', { pid: 0, busy_until: Date.now() + 60_000 });
    const st = store.getListenerStatus('a');
    assert.equal(st.alive, true);
    assert.equal(st.mode, 'busy_grace');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchdog alerts once after offline_grace_ms and resets on recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wd-'));
  try {
    const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
    const config = {
      agents: { a: { name: 'A' }, b: { name: 'B' } },
      watchdog: { enabled: true, offline_grace_ms: 120_000 },
    };
    const alerts = [];
    const wd = new ListenerDropWatchdog({
      config,
      store,
      onAlert: async (ids) => alerts.push(ids),
    });

    // Mark 'a' online (current process pid), leave 'b' never-armed
    store.writeListenerState('a', { pid: process.pid, armed_at: 1000, busy_until: 0 });
    await wd.tick(1000);
    assert.equal(alerts.length, 0);

    // 'a' goes offline at t=10_000
    store.writeListenerState('a', { pid: 0, busy_until: 0 });
    await wd.tick(10_000);
    assert.equal(alerts.length, 0);

    // Still under 120s grace at t=100_000
    await wd.tick(100_000);
    assert.equal(alerts.length, 0);

    // Past 120s grace at t=135_000 -> fires ONCE for 'a' (NOT 'b' which was never armed)
    await wd.tick(135_000);
    assert.deepEqual(alerts, [['a']]);

    // No duplicate alert on subsequent ticks
    await wd.tick(200_000);
    assert.equal(alerts.length, 1);

    // Recovery resets alert state cleanly
    store.writeListenerState('a', { pid: process.pid, armed_at: 210_000, busy_until: 0 });
    await wd.tick(210_000);
    store.writeListenerState('a', { pid: 0, busy_until: 0 });
    await wd.tick(220_000);
    await wd.tick(350_000);
    assert.equal(alerts.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchdog hot-reloads newly registered agents from config.json without daemon restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wd-hot-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      agents: { a: { name: 'A' } },
      watchdog: { enabled: true, offline_grace_ms: 60_000 },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const alerts = [];
    const wd = new ListenerDropWatchdog({
      config: { configPath: cfgPath, agents: { a: { name: 'A' } }, watchdog: { enabled: true, offline_grace_ms: 60_000 } },
      store,
      onAlert: async (ids) => alerts.push(ids),
    });

    // Dynamically add agent 'dynamic-lead' to config.json after watchdog startup
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      agents: { a: { name: 'A' }, 'dynamic-lead': { name: 'Dynamic Lead' } },
      watchdog: { enabled: true, offline_grace_ms: 60_000 },
    }));
    store.writeListenerState('dynamic-lead', { pid: process.pid, armed_at: 1000, busy_until: 0 });
    await wd.tick(1000);

    // Dynamic lead drops offline and exceeds grace
    store.writeListenerState('dynamic-lead', { pid: 0, busy_until: 0 });
    await wd.tick(2000);
    await wd.tick(65_000);
    assert.deepEqual(alerts, [['dynamic-lead']]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RelayStateStore daemon outbox enqueues and atomically claims jobs once', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-outbox-'));
  try {
    const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
    assert.equal(store.getDaemonStatus().alive, false);
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
    assert.equal(store.getDaemonStatus().alive, true);

    const id = store.enqueueOutbox({ channel: 'discord', agent: 'chief', body: 'hi', voice: true });
    assert.match(id, /^out_/);
    const firstClaim = store.claimOutboxJobs();
    assert.equal(firstClaim.length, 1);
    assert.equal(firstClaim[0].job.id, id);
    // Second claim must see 0 jobs (atomic rename prevented duplicate delivery)
    assert.equal(store.claimOutboxJobs().length, 0);
    fs.unlinkSync(firstClaim[0].file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RelayStateStore.drain() atomically drains queue without losing subsequent enqueues or leaving temp files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-drain-'));
  try {
    const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
    store.enqueue('chief', createEnvelope({ channel: 'peer:a->chief', sender: { id: 'a', name: 'A' }, target: 'chief', content: 'msg1' }));
    store.enqueue('chief', createEnvelope({ channel: 'peer:a->chief', sender: { id: 'a', name: 'A' }, target: 'chief', content: 'msg2' }));

    const drained = store.drain('chief');
    assert.equal(drained.length, 2);
    assert.equal(drained[0].content, 'msg1');
    assert.equal(drained[1].content, 'msg2');

    // Enqueue immediately after drain and ensure no temp .draining files remain
    store.enqueue('chief', createEnvelope({ channel: 'peer:a->chief', sender: { id: 'a', name: 'A' }, target: 'chief', content: 'msg3' }));
    assert.equal(store.peekCount('chief'), 1);
    const leftovers = fs.readdirSync(store.queueDir).filter((f) => f.includes('.draining.'));
    assert.equal(leftovers.length, 0);
    assert.equal(store.drain('chief')[0].content, 'msg3');
    assert.equal(store.drain('chief').length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatInboundBatch keeps separate peer threads from the same agent independent', () => {
  const e1a = createEnvelope({
    channel: 'peer:chief->ops',
    source_type: 'agent',
    sender: { id: 'chief', name: 'Chief', role: 'agent' },
    target: 'ops',
    kind: 'request',
    thread_id: 't1',
    hop: 0,
    content: 'Check DB',
  });
  const e2 = createEnvelope({
    channel: 'peer:chief->ops',
    source_type: 'agent',
    sender: { id: 'chief', name: 'Chief', role: 'agent' },
    target: 'ops',
    kind: 'request',
    thread_id: 't2',
    hop: 1,
    content: 'Check Redis',
  });
  const e1b = createEnvelope({
    channel: 'peer:chief->ops',
    source_type: 'agent',
    sender: { id: 'chief', name: 'Chief', role: 'agent' },
    target: 'ops',
    kind: 'request',
    thread_id: 't1',
    hop: 0,
    content: 'Also check slow queries',
  });

  const formatted = formatInboundBatch([e1a, e2, e1b]);
  assert.match(formatted, /MULTI_SENDER_BATCH \| count=2/);
  const blocks = formatted.split('\n---\n');
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], new RegExp(`thread=t1 \\| req_id=${e1b.id} \\| .*merged=2.*--thread t1 --reply-to ${e1b.id} --hop 1`));
  assert.match(blocks[0], /Check DB\nAlso check slow queries/);
  assert.match(blocks[1], new RegExp(`thread=t2 \\| req_id=${e2.id} \\| .*--thread t2 --reply-to ${e2.id} --hop 2`));
  assert.match(blocks[1], /Check Redis/);
});

test('watchdog runNotifyCommand dispatches dropped-agent JSON via stdin and env vars without Discord', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wd-cmd-'));
  const outFile = path.join(tmp, 'captured.json');
  try {
    const script = [
      'const fs = require("fs");',
      'const stdin = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(process.argv[1], JSON.stringify({ stdin: JSON.parse(stdin), env_agents: process.env.AGENT_RELAY_DROPPED_AGENTS, env_event: process.env.AGENT_RELAY_EVENT }));',
    ].join(' ');
    const payload = {
      event: 'listener_drop',
      ts: '2026-12-13T00:00:00.000Z',
      dropped_agents: ['a', 'b'],
      body: 'alert body',
    };
    await runNotifyCommand([process.execPath, '-e', script, outFile], payload, { timeoutMs: 5000 });
    const captured = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.deepEqual(captured.stdin.dropped_agents, ['a', 'b']);
    assert.equal(captured.env_agents, 'a,b');
    assert.equal(captured.env_event, 'listener_drop');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy and CLI send reject NaN and negative hop values (no max_hops bypass)', () => {
  const config = {
    defaults: { peer_mesh: true, max_hops: 3 },
    agents: { a: { name: 'A' }, b: { name: 'B' } },
  };
  assert.equal(authorizePeerSend(config, { fromAgent: 'a', toAgent: 'b', kind: 'request', hop: Number.NaN }).ok, false);
  assert.equal(authorizePeerSend(config, { fromAgent: 'a', toAgent: 'b', kind: 'request', hop: -1 }).ok, false);
  assert.equal(authorizePeerSend(config, { fromAgent: 'a', toAgent: 'b', kind: 'request', hop: 1.5 }).ok, false);
  assert.equal(authorizePeerSend(config, { fromAgent: 'a', toAgent: 'b', kind: 'request', hop: 0, maxHops: -2 }).ok, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-hop-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: path.join(tmp, 'state'),
      agents: { a: { name: 'A' }, b: { name: 'B' } },
    }));
    const badHop = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'a', '--to', 'b', '--hop', 'abc', '--body', 'hi'],
      { encoding: 'utf8' }
    );
    assert.equal(badHop.status, 2);
    assert.match(badHop.stderr, /--hop must be a non-negative integer/);

    const badMax = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'a', '--to', 'b', '--max-hops', '0', '--body', 'hi'],
      { encoding: 'utf8' }
    );
    assert.equal(badMax.status, 2);
    assert.match(badMax.stderr, /--max-hops must be a positive integer/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RelayStateStore rejects path-traversal agentId, recovers stale dead-PID outbox jobs, and truncates logs cleanly on newline boundaries', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-store-hard-'));
  try {
    const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });

    assert.throws(() => store.queuePath('../evil'), /unsafe agent_id/);
    assert.throws(() => store.listenerPath('a/b'), /unsafe agent_id/);
    assert.throws(() => store.queuePath('..'), /unsafe agent_id/);

    // Simulate dead-PID stuck .processing.<pid> job (both recoverable and expired)
    const deadPid = 99999999;
    const freshFile = path.join(store.outboxDir, `out_fresh.json.processing.${deadPid}`);
    fs.writeFileSync(freshFile, JSON.stringify({ id: 'out_fresh', created_at: Date.now() - 1000, channel: 'discord', agent: 'a', body: 'ok' }) + '\n');
    const expiredFile = path.join(store.outboxDir, `out_expired.json.processing.${deadPid}`);
    fs.writeFileSync(expiredFile, JSON.stringify({ id: 'out_expired', created_at: Date.now() - 3600_000, channel: 'discord', agent: 'a', body: 'old' }) + '\n');

    const claimed = store.claimOutboxJobs();
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].job.id, 'out_fresh');
    assert.equal(fs.existsSync(expiredFile), false);
    fs.unlinkSync(claimed[0].file);

    // Log rotation cuts cleanly on newline boundary
    const bigLine = 'X'.repeat(1024);
    fs.writeFileSync(store.logFile, Array.from({ length: 220 }, (_, i) => `[line-${i}] ${bigLine}`).join('\n') + '\n');
    store.log('FINAL_ENTRY');
    const rotated = fs.readFileSync(store.logFile, 'utf8');
    assert.ok(rotated.startsWith('[line-'), `expected newline-aligned rotation, got prefix: ${rotated.slice(0, 30)}`);
    assert.match(rotated, /FINAL_ENTRY\n$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ListenerDropWatchdog prunes unregistered agents from persisted state', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wd-prune-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      agents: { a: { name: 'A' }, ghost: { name: 'Ghost' } },
      watchdog: { enabled: true, offline_grace_ms: 1000 },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const alerts = [];
    const wd = new ListenerDropWatchdog({
      config: { configPath: cfgPath, agents: { a: { name: 'A' }, ghost: { name: 'Ghost' } }, watchdog: { enabled: true, offline_grace_ms: 1000 } },
      store,
      onAlert: async (ids) => alerts.push(ids),
    });

    store.writeListenerState('ghost', { pid: process.pid, armed_at: 1000, busy_until: 0 });
    await wd.tick(1000);
    assert.ok(wd.state.ever_online.ghost);

    // Unregister 'ghost' and mark offline -> should be pruned cleanly with zero alert
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      agents: { a: { name: 'A' } },
      watchdog: { enabled: true, offline_grace_ms: 1000 },
    }));
    store.writeListenerState('ghost', { pid: 0, busy_until: 0 });
    await wd.tick(5000);
    assert.equal(alerts.length, 0);
    assert.equal(wd.state.ever_online.ghost, undefined);
    assert.equal(wd.state.dropped_since.ghost, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('config loader sanitizes non-finite numeric defaults', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-cfg-nan-'));
  const cfgPath = path.join(tmp, 'config.json');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      defaults: {
        debounce_ms: 'not-a-number',
        max_debounce_ms: -5,
        busy_grace_ms: null,
        max_hops: 0,
        attachment_retention_days: 'abc',
      },
      agents: {},
    }));
    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.defaults.debounce_ms, 1500);
    assert.equal(cfg.defaults.max_debounce_ms, 4500);
    assert.equal(cfg.defaults.busy_grace_ms, 300_000);
    assert.equal(cfg.defaults.max_hops, 3);
    assert.equal(cfg.defaults.attachment_retention_days, 7);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy supports binding-level allowed_roles and per-role/per-user mention bypass', () => {
  const config = {
    users: {
      '100': { name: 'Owner', role: 'owner', allowed_agents: ['*'] },
      '200': { name: 'Partner', role: 'partner', allowed_agents: ['finance'] },
      '300': { name: 'Junior', role: 'junior', allowed_agents: ['*'] },
    },
  };

  // Binding-level allowed_roles blocks unauthorized roles even if user.allowed_agents has '*'
  const privateBinding = { agent: 'ops', allowed_roles: ['owner'] };
  assert.equal(authorizeHumanSender(config, '100', 'ops', privateBinding).ok, true);
  const blocked = authorizeHumanSender(config, '300', 'ops', privateBinding);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'role_not_allowed_in_channel');

  // Shared channel: require_mention=true, bypass for partner role and specific user '300'
  const sharedBinding = {
    agent: 'finance',
    require_mention: true,
    bypass_mention_for_roles: ['partner'],
    bypass_mention_for_users: ['300'],
  };
  assert.equal(
    shouldAcceptChannelMessage({ author: { id: '200' }, mentions: [] }, sharedBinding, 'bot1', config.users['200']),
    true
  );
  assert.equal(
    shouldAcceptChannelMessage({ author: { id: '300' }, mentions: [] }, sharedBinding, 'bot1', { role: 'guest' }),
    true
  );
  // Owner not in bypass list must @mention
  assert.equal(
    shouldAcceptChannelMessage({ author: { id: '100' }, mentions: [] }, sharedBinding, 'bot1', config.users['100']),
    false
  );
  assert.equal(
    shouldAcceptChannelMessage({ author: { id: '100' }, mentions: [{ id: 'bot1' }] }, sharedBinding, 'bot1', config.users['100']),
    true
  );
});

test('channel adapter registry lists and instantiates built-in channels', () => {
  assert.equal(hasChannelAdapter('discord'), true);
  assert.equal(hasChannelAdapter('nonexistent'), false);
  assert.ok(listChannelAdapters().includes('discord'));
  const adapter = createChannelAdapter('discord');
  assert.equal(adapter.name, 'discord');
  assert.equal(typeof adapter.stop, 'function');
  assert.throws(() => createChannelAdapter('unknown-im'), /unsupported channel adapter/);
});

test('ListenerDropWatchdog alerts once on push consecutive failures and resets after recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-wd-push-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const cfg = {
      agents: {
        clone: { name: 'Clone Worker', runtime: 'agy-cli' },
      },
      watchdog: { enabled: true, offline_grace_ms: 10, push_failure_threshold: 1 },
    };

    store.writeListenerState('clone', {
      mode: 'push',
      runtime: 'agy-cli',
      running_pid: 0,
      runs_total: 1,
      consecutive_failures: 1,
      last_error: 'mock crash',
    });

    const pushAlerts = [];
    const wd = new ListenerDropWatchdog({
      config: cfg,
      store,
      onAlert: async () => {
        throw new Error('offline alert should not fire for push agent');
      },
      onPushFailure: async (failed) => {
        pushAlerts.push(failed);
      },
    });

    await wd.tick(Date.now());
    await wd.tick(Date.now() + 1000);
    assert.equal(pushAlerts.length, 1);
    assert.equal(pushAlerts[0][0].id, 'clone');
    assert.equal(pushAlerts[0][0].consecutive_failures, 1);
    assert.equal(pushAlerts[0][0].last_error, 'mock crash');

    // Recover -> reset alert latch -> fail again -> second alert fires cleanly
    store.writeListenerState('clone', {
      mode: 'push',
      runtime: 'agy-cli',
      running_pid: 0,
      runs_total: 2,
      consecutive_failures: 0,
      last_error: '',
    });
    await wd.tick(Date.now() + 2000);

    store.writeListenerState('clone', {
      mode: 'push',
      runtime: 'agy-cli',
      running_pid: 0,
      runs_total: 3,
      consecutive_failures: 1,
      last_error: 'second crash',
    });
    await wd.tick(Date.now() + 3000);
    assert.equal(pushAlerts.length, 2);
    assert.equal(pushAlerts[1][0].last_error, 'second crash');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pruneOldAttachments deletes expired files and removes empty channel subdirectories without removing root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-att-prune-'));
  const stateDir = path.join(tmp, 'state');
  const attDir = path.join(tmp, 'att');
  const chEmpty = path.join(attDir, 'ch_expired');
  const chKeep = path.join(attDir, 'ch_active');
  fs.mkdirSync(chEmpty, { recursive: true });
  fs.mkdirSync(chKeep, { recursive: true });

  const oldFile = path.join(chEmpty, 'old.ogg');
  const freshFile = path.join(chKeep, 'fresh.ogg');
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(freshFile, 'fresh');

  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo);

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: attDir, attachmentRetentionDays: 7, quietStdout: true });
    const deleted = store.pruneOldAttachments();
    assert.equal(deleted, 1);
    assert.equal(fs.existsSync(attDir), true);
    assert.equal(fs.existsSync(chEmpty), false);
    assert.equal(fs.existsSync(freshFile), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('summarizeProcessError extracts root error line instead of trailing clap help hints', async () => {
  const { summarizeProcessError } = await import('../src/adapters/runtime/push-runner.mjs');
  const clapStderr = [
    "error: the argument '--single [<PROMPT>]' cannot be used with '--prompt-file <PATH>'",
    '',
    'Usage: grok [OPTIONS] [PROMPT]... [COMMAND]',
    '',
    "For more information, try '--help'.",
  ].join('\n');
  assert.equal(
    summarizeProcessError(clapStderr, '', 2),
    "error: the argument '--single [<PROMPT>]' cannot be used with '--prompt-file <PATH>'"
  );

  const errorWithCause = 'warning line\nerror: authentication failed\ncheck your token\nFor more information, try \'--help\'.';
  assert.equal(summarizeProcessError(errorWithCause, '', 1), 'error: authentication failed | check your token');

  const plainMulti = 'line one detail\nline two detail\nline three detail';
  assert.equal(summarizeProcessError(plainMulti, '', 1), 'line one detail | line two detail');
  assert.equal(summarizeProcessError('', '', 7), 'exit_code=7');
});

test('recordDailyMetric accumulates 30-day rolling metrics, prunes expired days, and reports hygiene via agent-relay stats', async () => {
  const { collectStatsReport, readDailyMetrics, recordDailyMetric } = await import('../src/core/metrics.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-stats-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const cli = path.resolve('bin/agent-relay.mjs');
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const now = new Date('2026-12-17T10:00:00+08:00');
    const ancient = new Date('2026-10-01T10:00:00+08:00');
    const twoDaysAgo = new Date('2026-12-15T10:00:00+08:00');

    // Old entry should be pruned once a newer write within 30-day window runs
    recordDailyMetric(stateDir, 'peer_sent', 4, { agent: 'chief', now: ancient });
    recordDailyMetric(stateDir, 'peer_sent', 3, { agent: 'chief', now: twoDaysAgo });
    recordDailyMetric(stateDir, 'push_ok', 2, { agent: 'worker', now });
    recordDailyMetric(stateDir, 'push_err', 1, { agent: 'worker', now });
    recordDailyMetric(stateDir, 'push_timeout', 1, { agent: 'worker', now });
    recordDailyMetric(stateDir, 'voice_free', 1, { agent: 'worker', now });
    recordDailyMetric(stateDir, 'voice_fallback', 1, { agent: 'worker', now });

    const rawDoc = readDailyMetrics(stateDir);
    assert.equal(rawDoc.days['2026-10-01'], undefined);
    assert.equal(rawDoc.days['2026-12-15'].totals.peer_sent, 3);

    // Create stale listener, stale queue, and stale dynamic thread entries
    store.writeListenerState('ghost-agent', { mode: 'push', last_run_at: Date.now() - 1000 });
    store.enqueue('orphan-agent', createEnvelope({ channel: 'peer:a->orphan', sender: { id: 'a', name: 'A' }, target: 'orphan-agent', content: 'hi' }));
    await store.upsertDynamicBinding({
      channel_id: '7701',
      parent_channel_id: '1001',
      agent: 'expired-sub',
      bot_token_ref: 'env:MOCK',
      created_at: Date.now() - 10 * 86_400_000,
    });

    const config = {
      configPath: cfgPath,
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      defaults: { max_hops: 3 },
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        worker: { name: 'Worker', runtime: 'codex-exec', runtime_options: { command: 'codex', cwd: tmp } },
      },
      channels: { discord: { enabled: false, bindings: [] } },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));

    const report = collectStatsReport({ config, store, days: 7, now });
    assert.equal(report.totals.peer_sent, 3);
    assert.equal(report.totals.push_ok, 2);
    assert.equal(report.totals.push_err, 1);
    assert.equal(report.totals.push_timeout, 1);
    assert.equal(report.rates.push_success_rate, 66.7);
    assert.equal(report.rates.voice_fallback_rate, 100);
    assert.equal(report.hygiene.stale_listeners.length, 1);
    assert.equal(report.hygiene.stale_listeners[0].agent, 'ghost-agent');
    assert.equal(report.hygiene.stale_queues.length, 1);
    assert.equal(report.hygiene.stale_queues[0].agent, 'orphan-agent');
    assert.equal(report.hygiene.stale_queues[0].pending, 1);
    assert.equal(report.hygiene.stale_dynamic_threads.length, 1);

    // Live CLI stats --json validation + invalid flag rejection
    store.recordMetric('slash_ok', 2);
    const cliReport = JSON.parse(
      execFileSync(process.execPath, [cli, 'stats', '--days', '7', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(cliReport.totals.slash_ok, 2);
    assert.equal(cliReport.hygiene.stale_listeners.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SLA resolves on reply and atomically alerts only pull queues once', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sla-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = { agents: { caller: {}, slow: {}, worker: { runtime: 'codex-exec' } },
    watchdog: { notify_channel: 'log' }, defaults: { max_hops: 5 } };
  const send = (fromAgent, toAgent, kind, threadId) => sendPeerMessage({
    config, store, fromAgent, toAgent, kind, threadId, slaSec: 1, queuePush: true, body: 'test',
  });
  await send('caller', 'slow', 'request', 'first');
  assert.equal(store.readSlaRequests().length, 1);
  await send('slow', 'caller', 'reply', 'first');
  assert.deepEqual(store.readSlaRequests(), []);
  await send('caller', 'slow', 'request', 'second');
  await send('caller', 'worker', 'request', 'third');
  for (const id of Object.keys(config.agents)) store.drain(id);
  store.writeListenerState('worker', { running_pid: process.pid });
  const now = Date.now() + 2000;
  const watchdog = new ListenerDropWatchdog({ config, store });
  await Promise.all([watchdog.tick(now), watchdog.tick(now + 1)]);
  const alerts = store.drain('caller');
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].content, /SLA_ALERT.*offline/);
  assert.match(alerts[1].content, /SLA_ALERT.*push_running/);
  assert.equal(store.peekCount('worker'), 0);
  const nudges = store.drain('slow');
  assert.equal(nudges.length, 1);
  assert.match(nudges[0].content, /SLA_NUDGE/);
  for (const e of alerts.concat(nudges)) {
    assert.deepEqual([e.kind, e.source_type, e.hop, e.max_hops], ['notify', 'system', 5, 5]);
  }
  const metrics = JSON.parse(fs.readFileSync(path.join(stateDir, 'metrics-daily.json')));
  assert.equal(Object.values(metrics.days)[0].totals.sla_alert, 2);
});

test('peer flow skips corrupt lines and rotates only after 300 valid entries', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-flow-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir });
  const file = path.join(stateDir, 'peer-flow.jsonl');
  assert.deepEqual(store.readPeerFlow(), []);
  fs.writeFileSync(file, '\n{bad\nnull\n{}\n');
  const record = summary => store.recordPeerFlow({ from: 'alpha', to: 'beta', kind: 'notify', delivered: 'awake', summary });
  record('  a\n\t b ' + 'x'.repeat(120));
  assert.equal(store.readPeerFlow()[0].summary, 'a b ' + 'x'.repeat(115) + '…');
  for (let i = 2; i <= 300; i++) record(String(i));
  assert.equal(store.readPeerFlow().length, 15);
  assert.equal(store.readPeerFlow({ limit: 100 }).length, 25);
  const all = store.readPeerFlow({ agent: 'LPH', limit: 1, all: true });
  assert.equal(all.length, 300);
  assert.equal(all[1].summary, '2');
  assert.equal(all.at(-1).summary, '300');
  const before = fs.statSync(file);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 305);
  record('301');
  assert.notEqual(fs.statSync(file).ino, before.ino);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.summary), Array.from({ length: 200 }, (_, i) => String(i + 102)));
  assert.equal(store.readPeerFlow({ limit: 0 })[0].summary, '301');
});

async function cloneSlaFixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-clone-sla-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = {
    agents: { chief: { name: '协调员' }, worker: { name: '执行器' } },
    watchdog: { notify_channel: 'discord' },
  };
  const clone = await store.upsertClone({
    owner: 'chief', slug: 'review', name: '审阅分身', agent: 'worker', channel_id: '123',
  });
  const alerts = [];
  const watchdog = new ListenerDropWatchdog({ config, store, onSla: alert => alerts.push(alert) });
  const send = (fromAgent, toAgent, kind, slaSec) => sendPeerMessage({
    config, store, fromAgent, toAgent, kind, slaSec, body: 'test',
  });
  return { store, clone, alerts, watchdog, send };
}

test('reverse reply to a Discord clone stops alerts while unlinked notify/request stay pending unless --reply-to matches', async t => {
  const { store, clone, alerts, watchdog, send } = await cloneSlaFixture(t);
  const original = await send(clone.clone_id, 'chief', 'request', 1);
  assert.match(original.thread_id, /^rel_/);
  assert.deepEqual(store.readSlaRequests().map(e => e.id), [original.id]);

  // Unlinked notify and reverse request on Discord thread must NOT resolve or claim original.
  await send('chief', clone.clone_id, 'notify', 60);
  const reverseReq = await send('chief', clone.clone_id, 'request', 60);
  assert.equal(reverseReq.thread_id, 'discord:thread:123');
  const afterUnlinked = store.readSlaRequests();
  assert.ok(!afterUnlinked.find(e => e.id === original.id).resolved_at);
  assert.ok(!afterUnlinked.find(e => e.id === reverseReq.id).resolved_at);
  assert.deepEqual(store.drain('worker').map(item => item.meta?.surface_discord), [undefined, undefined]);

  // Matching reply stops alerts and claims surface_discord once.
  const response = await send('chief', clone.clone_id, 'reply', 60);
  assert.equal(response.thread_id, 'discord:thread:123');
  const rowsAfterReply = store.readSlaRequests();
  const pending = rowsAfterReply.find(e => e.id === original.id);
  assert.ok(pending.resolved_at && pending.unreported);
  assert.deepEqual(rowsAfterReply.filter(e => !e.resolved_at).map(e => e.id), [reverseReq.id]);
  const [incoming] = store.drain('worker');
  assert.deepEqual(incoming.meta.surface_discord, {
    channel_id: '123', bot_agent: 'chief', req_id: original.id,
  });

  // Explicit replyTo on request also resolves & claims exact target without leaving original open.
  const { store: store2, clone: clone2, alerts: alerts2, watchdog: watchdog2 } = await cloneSlaFixture(t);
  const orig2 = await sendPeerMessage({ config: { agents: { chief: { name: '协调员' }, worker: { name: '执行者' } }, watchdog: { notify_channel: 'discord', default_request_sla_sec: 5 }, defaults: { max_hops: 3 } }, store: store2, fromAgent: clone2.clone_id, toAgent: 'chief', kind: 'request', slaSec: 1, body: 'test' });
  const linkedReq = await sendPeerMessage({ config: { agents: { chief: { name: '协调员' }, worker: { name: '执行者' } }, watchdog: { notify_channel: 'discord', default_request_sla_sec: 5 }, defaults: { max_hops: 3 } }, store: store2, fromAgent: 'chief', toAgent: clone2.clone_id, kind: 'request', slaSec: 60, replyTo: orig2.id, body: 'follow-up' });
  const orig2Row = store2.readSlaRequests().find(e => e.id === orig2.id);
  assert.ok(orig2Row.resolved_at && orig2Row.unreported);
  assert.equal(store2.drain('worker')[0].meta.surface_discord.req_id, orig2.id);
  assert.equal(store2.readSlaRequests().some(e => e.id === linkedReq.id && !e.resolved_at), true);
  await watchdog2.tick(orig2Row.created_at + 2000);
  assert.deepEqual(alerts2, []);
  await watchdog.tick(Date.now() + 2000);
  assert.deepEqual(alerts, []);
  assert.equal(store.drain('chief').concat(store.drain('worker')).some(e => e.channel === 'system:sla-watchdog'), false);
  await watchdog.tick(Date.now() + 62000);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /<#123>/);
});

test('Discord SLA alerts use Chinese names and durations and link only Discord threads', async t => {
  const { store, clone, alerts, watchdog, send } = await cloneSlaFixture(t);
  await send(clone.clone_id, 'chief', 'request', 5);
  const [first] = store.readSlaRequests();
  await watchdog.tick(first.created_at + 90000);
  const secondReq = await send('chief', clone.clone_id, 'request', 60);
  const second = store.readSlaRequests().find(e => e.id === secondReq.id);
  await watchdog.tick(second.created_at + 60000);
  assert.equal(alerts.length, 2);
  for (const alert of alerts) assert.equal(alert.title, '⏰ 协作响应超时提醒');
  assert.equal(alerts[0].body, '审阅分身 → 协调员 已等待 2 分钟（超时阈值 5 秒），当前接收方状态：离线未监听。');
  assert.equal(alerts[1].body, '协调员 → 审阅分身 已等待 1 分钟（超时阈值 1 分钟），当前接收方状态：离线未监听。 <#123>');
});

test('ordinary owner requests cannot surface, thread resolution preserves the callback', async t => {
  const { store, clone, send } = await cloneSlaFixture(t);
  await send('chief', clone.clone_id, 'request', 60);
  assert.equal(store.drain('worker')[0].meta.surface_discord, undefined);
  const original = await send(clone.clone_id, 'chief', 'request', 60);
  const row = store.resolveSlaByThread(original.thread_id).find(e => e.id === original.id);
  assert.ok(row.resolved_at && row.unreported);
  await send('chief', clone.clone_id, 'reply', 0);
  assert.equal(store.drain('worker')[0].meta.surface_discord.req_id, original.id);
  store.clearSlaUnreported(original.id);
  assert.equal(store.hasSlaUnreported(original.id), false);
});

test('SLA activity probe extends silently when online pull agent is active, and alerts on stall, offline, or hard cap', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sla-act-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const actFile = path.join(stateDir, 'transcript.jsonl');
  fs.writeFileSync(actFile, '{"step":1}\n');

  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = {
    agents: {
      caller: { name: '发起方' },
      receiver: { name: '接收方', activity_log: actFile },
    },
    watchdog: { notify_channel: 'discord', default_request_sla_sec: 10 },
    defaults: { max_hops: 3 },
  };
  const slaAlerts = [];
  const watchdog = new ListenerDropWatchdog({ config, store, onSla: a => slaAlerts.push(a) });

  // Bring receiver online with an active wait listener PID (current process)
  store.writeListenerState('receiver', { pid: process.pid, mode: 'pull', updated_at: Date.now() });

  // 1. Online + activity updated < 5m ago => extends silently without Discord/peer alert
  const req1 = await sendPeerMessage({
    config, store, fromAgent: 'caller', toAgent: 'receiver', kind: 'request', threadId: 't-active', slaSec: 10, body: 'work',
  });
  store.drain('receiver');
  const createdAt = store.readSlaRequests().find(e => e.id === req1.id).created_at;
  const freshMtimeSec = (createdAt + 20_000) / 1000;
  fs.utimesSync(actFile, freshMtimeSec, freshMtimeSec);
  await watchdog.tick(createdAt + 60_000); // idle = 40s <= 300s
  assert.equal(slaAlerts.length, 0);
  assert.equal(store.drain('receiver').length, 0);
  const extendedRow = store.readSlaRequests().find(e => e.id === req1.id);
  assert.equal(extendedRow.alerted_at, 0);
  assert.equal(extendedRow.expires_at, createdAt + 60_000 + 300_000);
  assert.match(fs.readFileSync(path.join(stateDir, 'relay.log'), 'utf8'), /SLA_ACTIVE_EXTEND/);

  // 2. Stale activity >= 10m without writes => alerts with 最近活跃时长
  const staleAt = extendedRow.expires_at + 1000;
  const staleMtimeSec = (staleAt - 720_000) / 1000; // idle = 12 min
  fs.utimesSync(actFile, staleMtimeSec, staleMtimeSec);
  await watchdog.tick(staleAt);
  assert.equal(slaAlerts.length, 1);
  assert.match(slaAlerts[0].body, /最近活跃：12 分钟前/);
  assert.doesNotMatch(slaAlerts[0].body, /已达最长追踪上限/);
  assert.equal(store.drain('receiver').filter(e => e.channel === 'system:sla-watchdog').length, 1);

  // 3. Offline receiver => even if file was just updated 1s ago, alerts normally
  const req2 = await sendPeerMessage({
    config, store, fromAgent: 'caller', toAgent: 'receiver', kind: 'request', threadId: 't-offline', slaSec: 10, body: 'work2',
  });
  store.drain('receiver');
  store.writeListenerState('receiver', { pid: 9999999, mode: 'pull', updated_at: Date.now() });
  const offRow = store.readSlaRequests().find(e => e.id === req2.id);
  const justNowSec = (offRow.expires_at + 500) / 1000;
  fs.utimesSync(actFile, justNowSec, justNowSec);
  await watchdog.tick(offRow.expires_at + 1000);
  assert.equal(slaAlerts.length, 2);
  assert.match(slaAlerts[1].body, /离线未监听/);

  // 4. Online + fresh activity + exceeds 90m hard cap => alerts with cap indicator
  store.writeListenerState('receiver', { pid: process.pid, mode: 'pull', updated_at: Date.now() });
  const req3 = await sendPeerMessage({
    config, store, fromAgent: 'caller', toAgent: 'receiver', kind: 'request', threadId: 't-cap', slaSec: 10, body: 'work3',
  });
  store.drain('receiver');
  const capRow = store.readSlaRequests().find(e => e.id === req3.id);
  const capNow = capRow.created_at + 5_500_000; // > 90m
  const activeSec = (capNow - 5_000) / 1000;
  fs.utimesSync(actFile, activeSec, activeSec);
  await watchdog.tick(capNow);
  assert.equal(slaAlerts.length, 3);
  assert.match(slaAlerts[2].body, /已达最长追踪上限/);
});

test('same-thread multi-request SLA correlates by exact req_id, rejects wrong-thread req_id, ignores ambiguous/notify/request, and never double-clears', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sla-multi-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = {
    agents: { parent: { name: '协调员' }, child: { name: '执行者' } },
    watchdog: { notify_channel: 'discord', default_request_sla_sec: 30 },
    defaults: { max_hops: 3 },
  };
  const clone1 = await store.upsertClone({ owner: 'parent', slug: 'task-1', agent: 'child', channel_id: '1' });
  const clone2 = await store.upsertClone({ owner: 'parent', slug: 'task-2', agent: 'child', channel_id: '2' });

  const reqA = await sendPeerMessage({ config, store, fromAgent: clone1.clone_id, toAgent: 'parent', kind: 'request', threadId: 'discord:thread:1', body: 'A' });
  const reqB = await sendPeerMessage({ config, store, fromAgent: clone1.clone_id, toAgent: 'parent', kind: 'request', threadId: 'discord:thread:1', body: 'B' });
  const reqC = await sendPeerMessage({ config, store, fromAgent: clone2.clone_id, toAgent: 'parent', kind: 'request', threadId: 'discord:thread:2', body: 'C' });
  store.drain('parent');

  // Unlinked notify, reverse request, ambiguous reply, and wrong-thread replyTo must all fail safely.
  const sentAttempts = [];
  for (const attempt of [
    { kind: 'notify' },
    { kind: 'request' },
    { kind: 'reply' },
    { kind: 'reply', replyTo: reqC.id },
  ]) {
    sentAttempts.push(await sendPeerMessage({ config, store, fromAgent: 'parent', toAgent: clone1.clone_id, ...attempt, body: 'noop' }));
  }
  const reverseReqId = sentAttempts[1].id;
  const drainedNoops = store.drain('child');
  assert.deepEqual(drainedNoops.map(i => i.meta?.surface_discord), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(store.readSlaRequests().filter(e => !e.resolved_at).map(e => e.id), [reqA.id, reqB.id, reqC.id, reverseReqId]);

  // Exact out-of-order reply B surfaces B only once, keeping A, C, and reverseReqId pending.
  await sendPeerMessage({ config, store, fromAgent: 'parent', toAgent: clone1.clone_id, kind: 'reply', replyTo: reqB.id, body: 'reply B' });
  const [itemB] = store.drain('child');
  assert.deepEqual(itemB.meta.surface_discord, { channel_id: '1', bot_agent: 'parent', req_id: reqB.id });
  assert.deepEqual(store.readSlaRequests().filter(e => !e.resolved_at).map(e => e.id), [reqA.id, reqC.id, reverseReqId]);

  // Duplicate reply B must NOT re-claim surface_discord.
  await sendPeerMessage({ config, store, fromAgent: 'parent', toAgent: clone1.clone_id, kind: 'reply', replyTo: reqB.id, body: 'dup B' });
  assert.equal(store.drain('child')[0].meta.surface_discord, undefined);

  // Exact reply A (and origin-rewrite test with rel_* -> discord:thread:1) both work cleanly.
  await sendPeerMessage({ config, store, fromAgent: 'parent', toAgent: clone1.clone_id, kind: 'reply', replyTo: reqA.id, body: 'reply A' });
  assert.deepEqual(store.drain('child')[0].meta.surface_discord, { channel_id: '1', bot_agent: 'parent', req_id: reqA.id });
  assert.deepEqual(store.readSlaRequests().filter(e => !e.resolved_at).map(e => e.id), [reqC.id, reverseReqId]);

  const relOrigin = await sendPeerMessage({ config, store, fromAgent: clone1.clone_id, toAgent: 'parent', kind: 'request', body: 'rel origin' });
  assert.match(relOrigin.thread_id, /^rel_/);
  await sendPeerMessage({ config, store, fromAgent: 'parent', toAgent: clone1.clone_id, kind: 'reply', replyTo: relOrigin.id, body: 'origin reply' });
  assert.deepEqual(store.drain('child')[0].meta.surface_discord, { channel_id: '1', bot_agent: 'parent', req_id: relOrigin.id });
});
