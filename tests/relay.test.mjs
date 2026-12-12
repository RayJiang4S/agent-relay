import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { splitPlainChunks } from '../src/adapters/channel/discord.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { createEnvelope, formatInboundBatch } from '../src/core/envelope.mjs';
import { authorizeHumanSender, authorizePeerSend, shouldAcceptChannelMessage } from '../src/core/policy.mjs';
import { resolveSecret } from '../src/core/secrets.mjs';
import { RelayStateStore } from '../src/core/state.mjs';
import { ListenerDropWatchdog } from '../src/core/watchdog.mjs';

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
    assert.match(formatted, /reply_cmd=agent-relay send --from ops --to chief --kind reply/);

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

test('CLI register + directory supports cross-project discovery by alias/scope', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-cli-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--config', cfgPath], { encoding: 'utf8' });
    execFileSync(
      process.execPath,
      [
        cli, 'register', '--config', cfgPath,
        '--id', 'travel',
        '--name', 'Travel Planner',
        '--project', 'personal',
        '--scope', 'Flights, visas, and trip itineraries',
        '--aliases', 'trips,flights',
      ],
      { encoding: 'utf8' }
    );
    const out = execFileSync(process.execPath, [cli, 'directory', 'visas', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(out, /travel \(Travel Planner\)/);
    assert.match(out, /aliases=\[trips, flights\]/);
    const jsonOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'directory', 'flights', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(jsonOut.agents.length, 1);
    assert.equal(jsonOut.agents[0].id, 'travel');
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
