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

test('voice inbound detection, policy gate, and compact envelope formatting', () => {
  const voiceMsg = {
    flags: 1 << 13,
    mentions: [],
    attachments: [{ filename: 'voice-message.ogg', content_type: 'audio/ogg', duration_secs: 6.42 }],
  };
  const textMsg = { flags: 0, mentions: [], attachments: [] };
  assert.equal(isVoiceMessage(voiceMsg), true);
  assert.equal(isVoiceMessage(textMsg), false);

  // Voice bypasses mention gate ONLY when allow_voice_without_mention is explicitly enabled
  assert.equal(shouldAcceptChannelMessage(voiceMsg, { require_mention: true }, 'bot1'), false);
  assert.equal(
    shouldAcceptChannelMessage(voiceMsg, { require_mention: true, allow_voice_without_mention: true }, 'bot1'),
    true
  );

  const env = createEnvelope({
    channel: 'discord:#family',
    source_type: 'human',
    sender: { id: 'u9', name: 'Kid', role: 'family-child' },
    target: 'chief',
    msg_id: '501',
    content: '',
    attachments: ['/tmp/501_0_voice-message.ogg'],
    meta: { discord_channel_id: '999888', input_mode: 'voice', voice_duration_secs: 6.42 },
  });
  const out = formatInboundBatch([env]);
  assert.match(out, /ch_id=999888/);
  assert.match(out, /input_mode=voice\(6\.42s\)/);
  assert.match(out, /attachments: \/tmp\/501_0_voice-message\.ogg/);
});

test('speech sanitization strips markdown/code/urls cleanly and respects maxChars', () => {
  const raw = '## 结论\n\n**今天状态不错**，看 [文档](https://example.com/a) 和 https://example.org/b 。\n```js\nconsole.log(1);\n```\n- `ok` 没问题！';
  const clean = sanitizeTextForSpeech(raw, 200);
  assert.doesNotMatch(clean, /https?:\/\//);
  assert.doesNotMatch(clean, /```|\*\*|##|`/);
  assert.match(clean, /今天状态不错/);
  assert.match(clean, /文档/);
  assert.match(clean, /ok 没问题/);

  const longText = '第一句话很完整。第二句话也很完整。' + '第三句话特别长'.repeat(20);
  const clipped = sanitizeTextForSpeech(longText, 30);
  assert.ok(clipped.length <= 32);
  assert.match(clipped, /。$/);
});

test('DualTierVoiceRouter handles auto fallback (no key, budget cap, premium error) and per-agent overrides', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-voice-test-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    let premiumCalls = 0;
    let freeCalls = 0;
    let shouldFailPremium = false;

    const fakePremium = {
      async synthesize({ voice, style, outDir, providerCfg }) {
        premiumCalls++;
        if (shouldFailPremium) throw new Error('upstream 503');
        const p = path.join(outDir, 'p.wav');
        fs.writeFileSync(p, 'fake-wav');
        return { audioPath: p, format: 'wav', provider: 'gemini-tts', tier: 'premium', voice, model: providerCfg.model || 'gemini-3.8-flash-tts', style };
      },
    };
    const fakeFree = {
      async synthesize({ voice, outDir }) {
        freeCalls++;
        const p = path.join(outDir, 'f.mp3');
        fs.writeFileSync(p, 'fake-mp3');
        return { audioPath: p, format: 'mp3', provider: 'edge-tts', tier: 'free', voice };
      },
    };

    const router = new DualTierVoiceRouter({
      premiumAdapter: fakePremium,
      freeAdapter: fakeFree,
      secretResolver: (ref) => {
        if (ref === 'env:HAS_KEY') return 'secret-key';
        throw new Error('missing');
      },
      transcodeFn: (_in, out) => {
        fs.writeFileSync(out, 'fake-ogg');
        return out;
      },
      probeDurationFn: () => 4.25,
      waveformFn: () => Buffer.alloc(256, 42).toString('base64'),
    });

    // 1. No API key in auto mode -> seamlessly uses free tier
    const cfgNoKey = {
      state_dir: stateDir,
      voice: { mode: 'auto', premium: { api_key_ref: '' }, free: { voice: 'zh-CN-XiaoxiaoNeural' } },
      agents: { chief: { name: 'Chief' } },
    };
    const r1 = await router.synthesizeForDiscord({ config: cfgNoKey, store, agent: 'chief', text: '你好世界' });
    assert.equal(r1.tier, 'free');
    assert.equal(r1.provider, 'edge-tts');
    assert.equal(r1.fallbackReason, 'no_api_key');
    assert.equal(freeCalls, 1);
    fs.rmSync(r1.workDir, { recursive: true, force: true });

    // 2. Valid key + per-agent voice override -> uses premium tier and records daily usage
    const cfgPremium = {
      state_dir: stateDir,
      voice: {
        mode: 'auto',
        premium: { api_key_ref: 'env:HAS_KEY', voice: 'Kore', daily_char_limit: 15 },
        free: { voice: 'zh-CN-XiaoxiaoNeural' },
      },
      agents: { chief: { name: 'Chief', voice: { premium: { voice: 'Aoede' } } } },
    };
    assert.equal(resolveEffectiveVoiceConfig(cfgPremium, 'chief').premium.voice, 'Aoede');
    const r2 = await router.synthesizeForDiscord({
      config: cfgPremium,
      store,
      agent: 'chief',
      text: '一二三四五六七八九十',
      modelOverride: 'gemini-3.8-flash-lite-tts',
    });
    assert.equal(r2.tier, 'premium');
    assert.equal(r2.voice, 'Aoede');
    assert.equal(r2.model, 'gemini-3.8-flash-lite-tts');
    assert.equal(r2.usage.premium_chars, 10);
    assert.equal(premiumCalls, 1);
    fs.rmSync(r2.workDir, { recursive: true, force: true });

    // 3. Exceeding daily_char_limit (10 + 10 > 15) -> auto-downgrades to free tier
    const r3 = await router.synthesizeForDiscord({ config: cfgPremium, store, agent: 'chief', text: '再说十个字看看限额降级' });
    assert.equal(r3.tier, 'free');
    assert.match(r3.fallbackReason, /^daily_limit/);
    assert.equal(freeCalls, 2);
    fs.rmSync(r3.workDir, { recursive: true, force: true });

    // 4. Premium transient error -> auto-downgrades to free tier
    cfgPremium.voice.premium.daily_char_limit = 5000;
    shouldFailPremium = true;
    const r4 = await router.synthesizeForDiscord({ config: cfgPremium, store, agent: 'chief', text: '容错测试' });
    assert.equal(r4.tier, 'free');
    assert.match(r4.fallbackReason, /^premium_error/);
    fs.rmSync(r4.workDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audio-utils transcodes PCM/WAV into Discord Opus OGG with duration and 256-bin waveform', (t) => {
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  const hasFfprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
  if (!hasFfmpeg || !hasFfprobe) {
    t.skip('ffmpeg/ffprobe not installed (optional for voice)');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-audio-'));
  try {
    // Generate 0.5s of 440Hz sine wave as raw 24kHz mono 16-bit PCM
    const sampleRate = 24000;
    const samples = Math.floor(sampleRate * 0.5);
    const pcm = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
      const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
      pcm.writeInt16LE(val, i * 2);
    }
    const pcmPath = path.join(tmp, 'tone.pcm');
    const oggPath = path.join(tmp, 'voice-message.ogg');
    fs.writeFileSync(pcmPath, pcm);

    transcodeToDiscordOpus(pcmPath, oggPath);
    const dur = probeDurationSeconds(oggPath);
    assert.ok(dur >= 0.4 && dur <= 0.7, `expected ~0.5s duration, got ${dur}`);

    const wf = computeDiscordWaveform(oggPath);
    const wfBytes = Buffer.from(wf, 'base64');
    assert.equal(wfBytes.length, 256);
    assert.ok(wfBytes[128] > 20, 'waveform should reflect audible tone energy');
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

test('CLI init --empty creates clean agent registry and supports register + unregister', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-empty-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    const initOut = execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(initOut, /install-skill/);
    assert.match(initOut, /recipes\.md/);
    assert.equal(fs.existsSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/agent-relay/references/recipes.md')), true);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(parsed.agents, {});
    assert.deepEqual(parsed.users, {});
    assert.equal(parsed.channels.discord.enabled, false);
    assert.deepEqual(parsed.channels.discord.bindings, []);
    assert.equal(parsed.watchdog.enabled, false);
    assert.equal(parsed.voice.enabled, false);

    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'alpha', '--name', 'Alpha', '--project', 'p1', '--scope', 'Testing'],
      { encoding: 'utf8' }
    );
    const dirAfterReg = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(dirAfterReg.agents.length, 1);
    assert.equal(dirAfterReg.agents[0].id, 'alpha');

    execFileSync(process.execPath, [cli, 'unregister', '--config', cfgPath, '--id', 'alpha'], { encoding: 'utf8' });
    const dirAfterUnreg = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(dirAfterUnreg.agents.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI install-skill creates idempotent symlink to skills/agent-relay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-skill-'));
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  const expectedSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/agent-relay');
  try {
    execFileSync(process.execPath, [cli, 'install-skill', '--dir', tmp], { encoding: 'utf8' });
    const dest = path.join(tmp, 'agent-relay');
    assert.equal(fs.lstatSync(dest).isSymbolicLink(), true);
    assert.equal(path.resolve(tmp, fs.readlinkSync(dest)), expectedSrc);
    assert.equal(fs.existsSync(path.join(dest, 'SKILL.md')), true);

    // Second invocation without --force succeeds idempotently
    const out = execFileSync(process.execPath, [cli, 'install-skill', '--dir', tmp], { encoding: 'utf8' });
    assert.match(out, /already installed/);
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
  assert.match(blocks[0], /thread=t1 .*merged=2.*--thread t1 --hop 1/);
  assert.match(blocks[0], /Check DB\nAlso check slow queries/);
  assert.match(blocks[1], /thread=t2 .*--thread t2 --hop 2/);
  assert.match(blocks[1], /Check Redis/);
});

test('wait-queue rejects duplicate listener by default and supersedes cleanly with --replace', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wait-dup-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    defaults: { debounce_ms: 50, max_debounce_ms: 100 },
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for condition');
  };

  let p1 = null;
  let p3 = null;
  try {
    p1 = spawn(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitUntil(() => store.getListenerStatus('alpha').mode === 'listening');
    const pid1 = store.getListenerStatus('alpha').pid;
    assert.equal(pid1, p1.pid);

    // Duplicate wait without --replace fails fast and keeps original PID intact
    const dup = spawnSync(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { encoding: 'utf8', timeout: 4000 });
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /already listening/);
    assert.equal(store.getListenerStatus('alpha').pid, pid1);

    // --replace terminates original listener and takes over
    let p1Exited = false;
    p1.once('exit', () => { p1Exited = true; });
    p3 = spawn(process.execPath, [cli, 'wait', 'alpha', '--replace', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let p3Out = '';
    p3.stdout.on('data', (c) => { p3Out += String(c); });
    await waitUntil(() => p1Exited && store.getListenerStatus('alpha').pid === p3.pid);

    // Enqueued message goes to the replacing listener cleanly
    let p3Code = null;
    p3.once('exit', (code) => { p3Code = code; });
    store.enqueue('alpha', createEnvelope({ channel: 'peer:chief->alpha', source_type: 'agent', sender: { id: 'chief', name: 'Chief', role: 'agent' }, target: 'alpha', content: 'hello-replaced' }));
    await waitUntil(() => p3Code === 0);
    assert.match(p3Out, /hello-replaced/);
  } finally {
    for (const child of [p1, p3]) {
      if (child && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('CLI parseFlags preserves --body starting with "--", handles boolean flags before positionals, and rejects missing flag values', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-flags-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        ops: { name: 'Ops', runtime: 'wait-queue' },
        alpha: { name: 'Alpha', runtime: 'wait-queue' },
      },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const r1 = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body', '---\nStatus update'],
      { encoding: 'utf8' }
    );
    assert.equal(r1.status, 0);

    const r2 = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body=--leading-flag'],
      { encoding: 'utf8' }
    );
    assert.equal(r2.status, 0);

    const items = store.drain('ops');
    assert.equal(items.length, 2);
    assert.equal(items[0].content, '---\nStatus update');
    assert.equal(items[1].content, '--leading-flag');

    // Boolean flag before positional argument does not swallow the positional query
    const dir = JSON.parse(
      execFileSync(process.execPath, [cli, 'directory', '--json', 'alpha', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(dir.agents.length, 1);
    assert.equal(dir.agents[0].id, 'alpha');

    // Value flag with no following argument exits cleanly with code 2
    const missing = spawnSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'ops', '--body'],
      { encoding: 'utf8' }
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /missing value for --body/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wait-queue flushes large piped batches (>128KB) completely without stdout truncation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-pipe-flush-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    defaults: { debounce_ms: 25, max_debounce_ms: 50 },
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
  const bigBody = `START_MARKER\n${'A'.repeat(160 * 1024)}\nEND_MARKER`;
  store.enqueue('alpha', createEnvelope({
    channel: 'peer:chief->alpha',
    source_type: 'agent',
    sender: { id: 'chief', name: 'Chief', role: 'agent' },
    target: 'alpha',
    content: bigBody,
  }));

  let child = null;
  try {
    child = spawn(process.execPath, [cli, 'wait', 'alpha', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for large flush')), 5000);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exitCode, 0);
    const out = Buffer.concat(chunks).toString('utf8');
    assert.ok(out.length > 160 * 1024, `expected >160KB output, got ${out.length}`);
    assert.match(out, /START_MARKER/);
    assert.match(out, /END_MARKER/);
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon enforces single-instance guard, supersedes with --replace, and clears daemon.json on SIGTERM', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-daemon-guard-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.writeFileSync(cfgPath, JSON.stringify({
    state_dir: stateDir,
    attachment_dir: path.join(tmp, 'att'),
    agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
    channels: { discord: { enabled: false, bindings: [] } },
    watchdog: { enabled: false },
  }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for daemon condition');
  };

  let d1 = null;
  let d2 = null;
  const childEnv = { ...process.env, NODE_USE_ENV_PROXY: '1' };
  try {
    d1 = spawn(process.execPath, [cli, 'daemon', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    await waitUntil(() => store.getDaemonStatus().alive);
    const pid1 = store.getDaemonStatus().pid;
    assert.equal(pid1, d1.pid);

    // Duplicate daemon without --replace fails fast
    const dup = spawnSync(process.execPath, [cli, 'daemon', '--config', cfgPath], { encoding: 'utf8', timeout: 4000, env: childEnv });
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /already running/);
    assert.equal(store.getDaemonStatus().pid, pid1);

    // --replace terminates original daemon and takes over
    let d1Exited = false;
    d1.once('exit', () => { d1Exited = true; });
    d2 = spawn(process.execPath, [cli, 'daemon', '--replace', '--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    await waitUntil(() => d1Exited && store.getDaemonStatus().pid === d2.pid);

    // SIGTERM cleans up daemon.json (pid: 0)
    let d2Code = null;
    d2.once('exit', (code) => { d2Code = code; });
    d2.kill('SIGTERM');
    await waitUntil(() => d2Code !== null);
    assert.equal(d2Code, 0);
    assert.equal(store.getDaemonStatus().alive, false);
  } finally {
    for (const child of [d1, d2]) {
      if (child && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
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

test('CLI register rejects unsupported runtime adapter names', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reg-rt-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    const res = spawnSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'alpha', '--name', 'Alpha', '--runtime', 'nonexistent-rt'],
      { encoding: 'utf8' }
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /unsupported runtime/);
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

test('CLI register and unregister serialize concurrent updates via lockfile without losing entries', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reg-lock-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    const runReg = (id) => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, 'register', '--config', cfgPath, '--id', id, '--name', `Agent ${id}`, '--project', 'mesh'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += String(c); });
      child.once('error', reject);
      child.once('exit', (code) => resolve({ id, code, stderr }));
    });
    const results = await Promise.all(ids.map(runReg));
    for (const r of results) {
      assert.equal(r.code, 0, `register ${r.id} failed: ${r.stderr}`);
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const id of ids) {
      assert.ok(parsed.agents[id], `missing agent ${id} after concurrent register`);
    }
    const leftovers = fs.readdirSync(tmp).filter((f) => f.includes('.lock') || f.includes('.tmp.'));
    assert.equal(leftovers.length, 0);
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

test('channel adapter registry lists and instantiates built-in channels', () => {
  assert.equal(hasChannelAdapter('discord'), true);
  assert.equal(hasChannelAdapter('nonexistent'), false);
  assert.ok(listChannelAdapters().includes('discord'));
  const adapter = createChannelAdapter('discord');
  assert.equal(adapter.name, 'discord');
  assert.equal(typeof adapter.stop, 'function');
  assert.throws(() => createChannelAdapter('unknown-im'), /unsupported channel adapter/);
});

test('CLI status --json returns structured agent, queue, and daemon telemetry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-status-json-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: {
        alpha: { name: 'Alpha', runtime: 'wait-queue' },
        beta: { name: 'Beta', runtime: 'wait-queue' },
      },
      channels: {
        discord: {
          enabled: true,
          bindings: [{ agent: 'alpha', channel_id: 'c1', bot_token_ref: 'env:DUMMY', enabled: true }],
        },
      },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.enqueue('alpha', createEnvelope({ channel: 'peer:beta->alpha', source_type: 'agent', sender: { id: 'beta', name: 'Beta', role: 'agent' }, target: 'alpha', content: 'ping' }));

    const out = JSON.parse(
      execFileSync(process.execPath, [cli, 'status', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    assert.equal(out.daemon.alive, false);
    assert.equal(out.agents.length, 2);
    const alpha = out.agents.find((a) => a.id === 'alpha');
    assert.equal(alpha.runtime, 'wait-queue');
    assert.equal(alpha.runtime_mode, 'pull');
    assert.equal(alpha.listener, 'offline');
    assert.equal(alpha.queued, 1);
    assert.equal(out.channels.discord.enabled, true);
    assert.equal(out.channels.discord.enabled_bindings, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('CLI reply --async --attach resolves relative paths to absolute and fails fast on missing files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-reply-att-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: { alpha: { name: 'Alpha', runtime: 'wait-queue' } },
      channels: { discord: { enabled: true, bindings: [{ agent: 'alpha', channel_id: 'c1', bot_token_ref: 'env:DUMMY' }] } },
    }));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });

    fs.writeFileSync(path.join(tmp, 'sample.txt'), 'ok');
    const ok = spawnSync(
      process.execPath,
      [cli, 'reply', '--config', cfgPath, '--channel', 'discord', '--agent', 'alpha', '--body', 'chart', '--attach', './sample.txt', '--async'],
      { cwd: tmp, encoding: 'utf8' }
    );
    assert.equal(ok.status, 0, ok.stderr);
    const claimed = store.claimOutboxJobs();
    assert.equal(claimed.length, 1);
    assert.equal(fs.realpathSync(claimed[0].job.attachments[0]), fs.realpathSync(path.join(tmp, 'sample.txt')));
    fs.unlinkSync(claimed[0].file);

    const missing = spawnSync(
      process.execPath,
      [cli, 'reply', '--config', cfgPath, '--channel', 'discord', '--agent', 'alpha', '--body', 'chart', '--attach', './missing.txt', '--async'],
      { cwd: tmp, encoding: 'utf8' }
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /attachment not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy-cli runtime invokes agy flags cleanly, persists health telemetry, and surfaces in status --json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-agy-rt-'));
  const cfgPath = path.join(tmp, 'config.json');
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const captureFile = path.join(tmp, 'captured.json');
  const mockBin = path.join(tmp, 'mock-agy');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
`,
    { mode: 0o755 }
  );

  try {
    assert.ok(listRuntimeAdapters().includes('agy-cli'));
    const config = {
      defaults: { max_hops: 3, peer_mesh: true },
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        worker: {
          name: 'Sandboxed Worker',
          runtime: 'agy-cli',
          runtime_options: {
            command: mockBin,
            cwd: workDir,
            conversation_id: 'conv-123',
            sandbox: true,
            mode: 'accept-edits',
            output_format: 'json',
          },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(config));
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const res = await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'worker',
      kind: 'request',
      body: 'Summarize policy status',
    });
    assert.equal(res.ok, true);
    assert.equal(res.delivered, 'executed');

    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(workDir));
    const lastArg = captured.argv[captured.argv.length - 1];
    assert.equal(lastArg.startsWith('-p='), true);
    assert.equal(captured.argv[captured.argv.indexOf('-r') + 1], 'conv-123');
    assert.equal(captured.argv.includes('--sandbox'), true);
    assert.equal(captured.argv[captured.argv.indexOf('--mode') + 1], 'accept-edits');
    assert.equal(captured.argv[captured.argv.indexOf('--output-format') + 1], 'json');
    assert.match(lastArg, /Summarize policy status/);

    const statusOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'status', '--json', '--config', cfgPath], { encoding: 'utf8' })
    );
    const workerSt = statusOut.agents.find((a) => a.id === 'worker');
    assert.equal(workerSt.runtime, 'agy-cli');
    assert.equal(workerSt.runtime_mode, 'push');
    assert.equal(workerSt.listener, 'ready');
    assert.equal(workerSt.alive, true);
    assert.equal(workerSt.runs_total, 1);
    assert.equal(workerSt.consecutive_failures, 0);
    assert.equal(workerSt.last_exit_code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('grok-cli runtime passes --prompt-file, sandbox, and tool allowlists and cleans up temp prompt file', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-grok-rt-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const captureFile = path.join(tmp, 'captured.json');
  const mockBin = path.join(tmp, 'mock-grok');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
const pf = argv[argv.indexOf('--prompt-file') + 1];
const promptText = fs.readFileSync(pf, 'utf8');
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv, cwd: process.cwd(), pf, promptText }));
`,
    { mode: 0o755 }
  );

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const adapter = getRuntimeAdapter('grok-cli');
    const agentCfg = {
      name: 'Grok Worker',
      runtime: 'grok-cli',
      runtime_options: {
        command: mockBin,
        cwd: workDir,
        session_id: 'sess-grok-9',
        sandbox: 'enabled',
        tools: ['Read', 'Grep'],
        disallowed_tools: ['Bash'],
      },
    };
    const env = createEnvelope({
      channel: 'discord:#shared',
      source_type: 'human',
      sender: { id: 'u1', name: 'Alice', role: 'partner' },
      target: 'grok-worker',
      content: 'Check status',
    });
    const res = await adapter.deliver('grok-worker', agentCfg, env, store, { awaitCompletion: true });
    assert.equal(res.delivered, 'executed');

    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(workDir));
    assert.equal(captured.argv[captured.argv.indexOf('-r') + 1], 'sess-grok-9');
    assert.equal(captured.argv[captured.argv.indexOf('--sandbox') + 1], 'enabled');
    assert.equal(captured.argv.filter((a) => a === '--tools').length, 2);
    assert.equal(captured.argv[captured.argv.indexOf('--disallowed-tools') + 1], 'Bash');
    assert.match(captured.promptText, /Check status/);
    // Temp prompt file must be deleted after execution
    assert.equal(fs.existsSync(captured.pf), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex-queue runtime passes --thread, --message, --resume, --cd and rejects missing thread', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-rt-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const captureFile = path.join(tmp, 'captured.json');
  const mockBin = path.join(tmp, 'mock-codex');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
`,
    { mode: 0o755 }
  );

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const adapter = getRuntimeAdapter('codex-queue');
    const env = createEnvelope({
      channel: 'peer:chief->codex',
      source_type: 'agent',
      sender: { id: 'chief', name: 'Chief', role: 'agent' },
      target: 'codex-worker',
      content: 'Run verification',
    });

    await assert.rejects(
      () => adapter.deliver('codex-worker', { runtime: 'codex-queue', runtime_options: { command: mockBin } }, env, store, { awaitCompletion: true }),
      /requires runtime_options\.thread/
    );

    const res = await adapter.deliver(
      'codex-worker',
      {
        runtime: 'codex-queue',
        runtime_options: { command: mockBin, thread: 'thread-abc', cd: workDir, profile: 'strict' },
      },
      env,
      store,
      { awaitCompletion: true }
    );
    assert.equal(res.delivered, 'executed');
    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(captured.argv[0], 'queue');
    assert.equal(captured.argv[captured.argv.indexOf('--thread') + 1], 'thread-abc');
    assert.equal(captured.argv.includes('--resume'), true);
    assert.equal(captured.argv[captured.argv.indexOf('--profile') + 1], 'strict');
    assert.match(captured.argv[captured.argv.indexOf('--message') + 1], /Run verification/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PushRuntimeAdapter serializes concurrent deliveries without overlap, tracks failures/recovery, and is skipped by Watchdog', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-push-serial-'));
  const stateDir = path.join(tmp, 'state');
  const activeFile = path.join(tmp, 'active_count');
  const failFlag = path.join(tmp, 'should_fail');
  const logFile = path.join(tmp, 'runs.log');
  const mockBin = path.join(tmp, 'mock-cli');
  fs.writeFileSync(activeFile, '0');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
const fs = require('fs');
const activeFile = ${JSON.stringify(activeFile)};
const failFlag = ${JSON.stringify(failFlag)};
const logFile = ${JSON.stringify(logFile)};
const cur = Number(fs.readFileSync(activeFile, 'utf8')) + 1;
fs.writeFileSync(activeFile, String(cur));
fs.appendFileSync(logFile, JSON.stringify({ concurrency: cur, prompt: process.argv[process.argv.length - 1] }) + '\\n');
setTimeout(() => {
  const after = Number(fs.readFileSync(activeFile, 'utf8')) - 1;
  fs.writeFileSync(activeFile, String(after));
  if (fs.existsSync(failFlag)) {
    process.stderr.write('simulated cli failure');
    process.exit(3);
  }
  process.exit(0);
}, 70);
`,
    { mode: 0o755 }
  );

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const adapter = getRuntimeAdapter('agy-cli');
    const agentCfg = {
      name: 'Serial Push',
      runtime: 'agy-cli',
      runtime_options: { command: mockBin, debounce_ms: 40 },
    };

    // Fire 3 rapid non-blocking deliveries concurrently
    const mkEnv = (txt, id) => createEnvelope({
      channel: 'discord:#test',
      source_type: 'human',
      sender: { id: 'u1', name: 'User', role: 'owner' },
      target: 'serial-push',
      msg_id: id,
      content: txt,
    });
    const d1 = await adapter.deliver('serial-push', agentCfg, mkEnv('msg-one', '1'), store, { awaitCompletion: false });
    const d2 = await adapter.deliver('serial-push', agentCfg, mkEnv('msg-two', '2'), store, { awaitCompletion: false });
    const d3 = await adapter.deliver('serial-push', agentCfg, mkEnv('msg-three', '3'), store, { awaitCompletion: false });
    assert.equal(d1.delivered, 'dispatched');
    assert.equal(d2.delivered, 'queued');
    assert.equal(d3.delivered, 'queued');

    // Wait for background worker to drain everything
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st = adapter.getStatus('serial-push', agentCfg, store);
      if (st.mode === 'ready' && st.runs_total >= 1 && store.peekCount('serial-push') === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const runs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const r of runs) {
      assert.equal(r.concurrency, 1, 'push worker must never run concurrently for same agent');
    }
    const allPrompts = runs.map((r) => r.prompt).join('\n');
    assert.match(allPrompts, /msg-one/);
    assert.match(allPrompts, /msg-two/);
    assert.match(allPrompts, /msg-three/);

    // Watchdog never alerts on push-mode agents
    const alerts = [];
    const wd = new ListenerDropWatchdog({
      config: {
        agents: { 'serial-push': agentCfg },
        watchdog: { enabled: true, offline_grace_ms: 1 },
      },
      store,
      onAlert: async (ids) => alerts.push(ids),
    });
    await wd.tick(Date.now());
    await wd.tick(Date.now() + 10_000);
    assert.equal(alerts.length, 0);

    // Failure increments consecutive_failures -> degraded(1); subsequent success resets to ready
    fs.writeFileSync(failFlag, '1');
    await assert.rejects(
      () => adapter.deliver('serial-push', agentCfg, mkEnv('fail-case', '4'), store, { awaitCompletion: true }),
      /simulated cli failure/
    );
    const degraded = adapter.getStatus('serial-push', agentCfg, store);
    assert.equal(degraded.mode, 'degraded(1)');
    assert.equal(degraded.consecutive_failures, 1);
    assert.match(degraded.last_error, /simulated cli failure/);

    fs.unlinkSync(failFlag);
    await adapter.deliver('serial-push', agentCfg, mkEnv('recover-case', '5'), store, { awaitCompletion: true });
    const recovered = adapter.getStatus('serial-push', agentCfg, store);
    assert.equal(recovered.mode, 'ready');
    assert.equal(recovered.consecutive_failures, 0);
  } finally {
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

test('agy-cli runtime omits -c on cold start, captures session_id from JSON output, and resumes via -r on subsequent turns', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agy-coldstart-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const mockBin = path.join(tmp, 'mock-agy-cold.mjs');
  const captureLog = path.join(tmp, 'calls.jsonl');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
console.log(JSON.stringify({ session_id: 'sess-42', result: 'Cold start reply ok' }));
`,
    { mode: 0o755 }
  );

  try {
    const adapter = getRuntimeAdapter('agy-cli');
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const agentCfg = {
      name: 'Sandboxed Viewer',
      runtime: 'agy-cli',
      runtime_options: {
        command: mockBin,
        cwd: workDir,
        sandbox: true,
        output_format: 'json',
      },
    };
    const mkEnv = (id, body) =>
      createEnvelope({
        id,
        thread: id,
        channel: 'discord:#shared-room',
        source_type: 'human',
        sender: { id: 'u1', name: 'Member', role: 'partner' },
        target: 'viewer',
        kind: 'request',
        body,
      });

    await adapter.deliver('viewer', agentCfg, mkEnv('turn-1', 'First question'), store, { awaitCompletion: true });
    const stAfterFirst = store.readListenerState('viewer');
    assert.equal(stAfterFirst.session_id, 'sess-42');

    await adapter.deliver('viewer', agentCfg, mkEnv('turn-2', 'Follow-up question'), store, { awaitCompletion: true });

    const calls = fs
      .readFileSync(captureLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].argv.includes('-c'), false);
    assert.equal(calls[0].argv.includes('-r'), false);
    assert.equal(calls[1].argv.includes('-r'), true);
    assert.equal(calls[1].argv[calls[1].argv.indexOf('-r') + 1], 'sess-42');
    assert.equal(calls[1].argv.includes('-c'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PushRuntimeAdapter prepends system_prompt_file and invokes onReply with voice-mirroring context when auto_reply is enabled', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-push-autoreply-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const rulesFile = path.join(workDir, 'RULES.md');
  const mockBin = path.join(tmp, 'mock-agy-reply.mjs');
  const promptCapture = path.join(tmp, 'captured-prompt.txt');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(rulesFile, 'READ-ONLY POLICY: Answer balance summary only. Never access spending bills.');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(promptCapture)}, process.argv[process.argv.length - 1]);
console.log(JSON.stringify({ session_id: 'sess-voice-1', result: 'Summary: everything is balanced.' }));
`,
    { mode: 0o755 }
  );

  try {
    const adapter = getRuntimeAdapter('agy-cli');
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const agentCfg = {
      name: 'Voice Clone',
      runtime: 'agy-cli',
      runtime_options: {
        command: mockBin,
        cwd: workDir,
        sandbox: true,
        output_format: 'json',
        system_prompt_file: rulesFile,
        auto_reply: true,
      },
    };
    const env = createEnvelope({
      msg_id: 'voice-msg-1',
      thread_id: 'voice-msg-1',
      channel: 'discord:#shared-room',
      source_type: 'human',
      sender: { id: 'u2', name: 'Partner', role: 'partner' },
      target: 'voice-clone',
      kind: 'request',
      content: '[voice message: /tmp/att/sample.ogg]',
      attachments: ['/tmp/att/sample.ogg'],
      meta: { input_mode: 'voice', discord_channel_id: 'ch_room' },
    });

    let capturedReply = null;
    await adapter.deliver('voice-clone', agentCfg, env, store, {
      awaitCompletion: true,
      onReply: async (payload) => {
        capturedReply = payload;
      },
    });

    const rawArg = fs.readFileSync(promptCapture, 'utf8');
    assert.equal(rawArg.startsWith('-p='), true);
    const sentPrompt = rawArg.slice(3);
    assert.match(sentPrompt, /^READ-ONLY POLICY: Answer balance summary only\./);
    assert.match(sentPrompt, /channel=discord:#shared-room/);
    assert.match(sentPrompt, /input_mode=voice/);
    assert.ok(capturedReply);
    assert.equal(capturedReply.replyText, 'Summary: everything is balanced.');
    assert.equal(capturedReply.sessionId, 'sess-voice-1');
    assert.equal(capturedReply.items[0].meta.input_mode, 'voice');
    assert.equal(capturedReply.items[0].meta.discord_channel_id, 'ch_room');

    const extractedFallback = extractPushResult('{"response":"Plain field"}\n', 'json');
    assert.equal(extractedFallback.replyText, 'Plain field');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PushRuntimeAdapter injects auto-reply anti-double-reply directive and treats JSON status=ERROR as failure', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-push-guard-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const errFlag = path.join(tmp, 'return-json-error');
  const promptLog = path.join(tmp, 'prompt.txt');
  const mockBin = path.join(tmp, 'mock-agy-err.mjs');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(errFlag, '1');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(promptLog)}, process.argv[process.argv.length - 1]);
if (fs.existsSync(${JSON.stringify(errFlag)})) {
  console.log(JSON.stringify({ conversation_id: 'c-err', status: 'ERROR', error: 'sandbox denied' }));
} else {
  console.log(JSON.stringify({ conversation_id: 'c-ok', status: 'SUCCESS', response: 'Safe answer' }));
}
`,
    { mode: 0o755 }
  );

  try {
    const adapter = getRuntimeAdapter('agy-cli');
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const agentCfg = {
      name: 'Guarded Clone',
      runtime: 'agy-cli',
      runtime_options: {
        command: mockBin,
        cwd: workDir,
        output_format: 'json',
        auto_reply: true,
        disable_slash_commands: true,
      },
    };
    const mkEnv = (id) =>
      createEnvelope({
        msg_id: id,
        channel: 'discord:#shared-room',
        source_type: 'human',
        sender: { id: 'u1', name: 'Partner', role: 'partner' },
        target: 'guarded',
        kind: 'request',
        content: 'Check status',
      });

    let replyCount = 0;
    await assert.rejects(
      () =>
        adapter.deliver('guarded', agentCfg, mkEnv('m1'), store, {
          awaitCompletion: true,
          onReply: async () => {
            replyCount += 1;
          },
        }),
      /sandbox denied/
    );
    assert.equal(replyCount, 0);
    assert.match(fs.readFileSync(promptLog, 'utf8'), /\[RELAY_AUTO_REPLY\]/);
    const stErr = adapter.getStatus('guarded', agentCfg, store);
    assert.equal(stErr.consecutive_failures, 1);
    assert.equal(stErr.last_error, 'sandbox denied');

    fs.unlinkSync(errFlag);
    let captured = null;
    await adapter.deliver('guarded', agentCfg, mkEnv('m2'), store, {
      awaitCompletion: true,
      onReply: async (p) => {
        captured = p;
        replyCount += 1;
      },
    });
    assert.equal(replyCount, 1);
    assert.equal(captured.replyText, 'Safe answer');
    const stOk = adapter.getStatus('guarded', agentCfg, store);
    assert.equal(stOk.consecutive_failures, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('CLI test-push dry-runs a push agent without posting to Discord and returns captured reply JSON', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cli-test-push-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'sandbox');
  const cfgPath = path.join(tmp, 'config.json');
  const voiceFile = path.join(tmp, 'sample.ogg');
  const mockBin = path.join(tmp, 'mock-agy-probe.mjs');
  const promptOut = path.join(tmp, 'probe-prompt.txt');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(voiceFile, 'OggS-mock');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(promptOut)}, process.argv[process.argv.length - 1]);
console.log(JSON.stringify({ conversation_id: 'probe-1', status: 'SUCCESS', response: 'Dry run ok' }));
`,
    { mode: 0o755 }
  );

  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: {
          probe: {
            name: 'Probe Agent',
            runtime: 'agy-cli',
            runtime_options: {
              command: mockBin,
              cwd: workDir,
              output_format: 'json',
              auto_reply: true,
            },
          },
        },
        users: {},
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
    const out = execFileSync(
      process.execPath,
      [cliPath, 'test-push', 'probe', '--voice-file', voiceFile, '--config', cfgPath, '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.agent, 'probe');
    assert.equal(parsed.runtime, 'agy-cli');
    assert.equal(parsed.session_id, 'probe-1');
    assert.equal(parsed.auto_reply_captured, true);
    assert.equal(parsed.reply_text, 'Dry run ok');

    const promptText = fs.readFileSync(promptOut, 'utf8');
    assert.match(promptText, /\[RELAY_AUTO_REPLY\]/);
    assert.match(promptText, /input_mode=voice/);
    assert.match(promptText, /sample\.ogg/);
  } finally {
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

test('CLI reply --async --mention persists mentions into daemon outbox job', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reply-mention-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: { worker: { name: 'Worker' } },
        users: { 10001: { name: 'Owner', role: 'owner', allowed_agents: ['*'] } },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    const out = execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body', 'Ping alert', '--mention', 'owner,10002', '--async', '--config', cfgPath],
      { encoding: 'utf8' }
    );
    assert.match(out, /queued_async job=/);

    const claimed = store.claimOutboxJobs();
    assert.equal(claimed.length, 1);
    assert.deepEqual(claimed[0].job.mentions, ['owner', '10002']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI send and reply read literal backticks and $VARS from stdin via --body -, --body-file -, and --stdin', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stdin-body-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const bodyFile = path.join(tmp, 'msg.md');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  const literalMarkdown = 'App `portal-web` v`1.2.3` SHA `abc1234` cost $100 $(whoami)\nLine 2';
  fs.writeFileSync(bodyFile, literalMarkdown, 'utf8');

  try {
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    store.writeDaemonState({ pid: process.pid, started_at: Date.now() });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          worker: { name: 'Worker', runtime: 'wait-queue' },
        },
        users: {},
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    execFileSync(
      process.execPath,
      [cliPath, 'send', '--from', 'chief', '--to', 'worker', '--body', '-', '--config', cfgPath],
      { input: literalMarkdown, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'send', '--from', 'chief', '--to', 'worker', '--stdin', '--config', cfgPath],
      { input: `${literalMarkdown}\n--stdin`, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body-file', '-', '--async', '--config', cfgPath],
      { input: literalMarkdown, encoding: 'utf8' }
    );
    execFileSync(
      process.execPath,
      [cliPath, 'reply', '--channel', 'discord', '--agent', 'worker', '--body-file', bodyFile, '--async', '--config', cfgPath],
      { encoding: 'utf8' }
    );

    const peerItems = store.drain('worker');
    assert.equal(peerItems.length, 2);
    assert.equal(peerItems[0].content, literalMarkdown);
    assert.equal(peerItems[1].content, `${literalMarkdown}\n--stdin`);

    const outboxJobs = store.claimOutboxJobs();
    assert.equal(outboxJobs.length, 2);
    assert.equal(outboxJobs[0].job.body, literalMarkdown);
    assert.equal(outboxJobs[1].job.body, literalMarkdown);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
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

test('CLI doctor verifies Bot MESSAGE_CONTENT intent, 64-bit channel permissions, and fails cleanly when intent is missing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-doctor-'));
  const stateDir = path.join(tmp, 'state');
  const cfgPath = path.join(tmp, 'config.json');
  const prevTok = process.env.TEST_DOC_BOT_TOKEN;
  process.env.TEST_DOC_BOT_TOKEN = 'mock-doc-token';
  let appFlags = 1 << 18; // MESSAGE_CONTENT

  const allNeeded = String(DISCORD_PERM_MEMBER_DEFAULT);
  const server = http.createServer((req, res) => {
    if (req.url === '/users/@me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot1', username: 'doc-bot' }));
      return;
    }
    if (req.url === '/applications/@me' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot1', flags: appFlags }));
      return;
    }
    if (req.url === '/channels/ch1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ch1',
          guild_id: 'g1',
          name: 'room-1',
          permission_overwrites: [{ id: 'bot1', type: 1, allow: allNeeded, deny: '0' }],
        })
      );
      return;
    }
    if (req.url === '/guilds/g1/roles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'g1', permissions: '0' }]));
      return;
    }
    if (req.url === '/guilds/g1/members/bot1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ user: { id: 'bot1' }, roles: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');

  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        agents: { chief: { name: 'Chief', runtime: 'wait-queue' } },
        users: { u1: { name: 'Owner', role: 'owner', allowed_agents: ['*'] } },
        channels: {
          discord: {
            enabled: true,
            bindings: [{ agent: 'chief', channel_id: 'ch1', bot_token_ref: 'env:TEST_DOC_BOT_TOKEN', enabled: true }],
          },
        },
        voice: { enabled: false, mode: 'free' },
      })
    );

    const runCli = () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [cliPath, 'doctor', '--api-base', apiBase, '--config', cfgPath, '--json'],
          { encoding: 'utf8' },
          (err, stdout) => resolve({ code: err ? err.code || 1 : 0, json: JSON.parse(stdout) })
        );
      });

    const okRes = await runCli();
    assert.equal(okRes.code, 0);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.checks.find((c) => c.id === 'discord.intent.bot1').status, 'ok');
    assert.equal(okRes.json.checks.find((c) => c.id === 'discord.channel.chief').status, 'ok');

    appFlags = 0;
    const failRes = await runCli();
    assert.equal(failRes.code, 1);
    assert.equal(failRes.json.ok, false);
    assert.equal(failRes.json.checks.find((c) => c.id === 'discord.intent.bot1').status, 'fail');
  } finally {
    if (prevTok === undefined) delete process.env.TEST_DOC_BOT_TOKEN;
    else process.env.TEST_DOC_BOT_TOKEN = prevTok;
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex-exec runtime pipes prompt via stdin, passes attachments/options, reads -o output, and resumes thread session', async () => {
  const { resolveCodexExecOverrides } = await import('../src/adapters/runtime/codex-exec.mjs');
  assert.equal(typeof resolveCodexExecOverrides, 'function');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-exec-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const workDir = path.join(tmp, 'work');
    const extraDir = path.join(tmp, 'extra');
    const shotPath = path.join(tmp, 'shot.png');
    const schemaPath = path.join(tmp, 'schema.json');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockBin = path.join(tmp, 'mock-codex.mjs');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(shotPath, 'fake-png');
    fs.writeFileSync(schemaPath, '{"type":"object"}');

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
const oIdx = args.indexOf('-o');
const outFile = oIdx >= 0 ? args[oIdx + 1] : '';
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv: args, cwd: process.cwd(), stdin }) + '\\n');
if (outFile) {
  fs.writeFileSync(outFile, args.includes('resume') ? 'Resumed clean answer' : 'First clean answer');
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-99' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Fallback text' } }));
`,
      { mode: 0o755 }
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const config = {
      state_dir: stateDir,
      defaults: { max_hops: 3 },
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        worker: {
          name: 'Codex Worker',
          runtime: 'codex-exec',
          runtime_options: {
            command: mockBin,
            cwd: workDir,
            add_dirs: [extraDir],
            profile: 'dev-prof',
            sandbox: 'read-only',
            model: 'codex-test-model',
            reasoning_effort: 'high',
            service_tier: 'fast',
            worktree: true,
            output_schema: schemaPath,
            remote: 'ws://127.0.0.1:9444',
            remote_auth_token_env: 'CODEX_REMOTE_TOKEN',
            auto_reply: true,
          },
        },
      },
    };

    const r1 = await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'worker',
      kind: 'request',
      threadId: 'relay-th-1',
      attachments: [shotPath],
      body: 'Analyze screenshot',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.delivered, 'executed');

    const st1 = store.readListenerState('worker');
    assert.equal(st1.thread_sessions['relay-th-1'].session_id, 'codex-thread-99');

    const r2 = await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'worker',
      kind: 'request',
      threadId: 'relay-th-1',
      body: 'Follow up question',
    });
    assert.equal(r2.ok, true);

    const captures = fs
      .readFileSync(captureLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(captures.length, 2);

    const c1 = captures[0];
    assert.equal(c1.argv[0], 'exec');
    assert.notEqual(c1.argv[1], 'resume');
    assert.equal(c1.argv[c1.argv.indexOf('-s') + 1], 'read-only');
    assert.equal(fs.realpathSync(c1.argv[c1.argv.indexOf('-C') + 1]), fs.realpathSync(workDir));
    assert.equal(c1.argv[c1.argv.indexOf('--add-dir') + 1], extraDir);
    assert.equal(c1.argv[c1.argv.indexOf('-p') + 1], 'dev-prof');
    assert.equal(c1.argv[c1.argv.indexOf('-m') + 1], 'codex-test-model');
    assert.equal(c1.argv.includes('model_reasoning_effort=high'), true);
    assert.equal(c1.argv.includes('service_tier="fast"'), true);
    assert.equal(c1.argv[c1.argv.indexOf('--enable') + 1], 'fast_mode');
    assert.equal(c1.argv.includes('--worktree'), true);
    assert.equal(c1.argv[c1.argv.indexOf('--output-schema') + 1], schemaPath);
    assert.equal(c1.argv[c1.argv.indexOf('--remote') + 1], 'ws://127.0.0.1:9444');
    assert.equal(c1.argv[c1.argv.indexOf('--remote-auth-token-env') + 1], 'CODEX_REMOTE_TOKEN');
    assert.equal(c1.argv[c1.argv.indexOf('-i') + 1], shotPath);
    assert.equal(c1.argv.includes('--json'), true);
    assert.equal(c1.argv[c1.argv.length - 1], '-');
    assert.match(c1.stdin, /Analyze screenshot/);

    const c2 = captures[1];
    assert.equal(c2.argv[0], 'exec');
    assert.equal(c2.argv[1], 'resume');
    assert.equal(c2.argv.includes('-s'), false);
    assert.equal(c2.argv.includes('-C'), false);
    assert.equal(c2.argv.includes('--add-dir'), false);
    assert.equal(c2.argv.includes('-p'), false);
    assert.deepEqual(c2.argv.slice(-2), ['codex-thread-99', '-']);
    assert.match(c2.stdin, /Follow up question/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex-exec enforces non-privilege-escalating per-request overrides and ephemeral isolation', async () => {
  const { CodexExecRuntimeAdapter, resolveCodexExecOverrides } = await import('../src/adapters/runtime/codex-exec.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-ovr-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const rootA = path.join(tmp, 'rootA');
    const rootB = path.join(tmp, 'rootB');
    const subB = path.join(rootB, 'sub');
    const evilSibling = path.join(tmp, 'rootB-evil');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockBin = path.join(tmp, 'mock-codex.mjs');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.mkdirSync(evilSibling, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const oIdx = args.indexOf('-o');
if (oIdx >= 0) fs.writeFileSync(args[oIdx + 1], 'ok');
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv: args, cwd: process.cwd() }) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'ephemeral-th-1' }));
`,
      { mode: 0o755 }
    );

    const agentCfg = {
      name: 'Scoped Worker',
      runtime: 'codex-exec',
      runtime_options: {
        command: mockBin,
        cwd: rootA,
        allowed_cwds: [rootA, rootB],
        sandbox: 'workspace-write',
        timeout_ms: 10_000,
        max_timeout_ms: 25_000,
      },
    };

    assert.throws(
      () => resolveCodexExecOverrides(agentCfg, [{ meta: { runtime_overrides: { sandbox: 'danger-full-access' } } }]),
      /sandbox escalation/
    );
    assert.throws(
      () => resolveCodexExecOverrides(agentCfg, [{ meta: { runtime_overrides: { cwd: evilSibling } } }]),
      /not permitted by allowed_cwds/
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const adapter = new CodexExecRuntimeAdapter();
    const spec = await adapter.buildCommand({
      agentId: 'worker',
      agentCfg,
      prompt: 'hi',
      items: [
        {
          thread_id: 'th-ovr',
          meta: {
            runtime_overrides: {
              sandbox: 'read-only',
              cwd: subB,
              model: 'override-model',
              reasoning_effort: 'xhigh',
              service_tier: 'ultrafast',
              ephemeral: true,
              timeout_ms: 999_999,
            },
          },
        },
      ],
      prevState: {},
    });
    spec.cleanup();

    assert.equal(spec.timeoutMs, 25_000);
    assert.equal(spec.ephemeral, true);
    assert.equal(spec.args[spec.args.indexOf('-s') + 1], 'read-only');
    assert.equal(spec.args[spec.args.indexOf('-C') + 1], fs.realpathSync(subB));
    assert.equal(spec.args[spec.args.indexOf('-m') + 1], 'override-model');
    assert.equal(spec.args.includes('model_reasoning_effort=xhigh'), true);
    assert.equal(spec.args.includes('service_tier="ultrafast"'), true);
    assert.equal(spec.args[spec.args.indexOf('--enable') + 1], 'ultrafast_mode');
    assert.equal(spec.args.includes('--ephemeral'), true);

    const config = {
      state_dir: stateDir,
      defaults: { max_hops: 3 },
      agents: { chief: { name: 'Chief', runtime: 'wait-queue' }, worker: agentCfg },
    };
    await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'worker',
      kind: 'request',
      threadId: 'th-ephem',
      meta: { runtime_overrides: { ephemeral: true, sandbox: 'read-only' } },
      body: 'one-off check',
    });
    const st = store.readListenerState('worker');
    assert.equal(st.session_id, undefined);
    assert.equal(st.thread_sessions, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function pollUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
}

test('daemon watches push queues for peer kind=request, executes codex-exec with send overrides, and auto-replies without looping', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-daemon-peer-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const workDir = path.join(tmp, 'work');
    const cfgPath = path.join(tmp, 'config.json');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockBin = path.join(tmp, 'mock-codex.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const oIdx = args.indexOf('-o');
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(args) + '\\n');
if (oIdx >= 0) fs.writeFileSync(args[oIdx + 1], 'Verified cleanly by codex-exec');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'daemon-codex-1' }));
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          worker: {
            name: 'Codex Worker',
            runtime: 'codex-exec',
            runtime_options: {
              command: mockBin,
              cwd: workDir,
              sandbox: 'read-only',
              auto_reply: true,
              debounce_ms: 20,
            },
          },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    const sendOut = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          cli,
          'send',
          '--config',
          cfgPath,
          '--from',
          'chief',
          '--to',
          'worker',
          '--kind',
          'request',
          '--thread',
          'peer-th-88',
          '--model',
          'send-model',
          '--service-tier',
          'fast',
          '--ephemeral',
          '--timeout-ms',
          '15000',
          '--body',
          'Inspect snapshot',
        ],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout.trim()))
      );
    });
    assert.match(sendOut, /delivered=queued_daemon/);

    const replyItems = await pollUntil(() => (store.peekCount('chief') > 0 ? store.drain('chief') : null));
    assert.equal(replyItems.length, 1);
    assert.equal(replyItems[0].kind, 'reply');
    assert.equal(replyItems[0].sender.id, 'worker');
    assert.equal(replyItems[0].thread_id, 'peer-th-88');
    assert.equal(replyItems[0].hop, 1);
    assert.equal(replyItems[0].content, 'Verified cleanly by codex-exec');

    await new Promise((r) => setTimeout(r, 150));
    const lines = fs.readFileSync(captureLog, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const argv = JSON.parse(lines[0]);
    assert.equal(argv[argv.indexOf('-m') + 1], 'send-model');
    assert.equal(argv.includes('--ephemeral'), true);
    assert.equal(argv.includes('fast_mode'), true);
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PushRuntimeAdapter and daemon auto-reply [PUSH_ERROR] when auto_reply push run fails on peer request', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-push-err-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const workDir = path.join(tmp, 'work');
    const cfgPath = path.join(tmp, 'config.json');
    const mockBin = path.join(tmp, 'fail-codex.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
console.error('simulated codex crash');
process.exit(2);
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          worker: {
            name: 'Codex Worker',
            runtime: 'codex-exec',
            runtime_options: {
              command: mockBin,
              cwd: workDir,
              sandbox: 'read-only',
              auto_reply: true,
              debounce_ms: 20,
            },
          },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'worker', '--kind', 'request', '--thread', 'err-th-1', '--body', 'Trigger failure'],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))
      );
    });

    const errReplies = await pollUntil(() => (store.peekCount('chief') > 0 ? store.drain('chief') : null));
    assert.equal(errReplies.length, 1);
    assert.equal(errReplies[0].kind, 'reply');
    assert.equal(errReplies[0].sender.id, 'worker');
    assert.equal(errReplies[0].thread_id, 'err-th-1');
    assert.equal(errReplies[0].hop, 1);
    assert.match(errReplies[0].content, /^\[PUSH_ERROR agent=worker\] simulated codex crash/);

    const st = store.readListenerState('worker');
    assert.equal(st.consecutive_failures, 1);
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectQuota parses agy JSON, picks newest codex rate_limits by timestamp, and aggregates grok 24h/7d turns', async () => {
  const { collectQuota, formatQuotaHuman } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-quota-'));
  try {
    const mockAgy = path.join(tmp, 'mock-agy.mjs');
    const mockGrok = path.join(tmp, 'mock-grok.mjs');
    const codexHome = path.join(tmp, 'codex-home');
    const grokHome = path.join(tmp, 'grok-home');
    const now = Date.parse('2026-12-15T12:00:00Z');

    fs.writeFileSync(
      mockAgy,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Group A',
          buckets: [
            { id: 'a-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.7532, reset_time: '2026-12-20T00:00:00Z' },
            { id: 'a-5h', name: '5h', window: '5h', remaining_fraction: 0.91, reset_time: '2026-12-15T16:00:00Z' }
          ]
        }
      ]
    }
  }
}));
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      mockGrok,
      `#!/usr/bin/env node
console.log("Error: 'grok usage' can't show your plan's usage here yet. Run /usage inside grok instead.");
`,
      { mode: 0o755 }
    );

    const oldRollout = path.join(codexHome, 'sessions', '9999', '12', '31', 'rollout-zzzz.jsonl');
    const newRollout = path.join(codexHome, 'sessions', '2026', '12', '15', 'rollout-aaaa.jsonl');
    fs.mkdirSync(path.dirname(oldRollout), { recursive: true });
    fs.mkdirSync(path.dirname(newRollout), { recursive: true });
    fs.writeFileSync(
      oldRollout,
      JSON.stringify({
        timestamp: '2026-12-10T10:00:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'pro',
            primary: { used_percent: 40, window_minutes: 10080, resets_at: 1797260000 },
            secondary: null,
            credits: { has_credits: true, unlimited: false, balance: '100.0' },
          },
        },
      }) + '\n'
    );
    fs.writeFileSync(
      newRollout,
      JSON.stringify({
        timestamp: '2026-12-15T11:50:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'pro',
            primary: { used_percent: 12, window_minutes: 10080, resets_at: 1797900000 },
            secondary: { used_percent: 5, window_minutes: 300, resets_at: 1797350000 },
            credits: { has_credits: true, unlimited: false, balance: '123.45' },
          },
        },
      }) + '\n'
    );

    const grokSessionDir = path.join(grokHome, 'sessions', 'proj-1', 'sess-1');
    fs.mkdirSync(grokSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(grokSessionDir, 'usage.json'),
      JSON.stringify({
        sessionId: 'sess-1',
        updatedAt: '2026-12-15T10:00:00Z',
        turns: [
          {
            turnNumber: 1,
            endedAt: '2026-12-01T10:00:00Z',
            totalTokens: 9999,
            modelCalls: 9,
            costUsdTicks: 9000,
            modelUsage: { 'model-old': { totalTokens: 9999, modelCalls: 9 } },
          },
          {
            turnNumber: 2,
            endedAt: '2026-12-12T10:00:00Z',
            totalTokens: 500,
            inputTokens: 400,
            outputTokens: 100,
            modelCalls: 2,
            costUsdTicks: 5000000,
            modelUsage: { 'model-a': { totalTokens: 500, modelCalls: 2 } },
          },
          {
            turnNumber: 3,
            endedAt: '2026-12-15T10:00:00Z',
            totalTokens: 200,
            inputTokens: 150,
            outputTokens: 50,
            modelCalls: 1,
            costUsdTicks: 2000000,
            modelUsage: { 'model-a': { totalTokens: 200, modelCalls: 1 } },
          },
        ],
      })
    );

    const report = await collectQuota({
      agyBin: mockAgy,
      grokBin: mockGrok,
      codexHome,
      grokHome,
      now,
    });

    assert.equal(report.engines.agy.status, 'ok');
    assert.equal(report.engines.agy.groups[0].buckets[0].remaining_percent, 75.3);
    assert.equal(report.engines.agy.groups[0].buckets[0].resets_in_seconds, 388800);
    assert.equal(report.engines.agy.groups[0].buckets[0].window_seconds, 604800);
    assert.equal(report.engines.agy.groups[0].buckets[0].window_remaining_percent, 64.3);
    assert.equal(report.engines.agy.groups[0].buckets[0].pace_ratio, 1.17);
    assert.equal(report.engines.agy.groups[0].buckets[0].reset_passed, false);
    assert.equal(report.engines.agy.groups[0].buckets[1].resets_in_seconds, 14400);
    assert.equal(report.engines.agy.groups[0].buckets[1].window_seconds, 18000);
    assert.equal(report.engines.agy.groups[0].buckets[1].window_remaining_percent, 80);
    assert.equal(report.engines.agy.groups[0].buckets[1].pace_ratio, 1.14);
    assert.equal(report.engines.codex.status, 'ok');
    assert.equal(report.engines.codex.age_seconds, 600);
    assert.equal(report.engines.codex.windows.length, 2);
    assert.equal(report.engines.codex.windows[0].remaining_percent, 88);
    assert.equal(report.engines.codex.windows[0].window_seconds, 604800);
    assert.equal(report.engines.codex.windows[0].resets_in_seconds, 564000);
    assert.equal(report.engines.codex.windows[0].window_remaining_percent, 93.3);
    assert.equal(report.engines.codex.windows[0].pace_ratio, 0.94);
    assert.equal(report.engines.codex.windows[1].remaining_percent, 95);
    assert.equal(report.engines.codex.windows[1].window_seconds, 18000);
    assert.equal(report.engines.codex.windows[1].resets_in_seconds, 14000);
    assert.equal(report.engines.codex.windows[1].window_remaining_percent, 77.8);
    assert.equal(report.engines.codex.windows[1].pace_ratio, 1.22);
    assert.equal(report.engines.codex.credits.balance, '123.45');
    assert.equal(report.engines.grok.status, 'ok');
    assert.equal(report.engines.grok.live_status, 'unsupported');
    assert.equal(report.engines.grok.plan_remaining_available, false);
    assert.equal(report.engines.grok.last_24h.sessions, 1);
    assert.equal(report.engines.grok.last_24h.turns, 1);
    assert.equal(report.engines.grok.last_24h.total_tokens, 200);
    assert.equal(report.engines.grok.last_24h.cost_usd_ticks, 2000000);
    assert.equal(report.engines.grok.last_7d.turns, 2);
    assert.equal(report.engines.grok.last_7d.total_tokens, 700);
    assert.equal(report.engines.grok.last_7d.models['model-a'].model_calls, 3);

    const text = formatQuotaHuman(report);
    assert.match(text, /\[agy\] ok/);
    assert.match(text, /resets_in=4d 12h \(local \d{2}-\d{2} \d{2}:\d{2} \| 2026-12-20T00:00:00Z\), pace=1\.17x/);
    assert.match(text, /\[codex\] ok plan=pro/);
    assert.match(text, /88% remaining \(12% used, resets_in=6d 12h \(local \d{2}-\d{2} \d{2}:\d{2} \| /);
    assert.match(text, /pace=0\.94x/);
    assert.match(text, /\[grok\] ok live=unsupported/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeWindowPacing handles expired resets, missing reset_time, unknown windows, and zero-division guards', async () => {
  const { computeWindowPacing, inferWindowSeconds } = await import('../src/core/quota.mjs');
  const now = Date.parse('2026-12-15T12:00:00Z');

  assert.equal(inferWindowSeconds('5h'), 18000);
  assert.equal(inferWindowSeconds('weekly'), 604800);
  assert.equal(inferWindowSeconds('daily'), 86400);
  assert.equal(inferWindowSeconds('mystery'), null);

  // Expired reset -> window_remaining_percent = 0, pace_ratio = null (no division by zero)
  assert.deepEqual(
    computeWindowPacing({ remainingPercent: 50, resetMs: now - 10_000, windowSeconds: 18000, now }),
    { resets_in_seconds: 0, window_seconds: 18000, window_remaining_percent: 0, pace_ratio: null, reset_passed: true }
  );

  // Sub-0.05% remaining time rounds window_remaining_percent to 0 -> pace_ratio = null
  assert.deepEqual(
    computeWindowPacing({ remainingPercent: 50, resetMs: now + 1000, windowSeconds: 604800, now }),
    { resets_in_seconds: 1, window_seconds: 604800, window_remaining_percent: 0, pace_ratio: null, reset_passed: false }
  );

  // Missing reset_time -> null pacing fields
  assert.deepEqual(
    computeWindowPacing({ remainingPercent: 100, resetMs: NaN, windowSeconds: 18000, now }),
    { resets_in_seconds: null, window_seconds: 18000, window_remaining_percent: null, pace_ratio: null, reset_passed: false }
  );

  // Unknown window duration -> null window_seconds, window_remaining_percent, pace_ratio
  assert.deepEqual(
    computeWindowPacing({ remainingPercent: 80, resetMs: now + 3600_000, windowSeconds: null, now }),
    { resets_in_seconds: 3600, window_seconds: null, window_remaining_percent: null, pace_ratio: null, reset_passed: false }
  );
});

test('collectQuota handles missing binaries/telemetry gracefully and captures grok live_plan JSON when available', async () => {
  const { collectQuota } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-quota-miss-'));
  try {
    const mockGrokLive = path.join(tmp, 'mock-grok-live.mjs');
    fs.writeFileSync(
      mockGrokLive,
      `#!/usr/bin/env node
console.log(JSON.stringify({ remaining_percent: 64.5, window: 'weekly' }));
`,
      { mode: 0o755 }
    );

    const report = await collectQuota({
      agyBin: path.join(tmp, 'no-such-agy'),
      grokBin: mockGrokLive,
      codexHome: path.join(tmp, 'empty-codex'),
      grokHome: path.join(tmp, 'empty-grok'),
    });

    assert.equal(report.engines.agy.status, 'unavailable');
    assert.equal(report.engines.codex.status, 'unavailable');
    assert.equal(report.engines.grok.status, 'ok');
    assert.equal(report.engines.grok.live_status, 'ok');
    assert.equal(report.engines.grok.plan_remaining_available, true);
    assert.equal(report.engines.grok.live_plan.remaining_percent, 64.5);

    await assert.rejects(() => collectQuota({ engines: 'invalid_engine' }), /unknown quota engine/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI agent-relay quota --json and usage alias work end-to-end with --engine', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-quota-cli-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const codexHome = path.join(tmp, 'codex-home');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/usr/bin/env node
console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }));
`,
      { mode: 0o755 }
    );
    const rollout = path.join(codexHome, 'sessions', '2026', '12', '15', 'rollout-1.jsonl');
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(
      rollout,
      JSON.stringify({
        timestamp: '2026-12-15T12:00:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: { plan_type: 'pro', primary: { used_percent: 25, window_minutes: 10080, resets_at: 1797900000 } },
        },
      }) + '\n'
    );

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}`, CODEX_HOME: codexHome };
    const jsonOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'quota', '--json', '--engine', 'agy,codex'], { encoding: 'utf8', env })
    );
    assert.equal(jsonOut.engines.agy.status, 'ok');
    assert.equal(jsonOut.engines.codex.windows[0].remaining_percent, 75);
    assert.equal(jsonOut.engines.grok, undefined);

    const textOut = execFileSync(process.execPath, [cli, 'usage', '--engine', 'codex'], { encoding: 'utf8', env });
    assert.match(textOut, /75% remaining/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('grok-cli defaults to --no-memory without -c, extracts result/session_id/is_error, and resumes by thread_id', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-grok-thread-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const workDir = path.join(tmp, 'work');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockBin = path.join(tmp, 'mock-grok.mjs');
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const pf = argv[argv.indexOf('--prompt-file') + 1];
const promptText = fs.readFileSync(pf, 'utf8');
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv, promptText }) + '\\n');
if (promptText.includes('TRIGGER_IS_ERROR')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'quota limit reached', session_id: 'grok-sess-err' }));
} else {
  const isResume = argv.includes('-r');
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    text: isResume ? 'Resumed grok reply' : 'Initial grok reply',
    result: isResume ? 'Resumed grok reply' : 'Initial grok reply',
    session_id: 'grok-sess-55',
    sessionId: 'grok-sess-55'
  }));
}
`,
      { mode: 0o755 }
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const adapter = getRuntimeAdapter('grok-cli');
    const agentCfg = {
      name: 'Grok Thread Worker',
      runtime: 'grok-cli',
      runtime_options: {
        command: mockBin,
        cwd: workDir,
        sandbox: 'enabled',
        model: 'grok-default',
        reasoning_effort: 'high',
        auto_reply: true,
      },
    };

    const replies = [];
    const env1 = createEnvelope({
      channel: 'peer:chief->grok-worker',
      source_type: 'agent',
      sender: { id: 'chief', name: 'Chief', role: 'agent' },
      target: 'grok-worker',
      kind: 'request',
      thread_id: 'grok-th-1',
      content: 'First grok task',
    });
    await adapter.deliver('grok-worker', agentCfg, env1, store, {
      awaitCompletion: true,
      onReply: async (p) => replies.push(p.replyText),
    });
    assert.equal(replies[0], 'Initial grok reply');
    assert.equal(store.readListenerState('grok-worker').thread_sessions['grok-th-1'].session_id, 'grok-sess-55');

    const env2 = createEnvelope({
      channel: 'peer:chief->grok-worker',
      source_type: 'agent',
      sender: { id: 'chief', name: 'Chief', role: 'agent' },
      target: 'grok-worker',
      kind: 'request',
      thread_id: 'grok-th-1',
      content: 'Follow up grok task',
    });
    await adapter.deliver('grok-worker', agentCfg, env2, store, {
      awaitCompletion: true,
      onReply: async (p) => replies.push(p.replyText),
    });
    assert.equal(replies[1], 'Resumed grok reply');

    const captures = fs.readFileSync(captureLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(captures[0].argv.includes('-p'), false);
    assert.equal(captures[0].argv.includes('--single'), false);
    assert.equal(captures[0].argv.includes('-c'), false);
    assert.equal(captures[0].argv.includes('-r'), false);
    assert.equal(captures[0].argv.includes('--no-memory'), true);
    assert.equal(captures[0].argv[captures[0].argv.indexOf('--output-format') + 1], 'json');
    assert.equal(captures[0].argv[captures[0].argv.indexOf('-m') + 1], 'grok-default');
    assert.equal(captures[0].argv[captures[0].argv.indexOf('--reasoning-effort') + 1], 'high');
    assert.equal(captures[1].argv[captures[1].argv.indexOf('-r') + 1], 'grok-sess-55');
    assert.equal(captures[1].argv.includes('-c'), false);

    const errEnv = createEnvelope({
      channel: 'peer:chief->grok-worker',
      source_type: 'agent',
      sender: { id: 'chief', name: 'Chief', role: 'agent' },
      target: 'grok-worker',
      kind: 'request',
      thread_id: 'grok-th-err',
      content: 'TRIGGER_IS_ERROR',
    });
    await assert.rejects(
      () => adapter.deliver('grok-worker', agentCfg, errEnv, store, { awaitCompletion: true }),
      /quota limit reached/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('grok-cli enforces non-privilege-escalating overrides and ephemeral stateless isolation', async () => {
  const { GrokCliRuntimeAdapter, resolveGrokCliOverrides } = await import('../src/adapters/runtime/grok-cli.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-grok-ovr-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const rootA = path.join(tmp, 'rootA');
    const rootB = path.join(tmp, 'rootB');
    const subB = path.join(rootB, 'sub');
    const evilSibling = path.join(tmp, 'rootB-evil');
    const mockBin = path.join(tmp, 'mock-grok.mjs');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.mkdirSync(evilSibling, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'clean grok answer', session_id: 'ephem-grok-1' }));
`,
      { mode: 0o755 }
    );

    const scopedCfg = {
      name: 'Scoped Grok',
      runtime: 'grok-cli',
      runtime_options: {
        command: mockBin,
        cwd: rootA,
        allowed_cwds: [rootA, rootB],
        sandbox: 'enabled',
        no_memory: false,
        continue: true,
        timeout_ms: 10_000,
        max_timeout_ms: 25_000,
      },
    };

    assert.throws(
      () => resolveGrokCliOverrides(scopedCfg, [{ meta: { runtime_overrides: { sandbox: 'disabled' } } }]),
      /sandbox escalation/
    );
    assert.throws(
      () => resolveGrokCliOverrides(scopedCfg, [{ meta: { runtime_overrides: { cwd: evilSibling } } }]),
      /not permitted by allowed_cwds/
    );

    const downgradeCfg = {
      ...scopedCfg,
      runtime_options: { ...scopedCfg.runtime_options, sandbox: 'disabled' },
    };
    const adapter = new GrokCliRuntimeAdapter();
    const spec = await adapter.buildCommand({
      agentId: 'grok-worker',
      agentCfg: downgradeCfg,
      prompt: 'hi',
      items: [
        {
          thread_id: 'th-ovr',
          meta: {
            runtime_overrides: {
              sandbox: 'enabled',
              cwd: subB,
              model: 'grok-fast',
              reasoning_effort: 'xhigh',
              worktree: true,
              ephemeral: true,
              timeout_ms: 999_999,
            },
          },
        },
      ],
      prevState: {},
    });
    spec.cleanup();

    assert.equal(spec.timeoutMs, 25_000);
    assert.equal(spec.ephemeral, true);
    assert.equal(spec.args.includes('--no-memory'), true);
    assert.equal(spec.args.includes('-c'), false);
    assert.equal(spec.args.includes('-r'), false);
    assert.equal(spec.args[spec.args.indexOf('--sandbox') + 1], 'enabled');
    assert.equal(spec.args[spec.args.indexOf('--cwd') + 1], fs.realpathSync(subB));
    assert.equal(spec.args[spec.args.indexOf('-m') + 1], 'grok-fast');
    assert.equal(spec.args[spec.args.indexOf('--reasoning-effort') + 1], 'xhigh');
    assert.equal(spec.args.includes('--worktree'), true);

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    const config = {
      state_dir: stateDir,
      defaults: { max_hops: 3 },
      agents: { chief: { name: 'Chief', runtime: 'wait-queue' }, worker: downgradeCfg },
    };
    await sendPeerMessage({
      config,
      store,
      fromAgent: 'chief',
      toAgent: 'worker',
      kind: 'request',
      threadId: 'th-ephem-grok',
      meta: { runtime_overrides: { ephemeral: true, sandbox: 'enabled' } },
      body: 'stateless check',
    });
    const st = store.readListenerState('worker');
    assert.equal(st.session_id, undefined);
    assert.equal(st.thread_sessions, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon dispatches peer request to grok-cli, extracts clean JSON result text, auto-replies, and doctor checks grok binary', async () => {
  const { runDoctor } = await import('../src/core/doctor.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-grok-daemon-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const workDir = path.join(tmp, 'work');
    const cfgPath = path.join(tmp, 'config.json');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockBin = path.join(tmp, 'mock-grok.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Extracted clean Grok body only',
  session_id: 'daemon-grok-1'
}));
`,
      { mode: 0o755 }
    );

    const cfgObj = {
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      defaults: { max_hops: 3 },
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        grok_worker: {
          name: 'Grok Worker',
          runtime: 'grok-cli',
          runtime_options: {
            command: mockBin,
            cwd: workDir,
            sandbox: 'enabled',
            auto_reply: true,
            debounce_ms: 20,
          },
        },
        missing_grok: {
          name: 'Missing Grok',
          runtime: 'grok-cli',
          runtime_options: {
            command: path.join(tmp, 'missing-grok-bin'),
          },
        },
      },
      channels: { discord: { enabled: false, bindings: [] } },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj));

    const doc = await runDoctor({ config: cfgObj, configPath: cfgPath, repoRoot: path.resolve('.') });
    assert.equal(doc.checks.find((c) => c.id === 'runtime.agent.grok_worker').status, 'ok');
    assert.equal(doc.checks.find((c) => c.id === 'runtime.agent.missing_grok').status, 'fail');

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    const sendOut = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          cli,
          'send',
          '--config',
          cfgPath,
          '--from',
          'chief',
          '--to',
          'grok_worker',
          '--kind',
          'request',
          '--thread',
          'grok-daemon-th-1',
          '--model',
          'grok-override-model',
          '--reasoning-effort',
          'xhigh',
          '--ephemeral',
          '--body',
          'Review layout',
        ],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout.trim()))
      );
    });
    assert.match(sendOut, /delivered=queued_daemon/);

    const replyItems = await pollUntil(() => (store.peekCount('chief') > 0 ? store.drain('chief') : null));
    assert.equal(replyItems.length, 1);
    assert.equal(replyItems[0].kind, 'reply');
    assert.equal(replyItems[0].sender.id, 'grok_worker');
    assert.equal(replyItems[0].thread_id, 'grok-daemon-th-1');
    assert.equal(replyItems[0].hop, 1);
    assert.equal(replyItems[0].content, 'Extracted clean Grok body only');

    await new Promise((r) => setTimeout(r, 150));
    const lines = fs.readFileSync(captureLog, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const argv = JSON.parse(lines[0]);
    assert.equal(argv[argv.indexOf('-m') + 1], 'grok-override-model');
    assert.equal(argv[argv.indexOf('--reasoning-effort') + 1], 'xhigh');
    assert.equal(argv.includes('--no-memory'), true);
    assert.equal(argv.includes('-c'), false);
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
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

test('doctor exits cleanly for local-bus-only configs without ffmpeg/daemon, and enforces fail when Discord voice lacks ffmpeg', async () => {
  const { runDoctor } = await import('../src/core/doctor.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-doc-local-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const skillDir = path.join(tmp, 'skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# stub\n');

    // Local-bus-only setup with legacy voice.enabled: true and missing ffmpeg/daemon
    const localCfg = {
      schema_version: 1,
      state_dir: stateDir,
      attachment_dir: path.join(tmp, 'att'),
      agents: { chief: { name: 'Chief', runtime: 'wait-queue' } },
      users: {},
      channels: { discord: { enabled: false, bindings: [] } },
      watchdog: { enabled: false },
      voice: { enabled: true, mode: 'free' },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(localCfg));

    const localDoc = await runDoctor({
      config: localCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(localDoc.ok, true);
    assert.equal(localDoc.checks.find((c) => c.id === 'daemon.status').status, 'ok');
    assert.match(localDoc.checks.find((c) => c.id === 'daemon.status').detail, /not required/);
    assert.equal(localDoc.checks.find((c) => c.id === 'voice.binaries').status, 'warn');

    // Discord enabled + voice enabled without ffmpeg must hard-fail
    const discordCfg = {
      ...localCfg,
      channels: { discord: { enabled: true, bindings: [] } },
    };
    const discordDoc = await runDoctor({
      config: discordCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(discordDoc.ok, false);
    assert.equal(discordDoc.checks.find((c) => c.id === 'daemon.status').status, 'warn');
    assert.equal(discordDoc.checks.find((c) => c.id === 'voice.binaries').status, 'fail');

    // Local push agent requires daemon so offline daemon warns
    const pushCfg = {
      ...localCfg,
      agents: {
        chief: { name: 'Chief', runtime: 'wait-queue' },
        worker: { name: 'Worker', runtime: 'codex-exec', runtime_options: { command: 'codex' } },
      },
      voice: { enabled: false },
    };
    const pushDoc = await runDoctor({
      config: pushCfg,
      configPath: cfgPath,
      repoRoot: path.resolve('.'),
      skillCandidates: [skillDir],
      commandExistsFn: () => false,
    });
    assert.equal(pushDoc.checks.find((c) => c.id === 'daemon.status').status, 'warn');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI register --link and --conversation-id persist optional session links and surface cleanly in directory', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-link-'));
  const cfgPath = path.join(tmp, 'config.json');
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-relay.mjs');
  try {
    execFileSync(process.execPath, [cli, 'init', '--empty', '--config', cfgPath], { encoding: 'utf8' });

    // Agent A: explicit custom deep link via --link
    const outA = execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-a', '--name', 'Lead A', '--project', 'app-a', '--link', 'vscode://workspace/session-1'],
      { encoding: 'utf8' }
    );
    assert.match(outA, /link=vscode:\/\/workspace\/session-1/);

    // Re-registering without --link preserves existing link
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-a', '--scope', 'Updated scope'],
      { encoding: 'utf8' }
    );

    // Agent B: --conversation-id auto-normalizes conversation:// link
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-b', '--name', 'Lead B', '--project', 'app-b', '--conversation-id', 'conv-uuid-42'],
      { encoding: 'utf8' }
    );

    // Agent C: no link registered
    execFileSync(
      process.execPath,
      [cli, 'register', '--config', cfgPath, '--id', 'lead-c', '--name', 'Lead C', '--project', 'app-c'],
      { encoding: 'utf8' }
    );

    // Agent D: manual config entry with only conversation_id
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    rawCfg.agents['lead-d'] = { name: 'Lead D', runtime: 'wait-queue', conversation_id: 'manual-uuid-99' };
    fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

    const textAll = execFileSync(process.execPath, [cli, 'directory', '--config', cfgPath], { encoding: 'utf8' });
    assert.match(textAll, /lead-a \(Lead A\).*\| link=vscode:\/\/workspace\/session-1/);
    assert.match(textAll, /lead-b \(Lead B\).*\| link=conversation:\/\/conv-uuid-42/);
    assert.match(textAll, /lead-d \(Lead D\).*\| link=conversation:\/\/manual-uuid-99/);
    const lineC = textAll.split('\n').find((l) => l.includes('lead-c'));
    assert.equal(lineC.includes('link='), false);

    // Querying by conversation_id returns matching agent
    const qJson = JSON.parse(execFileSync(process.execPath, [cli, 'directory', 'conv-uuid-42', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(qJson.agents.length, 1);
    assert.equal(qJson.agents[0].id, 'lead-b');
    assert.equal(qJson.agents[0].conversation_id, 'conv-uuid-42');
    assert.equal(qJson.agents[0].link, 'conversation://conv-uuid-42');

    // Agent C omits link and conversation_id completely
    const allJson = JSON.parse(execFileSync(process.execPath, [cli, 'directory', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    const rowC = allJson.agents.find((a) => a.id === 'lead-c');
    assert.equal('link' in rowC, false);
    assert.equal('conversation_id' in rowC, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectQuota loads external grok cache_file, computes window pacing from period_start/reset_time, and flags stale caches', async () => {
  const { collectQuota, formatQuotaHuman } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-quota-cache-'));
  try {
    const cachePath = path.join(tmp, 'grok-cache.json');
    const mockGrok = path.join(tmp, 'mock-grok.mjs');
    fs.writeFileSync(
      mockGrok,
      `#!/usr/bin/env node
console.log("Error: 'grok usage' can't show your plan's usage here yet. Run /usage inside grok instead.");
`,
      { mode: 0o755 }
    );

    // Week window: period_start Dec 9 12:00Z -> reset_time Dec 16 12:00Z (604800s).
    // At now = Dec 15 12:00Z, 86400s remain (14.3% window_remaining), remaining_percent = 91.53 -> pace = 6.4.
    const now = Date.parse('2026-12-15T12:00:00Z');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        schema_version: 1,
        observed_at: '2026-12-15T10:00:00Z',
        plan_type: 'ultra',
        windows: [
          {
            id: 'weekly',
            remaining_percent: 91.53,
            period_start: '2026-12-09T12:00:00Z',
            reset_time: '2026-12-16T12:00:00Z',
            by_product: { 'web-chat': 4.5, 'cli-build': 3.4 },
          },
        ],
      })
    );

    const fresh = await collectQuota({
      engines: ['grok'],
      grokBin: mockGrok,
      grokHome: path.join(tmp, 'no-grok-home'),
      cacheFiles: { grok: cachePath },
      cacheMaxAgeSeconds: 21_600,
      now,
    });
    const g = fresh.engines.grok;
    assert.equal(g.status, 'ok');
    assert.equal(g.source, 'cache:file');
    assert.equal(g.plan_remaining_available, true);
    assert.equal(g.plan_source, 'cache_file');
    assert.equal(g.plan_type, 'ultra');
    assert.equal(g.plan_age_seconds, 7200);
    assert.equal(g.stale, false);
    assert.equal(g.windows[0].remaining_percent, 91.53);
    assert.equal(g.windows[0].used_percent, 8.47);
    assert.equal(g.windows[0].window_seconds, 604800);
    assert.equal(g.windows[0].resets_in_seconds, 86400);
    assert.equal(g.windows[0].window_remaining_percent, 14.3);
    assert.equal(g.windows[0].pace_ratio, 6.4);
    assert.deepEqual(g.windows[0].by_product, { 'web-chat': 4.5, 'cli-build': 3.4 });

    const human = formatQuotaHuman(fresh);
    assert.match(human, /\[grok\] ok live=unsupported plan_remaining_available=true plan=ultra plan_observed=2h ago/);
    assert.match(human, /91\.53% remaining \(8\.47% used, resets_in=1d/);
    assert.match(human, /by_product: web-chat=4\.5%, cli-build=3\.4%/);

    // Age exceeded -> stale: true, stale_reason: 'age_exceeded'
    const aged = await collectQuota({
      engines: ['grok'],
      grokBin: mockGrok,
      grokHome: path.join(tmp, 'no-grok-home'),
      cacheFiles: { grok: cachePath },
      cacheMaxAgeSeconds: 3600,
      now,
    });
    assert.equal(aged.engines.grok.stale, true);
    assert.equal(aged.engines.grok.stale_reason, 'age_exceeded');
    assert.match(formatQuotaHuman(aged), /\[STALE: age_exceeded\]/);

    // Reset passed -> stale: true, stale_reason: 'reset_passed'
    const passed = await collectQuota({
      engines: ['grok'],
      grokBin: mockGrok,
      grokHome: path.join(tmp, 'no-grok-home'),
      cacheFiles: { grok: cachePath },
      cacheMaxAgeSeconds: 999_999,
      now: Date.parse('2026-12-16T13:00:00Z'),
    });
    assert.equal(passed.engines.grok.stale, true);
    assert.equal(passed.engines.grok.stale_reason, 'reset_passed');
    assert.equal(passed.engines.grok.windows[0].pace_ratio, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI agent-relay quota --config reads quota.cache_files for grok and generic fallback engines', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-quota-cfg-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgPath = path.join(tmp, 'config.json');
    const grokCache = path.join(tmp, 'grok-cache.json');
    const codexCache = path.join(tmp, 'codex-cache.json');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'grok'),
      `#!/usr/bin/env node
console.log("Error: 'grok usage' can't show your plan's usage here yet. Run /usage inside grok instead.");
`,
      { mode: 0o755 }
    );

    const nowIso = new Date().toISOString();
    const futureReset = new Date(Date.now() + 86_400_000).toISOString();
    fs.writeFileSync(
      grokCache,
      JSON.stringify({
        schema_version: 1,
        observed_at: nowIso,
        plan_type: 'ultra',
        windows: [{ id: 'weekly', remaining_percent: 82.5, reset_time: futureReset }],
      })
    );
    fs.writeFileSync(
      codexCache,
      JSON.stringify({
        schema_version: 1,
        observed_at: nowIso,
        plan_type: 'pro',
        windows: [{ id: 'primary', window_minutes: 10080, remaining_percent: 90, reset_time: futureReset }],
      })
    );
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema_version: 1,
        state_dir: path.join(tmp, 'state'),
        agents: {},
        quota: {
          cache_max_age_seconds: 86400,
          cache_files: {
            grok: grokCache,
            codex: codexCache,
          },
        },
      })
    );

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH || ''}`,
      CODEX_HOME: path.join(tmp, 'empty-codex'),
      GROK_HOME: path.join(tmp, 'empty-grok'),
    };
    const out = JSON.parse(
      execFileSync(process.execPath, [cli, 'quota', '--json', '--engine', 'codex,grok', '--config', cfgPath], {
        encoding: 'utf8',
        env,
      })
    );
    assert.equal(out.engines.grok.status, 'ok');
    assert.equal(out.engines.grok.plan_source, 'cache_file');
    assert.equal(out.engines.grok.windows[0].remaining_percent, 82.5);
    assert.equal(out.engines.codex.status, 'ok');
    assert.equal(out.engines.codex.source, 'cache:file');
    assert.equal(out.engines.codex.windows[0].remaining_percent, 90);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PushRuntimeAdapter and daemon [PUSH_ERROR] include compact timeout diagnostics (elapsed, session, git, agent_message) within 600 chars', async () => {
  const { execFileSync: runSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-timeout-diag-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const repoDir = path.join(tmp, 'repo');
    const cfgPath = path.join(tmp, 'config.json');
    const mockBin = path.join(tmp, 'slow-codex.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');
    fs.mkdirSync(repoDir, { recursive: true });
    runSync('git', ['init', '-q'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'blueprint.md'), '# partial blueprint\n');
    fs.writeFileSync(path.join(repoDir, 'arch-data.json'), '{"ok":true}\n');

    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-timeout-99' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Generated blueprint.md and arch-data.json, starting final synthesis.' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Formatting final architectural summary table now.' } }));
setTimeout(() => {}, 10000);
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          worker: {
            name: 'Slow Codex',
            runtime: 'codex-exec',
            runtime_options: {
              command: mockBin,
              cwd: repoDir,
              sandbox: 'read-only',
              timeout_ms: 1000,
              auto_reply: true,
              debounce_ms: 10,
            },
          },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'worker', '--kind', 'request', '--thread', 'diag-th-1', '--body', 'Run inventory'],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))
      );
    });

    const errReplies = await pollUntil(() => (store.peekCount('chief') > 0 ? store.drain('chief') : null));
    assert.equal(errReplies.length, 1);
    const msg = errReplies[0].content;
    assert.ok(msg.length <= 600, `expected <= 600 chars, got ${msg.length}: ${msg}`);
    assert.match(msg, /^\[PUSH_ERROR agent=worker\] timeout\(1000ms\)/);
    assert.match(msg, /elapsed=\d+ms/);
    assert.match(msg, /session=th-timeout-99/);
    assert.match(msg, /git=2 changed/);
    assert.match(msg, /Generated blueprint\.md/);
    assert.match(msg, /Formatting final architectural summary table now\./);

    const st = store.readListenerState('worker');
    assert.equal(st.last_error, 'timeout(1000ms)');
    assert.equal(st.consecutive_failures, 1);

    const { buildPushDiagnostics, formatPushErrorBody } = await import('../src/adapters/runtime/push-runner.mjs');
    const hugeBody = formatPushErrorBody(
      'worker',
      'timeout(600000ms)',
      `elapsed=600001ms session=sess-huge\nlast_msg: ${'x'.repeat(900)}`
    );
    assert.ok(hugeBody.length <= 600, `expected <= 600 chars, got ${hugeBody.length}`);
    assert.match(hugeBody, /elapsed=600001ms/);

    const nonJsonDiag = await buildPushDiagnostics({
      durationMs: 1200,
      timedOut: false,
      code: 2,
      parsed: {
        sessionId: 'agy-sess-7',
        agentMessages: ['primary crash line'],
        nonJsonLines: ['step 3 scanning dependencies', 'network ETIMEDOUT'],
        lastEvent: '',
      },
      stderr: 'primary crash line\nstack frame 1',
      cwd: tmp,
      primaryError: 'primary crash line',
    });
    assert.match(nonJsonDiag, /elapsed=1200ms exit=2 session=agy-sess-7/);
    assert.match(nonJsonDiag, /tail:.*stack frame 1.*network ETIMEDOUT/);
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('send repeatable --add-dir passes through to codex-exec and grok-cli strictly inside allowed_cwds and adjusts codex resume', async () => {
  const { CodexExecRuntimeAdapter, resolveCodexExecOverrides } = await import('../src/adapters/runtime/codex-exec.mjs');
  const { GrokCliRuntimeAdapter, resolveGrokCliOverrides } = await import('../src/adapters/runtime/grok-cli.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-add-dir-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const repoDir = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const scratchA = path.join(scratchRoot, 'run-1', 'sub');
    const scratchB = path.join(scratchRoot, 'run-2');
    const evilSibling = path.join(tmp, 'scratch-evil');
    const symlinkEscape = path.join(repoDir, 'escape-link');
    const cfgPath = path.join(tmp, 'config.json');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockCodex = path.join(tmp, 'mock-codex.mjs');
    const mockGrok = path.join(tmp, 'mock-grok.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');

    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(scratchRoot, { recursive: true });
    fs.mkdirSync(scratchB, { recursive: true });
    fs.mkdirSync(evilSibling, { recursive: true });
    fs.symlinkSync(evilSibling, symlinkEscape);

    fs.writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const oIdx = argv.indexOf('-o');
if (oIdx >= 0) fs.writeFileSync(argv[oIdx + 1], 'codex ok');
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ bin: 'codex', argv }) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cdx-sess-1' }));
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      mockGrok,
      `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ bin: 'grok', argv }) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'grok ok', session_id: 'grok-sess-1' }));
`,
      { mode: 0o755 }
    );

    const codexCfg = {
      name: 'Codex AddDir',
      runtime: 'codex-exec',
      runtime_options: {
        command: mockCodex,
        cwd: repoDir,
        allowed_cwds: [repoDir, scratchRoot],
        sandbox: 'workspace-write',
        auto_reply: true,
        debounce_ms: 10,
      },
    };
    const grokCfg = {
      name: 'Grok AddDir',
      runtime: 'grok-cli',
      runtime_options: {
        command: mockGrok,
        cwd: repoDir,
        allowed_cwds: [repoDir, scratchRoot],
        sandbox: 'enabled',
        auto_reply: true,
        debounce_ms: 10,
      },
    };

    assert.throws(
      () => resolveCodexExecOverrides(codexCfg, [{ meta: { runtime_overrides: { add_dirs: [evilSibling] } } }]),
      /add_dir .*not permitted by allowed_cwds/
    );
    assert.throws(
      () => resolveGrokCliOverrides(grokCfg, [{ meta: { runtime_overrides: { add_dirs: [evilSibling] } } }]),
      /add_dir .*not permitted by allowed_cwds/
    );
    assert.throws(
      () => resolveCodexExecOverrides(codexCfg, [{ meta: { runtime_overrides: { add_dirs: [symlinkEscape] } } }]),
      /add_dir .*not permitted by allowed_cwds/
    );
    assert.throws(
      () => resolveGrokCliOverrides(grokCfg, [{ meta: { runtime_overrides: { add_dirs: [symlinkEscape] } } }]),
      /add_dir .*not permitted by allowed_cwds/
    );
    assert.throws(
      () => resolveCodexExecOverrides(codexCfg, [{ meta: { runtime_overrides: { add_dirs: [''] } } }]),
      /empty add_dir/
    );

    const codexAdapter = new CodexExecRuntimeAdapter();
    const specNewDir = await codexAdapter.buildCommand({
      agentId: 'codex-worker',
      agentCfg: codexCfg,
      prompt: 'hi',
      items: [{ thread_id: 'th-1', meta: { runtime_overrides: { add_dirs: [scratchB] } } }],
      prevState: {
        thread_sessions: {
          'th-1': { session_id: 'old-sess', cwd: fs.realpathSync(repoDir), sandbox: 'workspace-write', add_dirs: [] },
        },
      },
    });
    specNewDir.cleanup();
    assert.equal(specNewDir.args[0], 'exec');
    assert.notEqual(specNewDir.args[1], 'resume');
    assert.ok(specNewDir.args.includes(fs.realpathSync(scratchB)));

    const grokAdapter = new GrokCliRuntimeAdapter();
    const grokResumeSpec = await grokAdapter.buildCommand({
      agentId: 'grok-worker',
      agentCfg: grokCfg,
      prompt: 'hi',
      items: [{ thread_id: 'th-g', meta: { runtime_overrides: { add_dirs: [scratchA, scratchB] } } }],
      prevState: {
        thread_sessions: {
          'th-g': { session_id: 'grok-old', cwd: fs.realpathSync(repoDir), sandbox: 'enabled' },
        },
      },
    });
    grokResumeSpec.cleanup();
    assert.equal(grokResumeSpec.args[grokResumeSpec.args.indexOf('-r') + 1], 'grok-old');
    const grokAddVals = grokResumeSpec.args.flatMap((v, idx, arr) => (v === '--add-dir' ? [arr[idx + 1]] : []));
    assert.deepEqual(grokAddVals, [
      path.join(fs.realpathSync(scratchRoot), 'run-1', 'sub'),
      fs.realpathSync(scratchB),
    ]);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          'codex-worker': codexCfg,
          'grok-worker': grokCfg,
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    for (const target of ['codex-worker', 'grok-worker']) {
      await new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [
            cli,
            'send',
            '--config',
            cfgPath,
            '--from',
            'chief',
            '--to',
            target,
            '--kind',
            'request',
            '--thread',
            `adddir-${target}`,
            '--add-dir',
            scratchA,
            '--add-dir',
            scratchB,
            '--body',
            'Write scratch artifacts',
          ],
          { encoding: 'utf8' },
          (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))
        );
      });
    }

    const replies = await pollUntil(() => {
      const drained = store.peekCount('chief') >= 2 ? store.drain('chief') : null;
      return drained && drained.length >= 2 ? drained : null;
    });
    assert.equal(replies.length, 2);

    const captured = fs.readFileSync(captureLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const expectedA = path.join(fs.realpathSync(scratchRoot), 'run-1', 'sub');
    const expectedB = fs.realpathSync(scratchB);
    for (const row of captured) {
      const addDirs = row.argv.flatMap((v, i, arr) => (v === '--add-dir' ? [arr[i + 1]] : []));
      assert.deepEqual(addDirs, [expectedA, expectedB]);
    }
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy-cli enforces allowed_cwds and non-escalating overrides for --cwd/--add-dir and resets stale resume on cwd switch', async () => {
  const { AgyCliRuntimeAdapter, resolveAgyCliOverrides } = await import('../src/adapters/runtime/agy-cli.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-agy-ovr-'));
  let daemonChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const rootA = path.join(tmp, 'rootA');
    const rootB = path.join(tmp, 'rootB');
    const scratchDir = path.join(tmp, 'scratch', 'out');
    const evilSibling = path.join(tmp, 'rootB-evil');
    const symlinkEscape = path.join(rootA, 'escape-link');
    const cfgPath = path.join(tmp, 'config.json');
    const captureLog = path.join(tmp, 'captures.jsonl');
    const mockAgy = path.join(tmp, 'mock-agy.mjs');
    const cli = path.resolve('bin/agent-relay.mjs');

    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scratch'), { recursive: true });
    fs.mkdirSync(evilSibling, { recursive: true });
    fs.symlinkSync(evilSibling, symlinkEscape);

    fs.writeFileSync(
      mockAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
console.log(JSON.stringify({ session_id: 'agy-sess-new', result: 'agy review complete' }));
`,
      { mode: 0o755 }
    );

    const sandboxedCfg = {
      name: 'Scoped Agy',
      runtime: 'agy-cli',
      runtime_options: {
        command: mockAgy,
        cwd: rootA,
        allowed_cwds: [rootA, rootB, path.join(tmp, 'scratch')],
        sandbox: true,
        output_format: 'json',
        auto_reply: true,
        debounce_ms: 10,
      },
    };

    assert.throws(
      () => resolveAgyCliOverrides(sandboxedCfg, [{ meta: { runtime_overrides: { sandbox: 'false' } } }]),
      /sandbox escalation/
    );
    assert.throws(
      () => resolveAgyCliOverrides(sandboxedCfg, [{ meta: { runtime_overrides: { cwd: evilSibling } } }]),
      /cwd .*not permitted by allowed_cwds/
    );
    assert.throws(
      () => resolveAgyCliOverrides(sandboxedCfg, [{ meta: { runtime_overrides: { add_dirs: [symlinkEscape] } } }]),
      /add_dir .*not permitted by allowed_cwds/
    );

    const adapter = new AgyCliRuntimeAdapter();
    const specSwitch = await adapter.buildCommand({
      agentId: 'agy-worker',
      agentCfg: sandboxedCfg,
      prompt: 'Second review in rootB',
      items: [
        {
          meta: {
            runtime_overrides: {
              cwd: rootB,
              add_dirs: [scratchDir],
              model: 'alt-model',
              reasoning_effort: 'max',
            },
          },
        },
      ],
      prevState: {
        runs_total: 1,
        last_exit_code: 0,
        session_id: 'agy-sess-rootA',
        session_cwd: fs.realpathSync(rootA),
      },
    });
    assert.equal(specSwitch.cwd, fs.realpathSync(rootB));
    assert.equal(specSwitch.args.includes('-r'), false);
    assert.equal(specSwitch.args.includes('-c'), false);
    assert.equal(specSwitch.args[specSwitch.args.indexOf('--model') + 1], 'alt-model');
    assert.equal(specSwitch.args[specSwitch.args.indexOf('--effort') + 1], 'max');
    assert.equal(specSwitch.args[specSwitch.args.indexOf('--add-dir') + 1], path.join(fs.realpathSync(tmp), 'scratch', 'out'));

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          'agy-worker': sandboxedCfg,
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    daemonChild = spawn(process.execPath, [cli, 'daemon', '--quiet', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });
    await pollUntil(() => store.getDaemonStatus().alive);

    await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          cli,
          'send',
          '--config',
          cfgPath,
          '--from',
          'chief',
          '--to',
          'agy-worker',
          '--kind',
          'request',
          '--thread',
          'agy-ovr-th',
          '--cwd',
          rootB,
          '--add-dir',
          scratchDir,
          '--body',
          'Review rootB',
        ],
        { encoding: 'utf8' },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))
      );
    });

    const replies = await pollUntil(() => (store.peekCount('chief') > 0 ? store.drain('chief') : null));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].content, 'agy review complete');

    const captured = JSON.parse(fs.readFileSync(captureLog, 'utf8').trim());
    assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(rootB));
    assert.equal(captured.argv[captured.argv.indexOf('--add-dir') + 1], path.join(fs.realpathSync(tmp), 'scratch', 'out'));
    assert.equal(store.readListenerState('agy-worker').session_cwd, fs.realpathSync(rootB));
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agent-relay send --kind request prints non-blocking hint only when wait-queue sender lacks active wait listener', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-wait-hint-'));
  let waitChild = null;
  try {
    const stateDir = path.join(tmp, 'state');
    const cfgPath = path.join(tmp, 'config.json');
    const cli = path.resolve('bin/agent-relay.mjs');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        state_dir: stateDir,
        attachment_dir: path.join(tmp, 'att'),
        defaults: { max_hops: 3 },
        agents: {
          chief: { name: 'Chief', runtime: 'wait-queue' },
          peer: { name: 'Peer', runtime: 'wait-queue' },
          worker: { name: 'Push Worker', runtime: 'codex-exec', runtime_options: { command: 'codex', cwd: tmp } },
        },
        channels: { discord: { enabled: false, bindings: [] } },
      })
    );

    const store = new RelayStateStore({ stateDir, attachmentDir: path.join(tmp, 'att') });

    const outOffline = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Hello peer'],
      { encoding: 'utf8' }
    );
    assert.match(outOffline, /sent_peer from=chief to=peer/);
    assert.match(outOffline, /hint: sender=chief has no active wait listener \(mode=offline\); run 'agent-relay wait chief'/);

    store.writeListenerState('chief', { pid: 0, busy_until: Date.now() + 60_000, updated_at: Date.now() });
    const outBusyGrace = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Second ask'],
      { encoding: 'utf8' }
    );
    assert.match(outBusyGrace, /hint: sender=chief has no active wait listener \(mode=busy_grace\)/);

    const outNotify = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'notify', '--body', 'FYI only'],
      { encoding: 'utf8' }
    );
    assert.doesNotMatch(outNotify, /hint:/);

    store.drain('peer');
    waitChild = spawn(process.execPath, [cli, 'wait', 'chief', '--config', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await pollUntil(() => store.getListenerStatus('chief').mode === 'listening');

    const outArmed = execFileSync(
      process.execPath,
      [cli, 'send', '--config', cfgPath, '--from', 'chief', '--to', 'peer', '--kind', 'request', '--body', 'Armed ask'],
      { encoding: 'utf8' }
    );
    assert.match(outArmed, /sent_peer from=chief to=peer/);
    assert.doesNotMatch(outArmed, /hint:/);
  } finally {
    if (waitChild && waitChild.exitCode === null) {
      waitChild.kill('SIGTERM');
      await new Promise((r) => waitChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
    assert.equal(createReq.body.auto_archive_duration, 1440);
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
      '--api-base',
      apiBase,
    ]);
    assert.match(outFromMsg, /created_thread thread_id=9002/);
    assert.equal(store.readDynamicBindings().length, 2);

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
    assert.equal(putCall.body.length, 2);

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
    assert.match(statusCallback.body.data.embeds[0].title, /Status/);
    assert.match(statusCallback.body.data.embeds[0].description, /`coord`/);

    // /quota (public: true -> deferred ACK type=5 without ephemeral flag, then PATCH @original)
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
        assert.equal(engines, 'codex');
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
    assert.equal(quotaAck.body.data, undefined);
    assert.match(quotaPatch.body.embeds[0].title, /Quota/);
    assert.match(quotaPatch.body.embeds[0].description, /\[codex\] ok/);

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

test('Discord Threads isolate push runtime thread_sessions, inherit_parent_threads covers sub-threads & Forum posts, and archival cleans up sessions', async () => {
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

    // Capability C: THREAD_UPDATE(archived=true) / cleanupThreadState prunes binding + thread_sessions for 9001 only
    const cleaned = await cleanupThreadState({ store, threadId: '9001', reason: 'THREAD_UPDATE(archived)' });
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
