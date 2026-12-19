import { surfaceCallbacks } from '../src/cli/daemon.mjs';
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
  handleDiscordReactionAdd,
  extractReplyContext,
  groupBindingsByToken,
  missingChannelPermissions,
  resolveMentionUserIds,
  splitPlainChunks,
} from '../src/adapters/channel/discord.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import { createChannelAdapter, hasChannelAdapter, listChannelAdapters } from '../src/adapters/channel/registry.mjs';
import { getRuntimeAdapter, listRuntimeAdapters } from '../src/adapters/runtime/registry.mjs';
import { extractPushResult, PushRuntimeAdapter, threadLockKey, batchGroupKey } from '../src/adapters/runtime/push-runner.mjs';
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
            session_mode: 'single',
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

function pushFixture(t, max_concurrency) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-isolation-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, attachmentDir: path.join(stateDir, 'files'), quietStdout: true });
  const cfg = { runtime_options: { max_concurrency, debounce_ms: 0, auto_reply: true } };
  const adapter = new PushRuntimeAdapter('test-push');
  const message = (thread_id, content, peer = false) => createEnvelope({
    target: 'worker', thread_id, content,
    channel: peer ? 'peer:caller->worker' : thread_id,
    source_type: peer ? 'agent' : 'human',
    kind: peer ? 'request' : 'message',
    sender: { id: peer ? 'caller' : 'user' },
  });
  const runs = [];
  adapter.buildCommand = async ({ items, prevState }) => {
    runs.push(items);
    return { turn: items[0].content, prevState };
  };
  return { adapter, store, cfg, message, runs };
}

test('main turns serialize across origins while two manual threads run independently', async t => {
  const { adapter, store, cfg, message } = pushFixture(t, 3);
  cfg.trust_domain = 'personal';
  const config = { agents: { caller: { trust_domain: 'personal' } } };
  const gate = Promise.withResolvers();
  const starts = [];
  adapter.buildCommand = async ({ sessionKey, prevState, items }) => {
    starts.push([sessionKey, prevState.main_session?.session_id]);
    return { turn: items[0].content };
  };
  adapter._execCommand = async ({ turn }) => {
    if (turn === 'first') await gate.promise;
    return { code: 0, stdout: JSON.stringify({ session_id: turn, result: turn }) };
  };
  const send = item => adapter.deliver('worker', cfg, item, store, { config });
  const state = () => store.readListenerState('worker');
  try {
    await send({ ...message('msg', 'first'), channel: 'discord:room' });
    await pollUntil(() => starts.length === 1);
    await send(message('request', 'next', true));
    await send(message('discord:thread:12', 'a'));
    await send(message('discord:thread:13', 'b'));
    await pollUntil(() => state()?.runs_total === 2);
    assert.equal(starts.length, 3);
    assert.equal(state().session_id, undefined);
    assert.equal(state().main_session, undefined);
  } finally { gate.resolve(); }
  await pollUntil(() => state()?.runs_total === 4);
  assert.deepEqual(starts.at(-1), ['__main__', 'first']);
  assert.equal(state().main_session.session_id, 'next');
  assert.equal(state().session_id, 'next');
  assert.equal(state().thread_sessions['discord:thread:12'].session_id, 'a');
  assert.equal(state().thread_sessions['discord:thread:13'].session_id, 'b');
  assert.deepEqual(store.readClones(), []);
});

test('push isolates peer and Discord batches and routes each reply to its own origin at concurrency 1', async t => {
  const { adapter, store, cfg, message, runs } = pushFixture(t, 1);
  const peer = message('rel_peer_1', 'background', true);
  const human = message('discord:thread:9901', 'live');
  const replies = [];
  adapter._execCommand = async ({ turn }) => ({ code: 0, stdout: 'reply-' + turn });
  store.enqueue('worker', peer);
  await adapter.deliver('worker', cfg, human, store, {
    awaitCompletion: true,
    onReply: ({ items, replyText }) => replies.push([items[0].channel, items[0].sender.id, replyText]),
  });
  assert.deepEqual(runs, [[human], [peer]]);
  assert.deepEqual(replies, [[human.channel, 'user', 'reply-live'], [peer.channel, 'caller', 'reply-background']]);
  assert.equal(store.peekCount('worker'), 0);

  // Even a peer explicitly targeting the Discord thread has its own reply origin.
  const shared = message(human.thread_id, 'shared', true);
  const keys = { getThreadKey: threadLockKey, getBatchKey: batchGroupKey };
  store.enqueue('worker', shared);
  store.enqueue('worker', human);
  store.enqueue('worker', human);
  const queue = store.queuePath('worker');
  const before = fs.statSync(queue);
  assert.deepEqual(store.drainBatch('worker', { ...keys, busyKeys: new Set([threadLockKey(human)]) }).items, []);
  assert.equal(fs.statSync(queue).ino, before.ino);
  assert.equal(fs.statSync(queue).mtimeMs, before.mtimeMs);
  // Simulate a writer recreating the queue between the rename and the append.
  const arrival = message('rel_new', 'arrived during claim', true);
  let appended = false;
  const batch = store.drainBatch('worker', {
    ...keys,
    getBatchKey(item) {
      if (!appended) {
        store.enqueue('worker', arrival);
        appended = true;
      }
      return batchGroupKey(item);
    },
  });
  assert.deepEqual(batch.items, [human, human]);
  assert.deepEqual(store.drain('worker'), [arrival, shared]);
});

test('push runs distinct threads concurrently but serializes Discord follow-ups at concurrency 2', async t => {
  const { adapter, store, cfg, message, runs } = pushFixture(t, 2);
  const bg = message('rel_bg_1', 'slow', true);
  const first = message('discord:thread:9902', 'first');
  const second = message(first.thread_id, 'second');
  const slow = Promise.withResolvers();
  const live = Promise.withResolvers();
  const events = [];
  let active = 0;
  let peakActive = 0;
  let resumed;
  adapter._execCommand = async ({ turn, prevState }, { onSpawn }) => {
    events.push('start-' + turn);
    peakActive = Math.max(peakActive, ++active);
    onSpawn(turn === 'slow' ? process.pid : process.ppid);
    if (turn === 'slow') await slow.promise;
    if (turn === 'first') await live.promise;
    if (turn === 'second') resumed = prevState.thread_sessions?.[first.thread_id]?.session_id;
    events.push('end-' + turn);
    active--;
    return { code: 0, stdout: JSON.stringify({ session_id: turn, result: turn }) };
  };
  const deliver = item => adapter.deliver('worker', cfg, item, store);
  const state = () => store.readListenerState('worker');
  try {
    assert.equal((await deliver(bg)).delivered, 'dispatched');
    await pollUntil(() => active === 1);
    assert.equal((await deliver(first)).delivered, 'dispatched');
    await pollUntil(() => active === 2);
    assert.deepEqual(state().running_pids, [process.pid, process.ppid]);
    assert.equal((await deliver(second)).delivered, 'queued');
    assert.equal(adapter.triggerDrain('worker', cfg, store), false);
    live.resolve();
    await pollUntil(() => state().runs_total === 2);
    assert.equal(state().running_pid, process.pid);
    assert.equal(resumed, 'first');
  } finally {
    live.resolve();
    slow.resolve();
  }
  await pollUntil(() => state()?.runs_total === 3);
  assert.equal(peakActive, 2);
  assert.deepEqual(events, ['start-slow', 'start-first', 'end-first', 'start-second', 'end-second', 'end-slow']);
  assert.deepEqual(runs, [[bg], [first], [second]]);
  assert.equal(state().thread_sessions[bg.thread_id].session_id, 'slow');
  assert.equal(state().thread_sessions[first.thread_id].session_id, 'second');
  assert.deepEqual(state().running_pids, []);
  assert.equal(state().running_pid, 0);
  assert.equal(store.peekCount('worker'), 0);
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
    assert.deepEqual(store.readSlaRequests(), []);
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
    const reply = await pollUntil(() => store.readPeerFlow().find(row => row.kind === 'reply'));
    assert.equal(reply.thread_id, replyItems[0].thread_id);
    assert.equal(reply.summary, replyItems[0].content);
    assert.equal(reply.from, 'grok_worker');
    assert.equal(reply.to, 'chief');
    assert.equal(reply.delivered, 'queued_offline');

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

test('agy-cli enforces allowed_cwds and non-escalating overrides for --cwd/--add-dir and pauses stale main sessions on cwd switch', async () => {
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
    const switchContext = {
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
    };
    const paused = await adapter.buildCommand(switchContext);
    assert.equal(paused.pauseReason, 'legacy_session_cwd_mismatch');
    assert.equal(paused.paused, true);
    const specSwitch = await adapter.buildCommand({ ...switchContext, prevState: {} });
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
    const state = store.readListenerState('agy-worker');
    assert.equal(state.thread_sessions['agy-ovr-th'].cwd, fs.realpathSync(rootB));
    assert.equal(state.session_cwd, undefined);
    assert.equal(state.session_id, undefined);
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      daemonChild.kill('SIGTERM');
      await new Promise((r) => daemonChild.once('exit', r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [runtime, base, restricted] of [
  ['codex-exec', 'workspace-write', 'read-only'],
  ['agy-cli', false, true],
  ['grok-cli', 'disabled', 'enabled'],
]) {
  test(`${runtime} inherits Discord thread context across unscoped follow-ups`, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-thread-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'project');
    const sub = path.join(cwd, 'sub');
    const extra = path.join(tmp, 'extra');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(extra);
    const capture = path.join(tmp, 'capture.json');
    const command = path.join(tmp, 'mock.mjs');
    fs.writeFileSync(command, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
console.log(JSON.stringify({ session_id: 'saved-session', result: 'ok' }));
`, { mode: 0o755 });
    const store = new RelayStateStore({ stateDir: path.join(tmp, 'state'), attachmentDir: path.join(tmp, 'att') });
    const adapter = getRuntimeAdapter(runtime);
    const opts = { command, cwd, sandbox: base, allowed_cwds: [extra] };
    const agent = { runtime, runtime_options: opts };
    const thread_id = 'discord:thread:1234';
    const context = { cwd: sub, sandbox: restricted, add_dirs: [extra] };
    for (let turn = 1; turn <= 3; turn++) {
      const message = createEnvelope({
        channel: 'discord:test', source_type: 'human', sender: { id: 'u1' },
        target: 'worker', thread_id, content: 'turn ' + turn,
        meta: turn === 1 ? { runtime_overrides: context } : {},
      });
      await adapter.deliver('worker', agent, message, store, { awaitCompletion: true });
      const run = JSON.parse(fs.readFileSync(capture, 'utf8'));
      fs.unlinkSync(capture);
      assert.equal(run.cwd, sub);
      const { args } = run;
      const codex = runtime === 'codex-exec';
      assert.equal(codex ? args[1] === 'resume' : args.includes('-r'), turn > 1);
      if (turn > 1) assert.ok(args.includes('saved-session'));
      if (runtime === 'grok-cli') assert.equal(args[args.indexOf('--cwd') + 1], sub);
      if (codex && turn > 1) {
        assert.ok(!args.includes('--add-dir'));
      } else {
        assert.equal(args[args.indexOf('--add-dir') + 1], extra);
        if (runtime === 'agy-cli') assert.ok(args.includes('--sandbox'));
        else assert.equal(args[args.indexOf(codex ? '-s' : '--sandbox') + 1], restricted);
      }
      const entry = store.readListenerState('worker').thread_sessions[thread_id];
      assert.equal(entry.session_id, 'saved-session');
      assert.equal(entry.cwd, sub);
      assert.equal(entry.sandbox, restricted);
      assert.deepEqual(entry.add_dirs, [extra]);
    }
  });

  test(`${runtime} rejects stale thread context atomically and respects explicit changes`, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-guard-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const [cwd, sub, outside, extra] = ['base', 'base/sub', 'outside', 'extra'].map((d) => path.join(tmp, d));
    for (const dir of [cwd, sub, outside, extra]) fs.mkdirSync(dir);
    const thread_id = 'discord:thread:5678';
    const saved = { session_id: 'old', cwd: sub, sandbox: restricted, add_dirs: [extra] };
    async function fresh(entry, options = {}, overrides) {
      const runtime_options = { cwd, sandbox: base, allowed_cwds: [extra], continue: true, ...options };
      const spec = await getRuntimeAdapter(runtime).buildCommand({
        agentCfg: { runtime_options }, prompt: 'follow up',
        items: [{ thread_id, meta: { runtime_overrides: overrides } }],
        prevState: { thread_sessions: { [thread_id]: entry } },
      });
      try {
        assert.ok(!spec.args.includes('old'));
        assert.ok(!spec.args.includes(runtime === 'codex-exec' ? 'resume' : '-r'));
        if (runtime === 'grok-cli') assert.ok(!spec.args.includes('-c'));
        assert.equal(spec.cwd, overrides?.cwd ?? cwd);
        assert.deepEqual(spec.sessionMeta, {
          cwd: overrides?.cwd ?? cwd, sandbox: overrides?.sandbox ?? runtime_options.sandbox,
          add_dirs: overrides?.add_dirs ?? runtime_options.add_dirs ?? [],
        });
      } finally {
        spec.cleanup?.();
      }
    }
    await fresh({ ...saved, cwd: outside });
    await fresh({ ...saved, cwd: path.join(cwd, 'deleted') });
    await fresh({ ...saved, sandbox: base }, { sandbox: restricted });
    await fresh(saved, { allowed_cwds: [], add_dirs: [sub] });
    await fresh(saved, { resume: false });
    await fresh(saved, {}, { cwd: extra });
    await fresh(saved, {}, { sandbox: base });
    await fresh(saved, {}, { add_dirs: [sub] });
  });
}

test('Discord owner stops a live worker without errors, preserves handoff and injects only the next correction', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stop-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir: tmp, attachmentDir: path.join(tmp, 'att') });
  const clone = { clone_id: 'task', pending_handoff: true, handoff_path: 'resume.md' };
  store.transitionCloneStatus = async (_, patch) => Object.assign(clone, patch(clone));
  const prompts = [], events = [], metrics = [], finishes = [];
  store.recordMetric = name => metrics.push(name);
  const runtime = new PushRuntimeAdapter('test');
  runtime.buildCommand = async ({ prompt }) => {
    prompts.push(prompt);
    return { bin: process.execPath, args: ['-e', prompts.length === 1
      ? 'console.log("partial"); setInterval(() => {}, 1000)' : ''], timeoutMs: 8000 };
  };
  const deliver = (content, thread_id = 'topic', opts = {}) => runtime.deliver('worker',
    { runtime_options: { auto_reply: true } },
    createEnvelope({ channel: 'discord:room', target: 'worker', thread_id, msg_id: 'msg' + prompts.length,
      content, meta: { discord_channel_id: 'room', ...(content === 'original request' ? {
        surface_discord: { channel_id: 'room', req_id: 'stopped', bot_agent: 'owner' },
      } : {}) }, attachments: content ? [] : ['a', 'b'] }),
    store, { awaitCompletion: true, ...opts });
  let run;
  store.recordSlaRequest({ id: 'stopped', unreported: true, origin_channel_id: 'room', resolved_at: Date.now() });
  const running = deliver('original request', 'topic', {
    onRunStart: value => { run = value; },
    onRunFinish: (_, result) => finishes.push(result.aborted),
    onError: () => events.push('error'), onReply: args => {
      events.push('reply');
      surfaceCallbacks({ ...args, store, triggerOutbox() {} });
    },
  });
  await pollUntil(() => run?.child?.pid);
  const child = run.child;
  const calls = [];
  await handleDiscordReactionAdd({
    payload: { user_id: 'owner', channel_id: 'room', message_id: 'msg0', emoji: { name: '🟥' } },
    initConfig: { users: { owner: { role: 'owner' } } }, tokenRefs: new Set(['ref']),
    activePushRuns: new Map([['room:msg0', { run, tokenRef: 'ref' }]]),
    rest: async method => { calls.push(method); return { status: 204 }; },
  });
  assert.equal(run.abort(), false);
  await running;
  assert.deepEqual(calls, ['DELETE', 'PUT', 'POST']);
  if (process.platform !== 'win32') assert.equal(child.signalCode, 'SIGTERM');
  assert.equal(run.killTimer, null);
  assert.deepEqual(events, []);
  assert.deepEqual(finishes, [true]);
  assert.ok(store.hasSlaUnreported('stopped'));
  assert.ok(!metrics.includes('push_err'));
  assert.equal(clone.status, 'waiting');
  assert.equal(clone.last_error, '');
  assert.equal(clone.pending_handoff, true);
  const state = store.readListenerState('worker');
  assert.equal(state.running_pid, 0);
  assert.equal(state.consecutive_failures || 0, 0);
  assert.equal(state.last_error, '');
  assert.equal(runtime._abortedContext.get('worker::topic').text, 'original request');
  await deliver('unrelated', 'other');
  await deliver('correction');
  await deliver('later');
  assert.doesNotMatch(prompts[1], /original request/);
  assert.match(prompts[2], /上一条被用户中途叫停.*\noriginal request\n\n\[用户现在的更正\/补充\]：\n.*\ncorrection/);
  assert.doesNotMatch(prompts[3], /original request/);
  assert.equal(runtime._abortedContext.size, 0);
  for (const file of fs.readdirSync(tmp, { recursive: true })) {
    const full = path.join(tmp, file);
    if (fs.statSync(full).isFile()) assert.doesNotMatch(fs.readFileSync(full, 'utf8'), /original request/);
  }
  await deliver('', '', { onRunStart: value => { run = value; value.abort(); } });
  assert.equal(run.child, null);
  assert.equal(runtime._abortedContext.get('worker::discord:room').text, '[附件 2 个]');
  await deliver('caption', '', { onRunStart: () => {} });
  assert.match(prompts.at(-1), /附件 2 个/);
  runtime._abortedContext.set('worker::topic', { text: 'expired', at: Date.now() - 30 * 60 * 1000 });
  await deliver('new');
  assert.doesNotMatch(prompts.at(-1), /expired/);
  assert.equal(runtime._abortedContext.size, 0);
  const spec = await getRuntimeAdapter('grok-cli').buildCommand({ agentCfg: {}, prompt: 'correction', memoryOnly: true });
  assert.ok(spec.args.includes('--single=correction'));
  assert.ok(!spec.args.includes('--prompt-file'));
});

test('clone review survives worker and enqueue failures, then surfaces once through the owner', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-review-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = { agents: { chief: {}, worker: {} } };
  const clone = await store.upsertClone({ owner: 'chief', slug: 'task', agent: 'worker', channel_id: '123' });
  const request = await sendPeerMessage({ config, store, fromAgent: clone.clone_id, toAgent: 'chief', body: 'check' });
  store.resolveSlaByThread(request.thread_id);
  await sendPeerMessage({ config, store, fromAgent: 'chief', toAgent: clone.clone_id, kind: 'reply', body: 'result' });
  const [item] = store.drain('worker');
  let triggers = 0, errors = 0;
  const onReply = args => surfaceCallbacks({ ...args, store, triggerOutbox: () => triggers++ });
  const runtime = new PushRuntimeAdapter('test');
  const run = async code => {
    runtime.buildCommand = async () => ({ bin: process.execPath, args: ['-e', code], timeoutMs: 5000 });
    await runtime.deliver('worker', { runtime_options: { auto_reply: true } }, item, store,
      { awaitCompletion: true, onReply, onError: () => errors++ });
  };
  await assert.rejects(run('process.exit(1)'), /exit_code=1/);
  assert.equal(errors, 1);
  const items = [item, item];
  for (const replyText of [' ', 'NO_REPLY']) onReply({ items, replyText });
  assert.ok(store.hasSlaUnreported(request.id));
  const enqueue = store.enqueueOutbox;
  store.enqueueOutbox = () => { throw new Error('disk full'); };
  onReply({ items, replyText: 'review' });
  assert.ok(store.hasSlaUnreported(request.id));
  assert.equal(triggers, 0);
  store.enqueueOutbox = enqueue;
  await run('console.log("review")');
  assert.equal(store.hasSlaUnreported(request.id), false);
  onReply({ items, replyText: 'duplicate' });
  assert.equal(triggers, 1);
  const jobs = store.claimOutboxJobs();
  assert.equal(jobs.length, 1);
  const { id, created_at, ...job } = jobs[0].job;
  assert.deepEqual(job, { channel: 'discord', agent: 'chief', channelId: '123', body: 'review', plain: true });
});

test('same-channel human delivery covers duplicate callback items', () => {
  const item = { meta: { surface_discord: { req_id: 'r', channel_id: 'room' } } };
  const cleared = [];
  const store = { hasSlaUnreported: () => true, clearSlaUnreported: id => cleared.push(id),
    log() {}, enqueueOutbox: assert.fail };
  surfaceCallbacks({ store, items: [item, item], replyText: 'done', humanChannel: 'room', triggerOutbox: assert.fail });
  assert.deepEqual(cleared, ['r']);
});

test('out-of-order replies on same Discord thread surface each request once without clearing sibling requests', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-out-of-order-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const config = { agents: { chief: { name: '协调员' }, worker: { name: '执行者' } }, watchdog: { default_request_sla_sec: 30 } };
  const clone = await store.upsertClone({ owner: 'chief', slug: 'task', agent: 'worker', channel_id: '123' });
  const reqA = await sendPeerMessage({ config, store, fromAgent: clone.clone_id, toAgent: 'chief', threadId: 'discord:thread:123', body: 'task A' });
  const reqB = await sendPeerMessage({ config, store, fromAgent: clone.clone_id, toAgent: 'chief', threadId: 'discord:thread:123', body: 'task B' });
  store.drain('chief');

  await sendPeerMessage({ config, store, fromAgent: 'chief', toAgent: clone.clone_id, kind: 'reply', replyTo: reqB.id, body: 'done B' });
  const [itemB] = store.drain('worker');
  assert.equal(itemB.meta.surface_discord?.req_id, reqB.id);
  assert.ok(!store.readSlaRequests().find(e => e.id === reqA.id)?.resolved_at);

  let triggers = 0;
  surfaceCallbacks({ store, items: [itemB], replyText: 'surface B', triggerOutbox: () => triggers++ });
  assert.equal(store.hasSlaUnreported(reqB.id), false);
  assert.equal(store.hasSlaUnreported(reqA.id), true);

  await sendPeerMessage({ config, store, fromAgent: 'chief', toAgent: clone.clone_id, kind: 'reply', replyTo: reqA.id, body: 'done A' });
  const [itemA] = store.drain('worker');
  assert.equal(itemA.meta.surface_discord?.req_id, reqA.id);
  surfaceCallbacks({ store, items: [itemA], replyText: 'surface A', triggerOutbox: () => triggers++ });
  surfaceCallbacks({ store, items: [itemB, itemA], replyText: 'duplicate', triggerOutbox: () => triggers++ });
  assert.equal(store.hasSlaUnreported(reqA.id), false);
  assert.equal(triggers, 2);
  const jobs = store.claimOutboxJobs();
  assert.deepEqual(jobs.map(j => j.job.body), ['surface B', 'surface A']);
});

test('push runtime populates batchMsgIds across merged Discord human messages on run start', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-batch-msgs-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const runtime = new PushRuntimeAdapter('test');
  runtime.buildCommand = async () => ({ bin: process.execPath, args: ['-e', 'console.log("ok")'], timeoutMs: 5000 });
  const startedRuns = [];
  const agentCfg = { runtime_options: { debounce_ms: 40, max_concurrent: 1, auto_reply: false } };
  const opts = { onRunStart: (run) => startedRuns.push(run) };

  const r1 = await runtime.deliver('worker', agentCfg, createEnvelope({
    channel: 'discord:room', target: 'worker', thread_id: 'discord:thread:room', msg_id: 'm1', content: 'first',
    meta: { discord_channel_id: 'room' },
  }), store, opts);
  const r2 = await runtime.deliver('worker', agentCfg, createEnvelope({
    channel: 'discord:room', target: 'worker', thread_id: 'discord:thread:room', msg_id: 'm2', content: 'second',
    meta: { discord_channel_id: 'room' },
  }), store, opts);
  const rOther = await runtime.deliver('worker', agentCfg, createEnvelope({
    channel: 'discord:other', target: 'worker', thread_id: 'discord:thread:other', msg_id: 'other1', content: 'other',
    meta: { discord_channel_id: 'other' },
  }), store, opts);
  const r3 = await runtime.deliver('worker', agentCfg, createEnvelope({
    channel: 'discord:room', target: 'worker', thread_id: 'discord:thread:room', msg_id: 'm3', content: 'third',
    meta: { discord_channel_id: 'room' },
  }), store, opts);

  assert.equal(r1.delivered, 'dispatched');
  assert.equal(r2.delivered, 'queued');
  assert.equal(r3.delivered, 'queued');
  assert.equal(rOther.delivered, 'queued');

  await pollUntil(() => startedRuns.length === 2, 3000);
  await runtime.waitIdle({ timeoutMs: 5000 });
  const roomRun = startedRuns.find((r) => r.channelId === 'room');
  const otherRun = startedRuns.find((r) => r.channelId === 'other');
  assert.ok(roomRun);
  assert.ok(otherRun);
  assert.equal(roomRun.msgId, 'm3');
  assert.deepEqual(roomRun.batchMsgIds, ['m1', 'm2', 'm3']);
  assert.deepEqual(otherRun.batchMsgIds, ['other1']);
});

test('legacy main messages prove AGY ownership while peer-only state pauses before execution', async t => {
  const { store, cfg, message, adapter } = pushFixture(t, 1);
  Object.assign(cfg, { runtime: 'agy-cli', trust_domain: 'personal' });
  const cwd = process.cwd();
  const entry = { session_id: 'history', cwd, trust_domain: 'personal' };
  const threads = keys => Object.fromEntries(keys.map(key => [key, entry]));
  const prevState = { session_id: 'history', session_cwd: cwd, session_trust_domain: 'personal',
    runs_total: 7, last_exit_code: 0, thread_sessions: threads(['rel_a', 'rel_b', 'rel_c']) };
  const agy = getRuntimeAdapter('agy-cli');
  const ctx = { agentCfg: cfg, prompt: 'hello', sessionKey: '__main__', prevState };
  const { args } = await agy.buildCommand({ ...ctx, prevState: { ...prevState,
    thread_sessions: { ...prevState.thread_sessions, ...threads(['11', '12', '13', '14']) } } });
  assert.deepEqual(args.slice(args.indexOf('-r'), args.indexOf('-r') + 2), ['-r', 'history']);
  for (const runtime of ['agy-cli', 'codex-exec', 'grok-cli']) {
    const spec = await getRuntimeAdapter(runtime).buildCommand({ ...ctx, agentCfg: { ...cfg, runtime } });
    assert.equal(spec.paused, true);
    assert.equal(spec.pauseReason, 'unverified_legacy_main_session');
    assert.equal(spec.args.some(a => ['-r', '-c', 'resume'].includes(a)), false);
  }
  for (const key of ['session_id', 'conversation_id']) {
    const pinned = await agy.buildCommand({ ...ctx, agentCfg: { ...cfg, runtime_options: { [key]: 'history' } } });
    assert.deepEqual(pinned.args.slice(0, 2), ['-r', 'history']);
  }
  const noContinue = await agy.buildCommand({ ...ctx, agentCfg: { ...cfg, runtime_options: { continue: false } } });
  assert.equal(noContinue.pauseReason, 'unverified_legacy_main_session');
  store.writeListenerState('worker', prevState);
  adapter.buildCommand = agy.buildCommand.bind(agy);
  let calls = 0;
  adapter._execCommand = async () => { calls++; throw new Error('unexpected execution'); };
  const replies = [];
  for (const peer of [false, true]) {
    await adapter.deliver('worker', cfg, message(peer ? 'rel_next' : 'discord:room', 'hello', peer), store, {
      awaitCompletion: true, config: { agents: { caller: cfg } },
      onReply: ({ replyText }) => replies.push(replyText), onError: ({ error }) => replies.push(error),
    });
  }
  assert.equal(calls, 0);
  assert.equal(replies.length, 2);
  for (const hint of replies) assert.match(hint, /未确认主频道归属.*history/);
  const { last_error, updated_at, ...saved } = store.readListenerState('worker');
  assert.equal(last_error, 'unverified_legacy_main_session');
  assert.ok(updated_at);
  assert.deepEqual(saved, prevState);
});
