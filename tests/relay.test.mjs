import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { splitPlainChunks } from '../src/adapters/channel/discord.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { createEnvelope, formatInboundBatch } from '../src/core/envelope.mjs';
import { authorizeHumanSender, authorizePeerSend, shouldAcceptChannelMessage } from '../src/core/policy.mjs';
import { resolveSecret } from '../src/core/secrets.mjs';
import { RelayStateStore } from '../src/core/state.mjs';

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
