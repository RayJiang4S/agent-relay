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
      codexBin: path.join(tmp, 'no-such-codex'),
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
      codexBin: path.join(tmp, 'no-such-codex'),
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
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      `#!/usr/bin/env node
process.exit(1);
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
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      `#!/usr/bin/env node
process.exit(1);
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

test('quota hints honor freshness, normalize text and fail silently', async (t) => {
  const { readQuotaHint } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-hint-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'hint.json');
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, '{}');
  assert.deepEqual(loadConfig(cfg).quota, { hint_file: '', hint_max_age_sec: 86400 });
  assert.equal(readQuotaHint(loadConfig(cfg)), '');
  fs.writeFileSync(cfg, JSON.stringify({ quota: { hint_file: ` ${file} `, hint_max_age_sec: 10, cache_files: {} } }));
  const config = loadConfig(cfg);
  assert.deepEqual(config.quota, { hint_file: file, hint_max_age_sec: 10, cache_files: {} });
  const nowMs = Date.now();
  const read = () => readQuotaHint(config, { nowMs });
  assert.equal(read(), '');
  fs.writeFileSync(file, '{');
  assert.equal(read(), '');
  for (const [doc, expected] of [
    [{ updated_at: nowMs - 10001, hint_line: 'old' }, ''],
    [{ updated_at: 'invalid', hint_line: 'bad' }, ''],
    [{ updated_at: nowMs, mode: ' Normal ' }, ''],
    [{ updated_at: new Date(nowMs - 10000).toISOString(), mode: 'imbalance', hint_line: ' a\r\nb ' }, '[QUOTA_HINT] a b'],
    [{ updated_at: nowMs + 100, hint_line: 'fresh' }, '[QUOTA_HINT] fresh'],
    [{ hint_line: 'mtime' }, '[QUOTA_HINT] mtime'],
  ]) {
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.equal(read(), expected);
  }
});

test('collectCodexQuota uses live codex app-server JSON-RPC with single-flight and falls back to stale local rollout on timeout', async (t) => {
  const { collectCodexQuota } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-codex-live-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const countFile = path.join(tmp, 'spawns.txt');
  const mockCodex = path.join(tmp, 'mock-codex.mjs');
  fs.writeFileSync(
    mockCodex,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'mock' } }));
  } else if (msg.method === 'account/rateLimits/read') {
    setTimeout(() => {
      console.log(JSON.stringify({
        id: msg.id,
        result: {
          rateLimits: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: 1798000000 },
            secondary: { usedPercent: null, windowDurationMins: 300, resetsAt: 1797700000 },
            credits: { hasCredits: true, unlimited: false, balance: '58584.15' },
          },
        },
      }));
    }, 60);
  }
});
`,
    { mode: 0o755 }
  );

  const now = Date.parse('2026-12-18T16:00:00Z');
  const [r1, r2] = await Promise.all([
    collectCodexQuota({ codexBin: mockCodex, now }),
    collectCodexQuota({ codexBin: mockCodex, now }),
  ]);
  assert.equal(r1.status, 'ok');
  assert.equal(r1.source, 'cli:codex app-server');
  assert.equal(r1.age_seconds, 0);
  assert.equal(r1.stale, false);
  assert.equal(r1.plan_type, 'pro');
  assert.equal(r1.windows[0].used_percent, 16);
  assert.equal(r1.windows[0].remaining_percent, 84);
  assert.equal(r1.windows[1].remaining_percent, null);
  assert.equal(r1.credits.balance, '58584.15');
  assert.deepEqual(r1, r2);
  assert.equal(fs.readFileSync(countFile, 'utf8').trim().split('\n').length, 1);

  // Timeout falls back to local rollout and flags stale age_exceeded.
  const hangCodex = path.join(tmp, 'hang-codex.mjs');
  fs.writeFileSync(hangCodex, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const codexHome = path.join(tmp, 'codex-home');
  const rollout = path.join(codexHome, 'sessions', '2026', '12', '18', 'rollout-1.jsonl');
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(
    rollout,
    JSON.stringify({
      timestamp: '2026-12-18T10:00:00Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { plan_type: 'pro', primary: { used_percent: 20, window_minutes: 10080, resets_at: 1798000000 } },
      },
    }) + '\n'
  );
  const fb = await collectCodexQuota({
    codexBin: hangCodex,
    codexHome,
    timeoutMs: 1000,
    cacheMaxAgeSeconds: 3600,
    now,
  });
  assert.equal(fb.status, 'ok');
  assert.equal(fb.source, 'local:codex-sessions');
  assert.equal(fb.live_status, 'timeout');
  assert.equal(fb.stale, true);
  assert.equal(fb.stale_reason, 'age_exceeded');
  assert.equal(fb.windows[0].remaining_percent, 80);
});

test('parseGrokUsageTuiOutput verifies progress bar semantics, rejects mismatched bars, and handles year rollover', async () => {
  const { parseGrokUsageTuiOutput } = await import('../src/core/quota.mjs');
  const nowDec18 = Date.parse('2026-12-18T16:00:00Z');
  const realSample = [
    '\x1b[2J\x1b[HLoading usage…',
    'Weekly limit (SuperGrok Heavy)\x1b[1C' + '░'.repeat(30) + '1%Resets: December 23, 20:41Tab switch',
  ].join('\n');
  const parsed = parseGrokUsageTuiOutput(realSample, { now: nowDec18 });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.semantics_confirmed, true);
  assert.equal(parsed.plan_type, 'SuperGrok Heavy');
  assert.equal(parsed.windows[0].semantics, 'used');
  assert.equal(parsed.windows[0].used_percent, 1);
  assert.equal(parsed.windows[0].remaining_percent, 99);
  const resetDate = new Date(parsed.windows[0].reset_time);
  assert.equal(resetDate.getFullYear(), 2026);
  assert.equal(resetDate.getMonth(), 11);
  assert.equal(resetDate.getDate(), 23);
  assert.equal(resetDate.getHours(), 20);
  assert.equal(resetDate.getMinutes(), 41);

  // Year rollover (Dec 28 -> January 3 next year)
  const dec28 = new Date(2026, 11, 28, 12, 0, 0).getTime();
  const rollover = parseGrokUsageTuiOutput(
    'Weekly limit (SuperGrok Heavy)' + '█'.repeat(15) + '░'.repeat(15) + '50%Resets: January 3, 10:00',
    { now: dec28 }
  );
  assert.equal(rollover.ok, true);
  assert.equal(rollover.windows[0].remaining_percent, 50);
  assert.equal(new Date(rollover.windows[0].reset_time).getFullYear(), 2027);

  // Bar filled 100% contradicting "1%": reject conversion and mark unknown!
  const mismatch = parseGrokUsageTuiOutput(
    'Weekly limit (SuperGrok Heavy)' + '█'.repeat(30) + '1%Resets: December 23, 20:41',
    { now: nowDec18 }
  );
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.semantics_confirmed, false);
  assert.equal(mismatch.windows[0].semantics, 'unknown');
  assert.equal(mismatch.windows[0].remaining_percent, null);
  assert.equal(mismatch.windows[0].used_percent, null);
  assert.equal(mismatch.windows[0].raw_percent, 1);

  // Team-managed notice
  assert.deepEqual(parseGrokUsageTuiOutput('Usage limits are managed by your team.'), {
    ok: false,
    reason: 'team_managed',
    error: 'usage limits are managed by team',
  });
});

test('collectGrokQuota prefers isolated PTY /usage over stale cache, shares single-flight, and cleans temp session dirs', async (t) => {
  const { collectGrokQuota, resolveQuotaBins } = await import('../src/core/quota.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-grok-pty-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const grokHome = path.join(tmp, 'grok-home');
  const staleCache = path.join(tmp, 'stale-grok-cache.json');
  const ptySpawnCount = path.join(tmp, 'pty-spawns.txt');
  const mockGrok = path.join(tmp, 'mock-grok-tui.mjs');

  fs.writeFileSync(
    staleCache,
    JSON.stringify({
      observed_at: '2026-12-10T00:00:00Z',
      plan_type: 'ultra',
      windows: [{ id: 'weekly', remaining_percent: 50, reset_time: '2026-12-11T00:00:00Z' }],
    })
  );

  fs.writeFileSync(
    mockGrok,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (process.argv[2] === 'usage') {
  console.error("Error: 'grok usage' can't show your plan's usage here yet. Run /usage inside grok instead.");
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(ptySpawnCount)}, '1\\n');
const cwdIdx = process.argv.indexOf('--cwd');
const workDir = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : '';
if (workDir) {
  fs.mkdirSync(path.join(${JSON.stringify(grokHome)}, 'sessions', encodeURIComponent(workDir), 's1'), { recursive: true });
}
process.stdout.write('❯ ');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('/usage')) {
    setTimeout(() => {
      process.stdout.write('Weekly limit (SuperGrok Heavy)' + '░'.repeat(30) + '1%Resets: December 23, 20:41\\n');
    }, 60);
  }
});
setTimeout(() => process.exit(0), 4000);
`,
    { mode: 0o755 }
  );

  const now = Date.parse('2026-12-18T16:00:00Z');
  const [g1, g2] = await Promise.all([
    collectGrokQuota({ grokBin: mockGrok, grokHome, cacheFile: staleCache, now }),
    collectGrokQuota({ grokBin: mockGrok, grokHome, cacheFile: staleCache, now }),
  ]);
  assert.equal(g1.status, 'ok');
  assert.equal(g1.plan_source, 'pty_tui');
  assert.equal(g1.plan_type, 'SuperGrok Heavy');
  assert.equal(g1.plan_remaining_available, true);
  assert.equal(g1.stale, false);
  assert.equal(g1.windows[0].used_percent, 1);
  assert.equal(g1.windows[0].remaining_percent, 99);
  assert.deepEqual(g1, g2);
  assert.equal(fs.readFileSync(ptySpawnCount, 'utf8').trim().split('\n').length, 1);
  const leftoverSessions = fs.existsSync(path.join(grokHome, 'sessions'))
    ? fs.readdirSync(path.join(grokHome, 'sessions'))
    : [];
  assert.deepEqual(leftoverSessions, []);

  const bins = resolveQuotaBins({
    agents: {
      a: { runtime: 'codex-exec', runtime_options: { bin: '/opt/bin/codex' } },
      b: { runtime: 'grok-cli', runtime_options: { bin: '/opt/bin/grok' } },
    },
    quota: { bins: { agy: '/opt/bin/agy' } },
  });
  assert.deepEqual(bins, { agyBin: '/opt/bin/agy', codexBin: '/opt/bin/codex', grokBin: '/opt/bin/grok' });

  // Under a stripped launchd PATH (lacking ~/.local/bin and ~/.grok/bin), bare or omitted bins fall back to standard home paths.
  const launchdHome = path.join(tmp, 'launchd-home');
  const fakeAgy = path.join(launchdHome, '.local', 'bin', 'agy');
  const fakeCodex = path.join(launchdHome, '.local', 'bin', 'codex');
  const fakeGrok = path.join(launchdHome, '.grok', 'bin', 'grok');
  for (const binPath of [fakeAgy, fakeCodex, fakeGrok]) {
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const strippedEnv = { HOME: launchdHome, PATH: '/usr/bin:/bin' };
  assert.deepEqual(
    resolveQuotaBins({ agents: { g: { runtime: 'grok-cli', runtime_options: { bin: 'grok' } } } }, { env: strippedEnv, homeDir: launchdHome }),
    { agyBin: fakeAgy, codexBin: fakeCodex, grokBin: fakeGrok }
  );
  // Explicit quota.bins paths still override everything.
  assert.deepEqual(
    resolveQuotaBins({
      agents: { g: { runtime: 'grok-cli', runtime_options: { bin: 'grok' } } },
      quota: { bins: { agy: '/custom/agy', codex: '~/bin/codex', grok: '/custom/grok' } },
    }, { env: strippedEnv, homeDir: launchdHome }),
    { agyBin: '/custom/agy', codexBin: path.join(launchdHome, 'bin/codex'), grokBin: '/custom/grok' }
  );
  // If PATH already provides a binary, prefer PATH over standard home fallback.
  const pathBinDir = path.join(tmp, 'path-bin');
  fs.mkdirSync(pathBinDir, { recursive: true });
  const pathGrok = path.join(pathBinDir, 'grok');
  fs.writeFileSync(pathGrok, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(
    resolveQuotaBins({}, { env: { HOME: launchdHome, PATH: `${pathBinDir}:/usr/bin:/bin` }, homeDir: launchdHome }).grokBin,
    pathGrok
  );
});
