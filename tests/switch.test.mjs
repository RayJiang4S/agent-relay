import { coordinatorConfig } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgyCliRuntimeAdapter } from '../src/adapters/runtime/agy-cli.mjs';
import { CodexExecRuntimeAdapter } from '../src/adapters/runtime/codex-exec.mjs';
import { GrokCliRuntimeAdapter } from '../src/adapters/runtime/grok-cli.mjs';
import { PushRuntimeAdapter } from '../src/adapters/runtime/push-runner.mjs';
import { handleDiscordInteraction } from '../src/adapters/channel/discord-interactions.mjs';
import {
  applyPendingCrossEngineSwitch,
  buildManagedHandoff,
  inspectHandoffReadiness,
  readValidatedManagedHandoff,
  validateHandoffContent,
} from '../src/core/handoff.mjs';
import { RelayStateStore } from '../src/core/state.mjs';
import {
  buildAgySwitchPresentation,
  classifySwitchConfirmation,
  DEFAULT_AGY_CROSS_MODEL,
  DEFAULT_AGY_CROSS_PLANNER,
  inferAgyOrchestratorModelId,
  resolveAgyPlannerFamily,
  checkSameEngineOverrideCompatibility,
  clearSwitchCatalogCache,
  getEngineCatalog,
  getHighCostWarning,
  listSwitchableAgents,
  parseAgyModelsOutput,
  parseGrokModelsOutput,
  resolveEffectiveCloneSettings,
} from '../src/core/switch-catalog.mjs';

function makeExecutable(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
}

function makeFakeBinDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-switch-bins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempStore(t, prefix = 'relay-switch-state-') {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return { stateDir, store: new RelayStateStore({ stateDir, quietStdout: true }) };
}

const getClone = (s, id) => s.readClones({ includeArchived: true }).find(c => c.clone_id === id);

test('listSwitchableAgents excludes bound assistants & prompt-locked clones while enforcing trust_domain', () => {
  const cfg = {
    users: {
      owner1: { role: 'Owner', allowed_agents: ['*'] },
      scoped: { role: 'Owner', allowed_agents: ['codex-astra', 'agy-claude'] },
    },
    channels: {
      discord: {
        bindings: [
          { agent: 'static-helper', channel_id: 'ch-static', enabled: true },
          { agent: 'restricted-assistant', channel_id: 'ch-ra', enabled: true },
        ],
      },
    },
    agents: {
      'coord-main': { runtime: 'openclaw' }, // poll runtime, excluded
      'static-helper': { runtime: 'codex-exec', runtime_options: { system_prompt: 'Dedicated assistant' } },
      'restricted-assistant': { runtime: 'grok-cli', trust_domain: 'isolated_domain', deny_peer_to: ['domain:work'] },
      'codex-astra': { runtime: 'codex-exec' },
      'grok-worker': { runtime: 'grok-cli' },
      'agy-claude': { runtime: 'agy-cli' },
      'custom-special': { runtime: 'codex-exec', runtime_options: { system_prompt_file: '/tmp/sp.md' } },
      'bound-switchable': { runtime: 'codex-exec', switchable: true },
      'domain-helper': { runtime: 'grok-cli', trust_domain: 'isolated_domain' },
      'blocked-peer': { runtime: 'codex-exec', deny_peer_to: ['domain:default'] },
    },
  };
  cfg.channels.discord.bindings.push({ agent: 'bound-switchable', channel_id: 'ch-bs', enabled: true });

  const defaultClone = { clone_id: 'codex-astra/t1', owner: 'codex-astra', runtime_agent: 'codex-astra', trust_domain: 'default' };
  const listDefault = listSwitchableAgents(cfg, defaultClone, 'owner1', { isOwner: true });
  assert.deepEqual(listDefault, ['codex-astra', 'agy-claude', 'bound-switchable', 'grok-worker']);
  assert.equal(listDefault.includes('static-helper'), false);
  assert.equal(listDefault.includes('restricted-assistant'), false);
  assert.equal(listDefault.includes('custom-special'), false);
  assert.equal(listDefault.includes('domain-helper'), false);
  assert.equal(listDefault.includes('blocked-peer'), false);

  const listScoped = listSwitchableAgents(cfg, defaultClone, 'scoped', { isOwner: true });
  assert.deepEqual(listScoped, ['codex-astra', 'agy-claude']);

  // A clone owned by isolated_domain owner can access isolated_domain general targets (not restricted-assistant which is bound).
  const domainClone = { clone_id: 'domain-helper/t2', owner: 'domain-helper', runtime_agent: 'domain-helper', trust_domain: 'isolated_domain' };
  const listDomain = listSwitchableAgents(cfg, domainClone, 'owner1', { isOwner: true });
  assert.equal(listDomain.includes('restricted-assistant'), false);
  assert.equal(listDomain.includes('domain-helper'), true);
});

test('parseAgyModelsOutput and parseGrokModelsOutput extract models without duplicating AGY embedded efforts or inventing Grok efforts', () => {
  const agyOut = `\r⠋ Fetching available models...\r\u001b[36m⠙ Fetching available models...\u001b[0m\rgemini-4-neon-high\tGemini 4 Neon (High)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
gemini-4-carbon-medium       Gemini 4 Carbon (medium)
`;
  const agyModels = parseAgyModelsOutput(agyOut);
  assert.deepEqual(agyModels.map(m => [m.id, m.embeddedEffort, m.efforts]), [
    ['gemini-4-neon-high', 'high', []],
    ['claude-opus-5-5-high', 'high', []],
    ['gemini-4-carbon-medium', 'medium', []],
  ]);

  const grokOut = `Default model: grok-4.7
Available models:
  * grok-4.7
  * grok-4.7-build-fast
  * grok-4.6
`;
  const grokParsed = parseGrokModelsOutput(grokOut);
  assert.equal(grokParsed.defaultModel, 'grok-4.7');
  assert.deepEqual(grokParsed.models.map(m => [m.id, m.isDefault, m.efforts]), [
    ['grok-4.7', true, []],
    ['grok-4.7-build-fast', false, []],
    ['grok-4.6', false, []],
  ]);
});

test('getEngineCatalog probes fake CLIs cleanly, enforces allowed_models/allowed_efforts, and resolves effective defaults', async t => {
  clearSwitchCatalogCache();
  const binDir = makeFakeBinDir(t);
  const codexBin = makeExecutable(binDir, 'codex', `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: 'codex-fake' } }) + '\\n');
  } else if (msg.id === 2) {
    process.stdout.write(JSON.stringify({
      id: 2,
      result: {
        data: [
          {
            id: 'gpt-6.3-astra',
            displayName: 'gpt-6.3-astra',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' },
            ],
            defaultReasoningEffort: 'medium',
            isDefault: true,
          },
          {
            id: 'gpt-6.3-hidden',
            hidden: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
          },
          {
            id: 'gpt-6.3-blocked',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
          },
        ],
      },
    }) + '\\n');
    process.exit(0);
  }
});
`);

  const agentCfg = {
    runtime: 'codex-exec',
    runtime_options: {
      command: codexBin,
      model: 'gpt-6.3-astra',
      reasoning_effort: 'medium',
      allowed_models: ['gpt-6.3-astra'],
      allowed_efforts: ['low', 'medium', 'high', 'xhigh'],
    },
  };
  const catalog = await getEngineCatalog('codex-astra', agentCfg, { bypassCache: true });
  assert.equal(catalog.source, 'cli:codex app-server');
  assert.deepEqual(catalog.models.map(m => m.id), ['gpt-6.3-astra']);
  assert.deepEqual(catalog.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);

  const effDefault = resolveEffectiveCloneSettings({ clone_id: 'c1', model: '', reasoning_effort: '' }, agentCfg, catalog);
  assert.equal(effDefault.model.value, 'gpt-6.3-astra');
  assert.equal(effDefault.model.source, 'config_default');
  assert.match(effDefault.model.label, /（默认）$/);
  assert.equal(effDefault.effort.value, 'medium');
  assert.match(effDefault.effort.label, /（默认）$/);

  const compatBadEffort = checkSameEngineOverrideCompatibility('codex-exec', {
    model: 'gpt-6.3-astra',
    effort: 'ultra',
    catalog,
    agentCfg,
  });
  assert.equal(compatBadEffort.ok, false);
  assert.match(compatBadEffort.reason, /allowed_efforts|不支持/);

  const grokBlocked = checkSameEngineOverrideCompatibility('grok-cli', {
    model: 'grok-4.7',
    effort: 'high',
    catalog: { models: [{ id: 'grok-4.7', efforts: [], embeddedEffort: '' }] },
    agentCfg: { runtime: 'grok-cli', runtime_options: {} },
  });
  assert.equal(grokBlocked.ok, false);
  assert.match(grokBlocked.reason, /未确认支持独立思考强度/);

  assert.match(getHighCostWarning({ model: 'gpt-6.3-astra', effort: 'xhigh' }), /高强度推理/);
  assert.match(getHighCostWarning({ model: 'claude-opus-5-5-high' }), /高耗额模型/);
  assert.equal(getHighCostWarning({ model: 'gpt-6.3-astra', effort: 'medium' }), '');
});

test('runtime adapters respect allowlists, AGY strips redundant effort when embedded, and PushRuntime preserves session across same-engine switch', async t => {
  const { store } = makeTempStore(t, 'relay-same-engine-');
  const binDir = makeFakeBinDir(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-work-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const argsLogPath = path.join(workDir, 'codex-args.jsonl');
  const fakeCodex = makeExecutable(binDir, 'codex-fake', `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + '\\n');
let outFile = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o') outFile = args[i + 1];
}
if (outFile) fs.writeFileSync(outFile, 'OK_REPLY');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_fixed_001' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK_REPLY' } }) + '\\n');
`);

  const agyAdapter = new AgyCliRuntimeAdapter();
  const agySpec = await agyAdapter.buildCommand({
    agentId: 'agy-claude',
    agentCfg: { runtime: 'agy-cli', runtime_options: { command: 'echo', model: 'gemini-4-neon-high', cwd: workDir } },
    prompt: 'hello',
    items: [{ meta: { runtime_overrides: { model: 'claude-opus-5-5-high', reasoning_effort: 'high' } } }],
    store,
    prevState: {},
  });
  assert.ok(agySpec.args.includes('claude-opus-5-5-high'));
  assert.equal(agySpec.args.includes('--effort'), false);
  await assert.rejects(() => agyAdapter.buildCommand({
    agentId: 'agy-claude',
    agentCfg: { runtime: 'agy-cli', runtime_options: { command: 'echo', allowed_models: ['gemini-4-carbon-medium'], cwd: workDir } },
    prompt: 'hello',
    items: [{ meta: { runtime_overrides: { model: 'claude-opus-5-5-high' } } }],
    store,
    prevState: {},
  }), /not in allowed_models/);

  const grokAdapter = new GrokCliRuntimeAdapter();
  await assert.rejects(() => grokAdapter.buildCommand({
    agentId: 'grok-worker',
    agentCfg: { runtime: 'grok-cli', runtime_options: { command: 'echo', cwd: workDir, allowed_efforts: [] } },
    prompt: 'hello',
    items: [{ meta: { runtime_overrides: { reasoning_effort: 'high' } } }],
    store,
    prevState: {},
  }), /reasoning_effort/);

  const agentCfg = {
    runtime: 'codex-exec',
    runtime_options: {
      command: fakeCodex,
      cwd: workDir,
      model: 'gpt-6.3-astra',
      reasoning_effort: 'low',
    },
  };
  await store.upsertClone({
    clone_id: 'codex-astra/t-same',
    owner: 'codex-astra',
    runtime_agent: 'codex-astra',
    channel_id: 'discord:thr-1',
    thread_id: 'thr-1',
    status: 'waiting',
  });
  const adapter = new CodexExecRuntimeAdapter();

  await adapter.deliver('codex-astra', agentCfg, {
    id: 'msg-1',
    from: 'user',
    target: 'codex-astra',
    channel: 'discord:thr-1',
    thread_id: 'thr-1',
    body: 'turn 1',
  }, store, { awaitCompletion: true, config: { agents: { 'codex-astra': agentCfg } } });
  assert.equal(store.readListenerState('codex-astra').thread_sessions['thr-1'].session_id, 'thr_fixed_001');

  await store.updateClonePreferences('codex-astra/t-same', { model: 'gpt-6.3-astra', reasoning_effort: 'high' });
  const reloadedStore = new RelayStateStore({ stateDir: store.stateDir, quietStdout: true });
  assert.equal(reloadedStore.findCloneByThread('thr-1').reasoning_effort, 'high');
  assert.equal(reloadedStore.readListenerState('codex-astra').thread_sessions['thr-1'].session_id, 'thr_fixed_001');

  await adapter.deliver('codex-astra', agentCfg, {
    id: 'msg-2',
    from: 'user',
    target: 'codex-astra',
    channel: 'discord:thr-1',
    thread_id: 'thr-1',
    body: 'turn 2',
  }, reloadedStore, { awaitCompletion: true, config: { agents: { 'codex-astra': agentCfg } } });
  const calls = fs.readFileSync(argsLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('resume'));
  assert.ok(calls[1].includes('thr_fixed_001'));
  assert.ok(calls[1].includes('model_reasoning_effort=high'));
});

test('high-cost 2-step confirmation, concurrent lock & foreign replay protections work end-to-end', async t => {
  const { store } = makeTempStore(t, 'relay-discord-gate-');
  const initConfig = {
    users: { admin: { role: 'Owner', allowed_agents: ['*'] }, outsider: { allowed_agents: ['*'] } },
    channels: { discord: { slash_commands: { owner_users: ['admin'] } } },
    agents: {
      'codex-astra': { runtime: 'codex-exec' },
      'agy-claude': { runtime: 'agy-cli' },
    },
  };
  await store.upsertClone({
    clone_id: 'codex-astra/t1',
    owner: 'codex-astra',
    runtime_agent: 'codex-astra',
    channel_id: 'thr-100',
    thread_id: 'thr-100',
    status: 'waiting',
  });
  await store.writeListenerState('codex-astra', { thread_sessions: { 'thr-100': { session_id: 'sess-c1' } } });

  const switchDrafts = new Map();
  const getCatalogFn = async (agentId) => {
    if (agentId === 'agy-claude') {
      return {
        agentId, runtime: 'agy-cli', source: 'mock', defaultModel: 'claude-opus-5-5-high',
        models: [
          { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (high)', efforts: [], embeddedEffort: 'high', isDefault: true },
        ],
      };
    }
    return {
      agentId, runtime: 'codex-exec', source: 'mock', defaultModel: 'gpt-6.3-astra',
      models: [
        { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', embeddedEffort: '', isDefault: true },
      ],
    };
  };
  const invoke = async (name, { values, user = 'admin', channel_id = 'thr-100' } = {}) => {
    const calls = [];
    const component = name.startsWith('relay:');
    await handleDiscordInteraction({
      initConfig,
      store,
      botBindings: [{ agent: 'codex-astra' }],
      switchDrafts,
      getCatalogFn,
      buildHandoffFn: async ({ store: s, clone }) => {
        fs.mkdirSync(s.managedHandoffsDir(), { recursive: true });
        const hp = path.join(s.managedHandoffsDir(), 'h1.md');
        fs.writeFileSync(hp, '<!-- AGENT_RELAY_HANDOFF ' + JSON.stringify({
          clone_id: clone.clone_id, thread_id: clone.thread_id, trust_domain: 'default',
        }) + ' -->\n目标：验证高耗额二次确认与跨引擎交接摘要内容完整性。\n');
        return { ok: true, handoffPath: hp, managed: true, mode: 'session_summary', bytes: 100 };
      },
      interaction: {
        id: 'ix', application_id: 'app', token: 'tok', user: { id: user }, channel_id,
        type: component ? 3 : 2,
        data: component ? { custom_id: name, values } : { name },
      },
      rest: async (method, route, _tok, body) => { calls.push({ method, route, body }); return { ok: true }; },
    });
    const patch = calls.findLast(c => c.method === 'PATCH');
    return { ack: calls[0].body, body: patch ? patch.body : calls[0].body.data };
  };

  const p0 = await invoke('switch');
  const draftId = /relay:switch:eng:([a-f0-9]{12}):/.exec(p0.body.components[0].components[0].custom_id)[1];

  // Selecting xhigh on codex switches button to "下一步：确认高耗额"
  const effMenu = p0.body.components[2].components[0].custom_id;
  const pHigh = await invoke(effMenu, { values: ['xhigh'] });
  const step2Btn = pHigh.body.components.flatMap(r => r.components).find(b => b.label?.includes('确认高耗额'));
  assert.ok(step2Btn);
  const seq = Number(step2Btn.custom_id.split(':').at(-1));
  assert.equal(seq, 2);

  // Stale-seq button and unconfirmed direct confirm cannot bypass step 2
  const staleSeqApply = await invoke(`relay:switch:apply:${draftId}:1`);
  assert.equal(staleSeqApply.body.flags, 64);
  assert.match(staleSeqApply.body.content, /预览状态已更新/);
  const unconfirmed = await invoke(`relay:switch:confirm:${draftId}:${seq}`);
  assert.equal(unconfirmed.body.flags, 64);
  assert.match(unconfirmed.body.content, /二次确认/);

  // Even a forged direct apply with current seq cannot bypass the 2-step confirmation gate
  const forgedApply = await invoke(`relay:switch:apply:${draftId}:${seq}`);
  assert.match(forgedApply.body.embeds[0].title, /确认启用高耗额配置/);

  const confirmId = `relay:switch:confirm:${draftId}:${seq}`;
  // Non-owner or different user cannot confirm, and rightful owner draft stays intact
  const outsiderRes = await invoke(confirmId, { user: 'outsider' });
  assert.equal(outsiderRes.body.flags, 64);
  const wrongChan = await invoke(confirmId, { channel_id: 'thr-other' });
  assert.equal(wrongChan.body.flags, 64);

  // Simulated concurrent double-click rejection when draft.applying = true
  switchDrafts.get(draftId).applying = true;
  const dbl = await invoke(confirmId);
  assert.match(dbl.body.content, /请勿重复点击/);
  switchDrafts.get(draftId).applying = false;

  // Valid confirmation applies xhigh preference while keeping codex session intact
  const confirmed = await invoke(confirmId);
  assert.match(confirmed.body.embeds[0].title, /已更新任务配置/);
  assert.equal(store.findCloneByThread('thr-100').reasoning_effort, 'xhigh');
  assert.equal(store.readListenerState('codex-astra').thread_sessions['thr-100'].session_id, 'sess-c1');

  // Replay of already-applied confirm fails cleanly with one-click reopen button
  const replayed = await invoke(confirmId);
  assert.equal(replayed.body.flags, 64);
  assert.ok(replayed.body.components[0].components.some(b => b.custom_id === 'relay:switch:reopen'));
});

test('cross-engine smart handoff cleans managed temp only on target success, preserves user handoff.md, allows rollback on failure, and blocks cross-domain replay', async t => {
  const { store } = makeTempStore(t, 'relay-handoff-e2e-');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-handoff-work-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const cfgDomain = {
    agents: {
      'codex-astra': { runtime: 'codex-exec', trust_domain: 'work' },
      'grok-worker': { runtime: 'grok-cli', trust_domain: 'work', runtime_options: {} },
    },
  };
  const cloneId = 'codex-astra/h1';
  await store.upsertClone({
    clone_id: cloneId,
    owner: 'codex-astra',
    runtime_agent: 'codex-astra',
    channel_id: 'discord:thr-h1',
    thread_id: 'thr-h1',
    cwd: workDir,
    // Omit trust_domain on clone intentionally to verify inherited owner trust_domain via deliver({ config })!
    status: 'waiting',
  });

  // 1. Neither session nor handoff.md => readiness fails safely
  assert.equal(inspectHandoffReadiness({ config: cfgDomain, store, clone: getClone(store, cloneId) }).ready, false);

  // 2. Valid user handoff.md => readiness succeeds without LLM inference
  const userHandoff = path.join(workDir, 'handoff.md');
  fs.writeFileSync(userHandoff, '当前工作进度：正在排查支付回调重试逻辑，已完成幂等键校验，待补单测。');
  const readiness = inspectHandoffReadiness({ config: cfgDomain, store, clone: getClone(store, cloneId) });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.requiresInference, false);

  // Generate managed copy; original user handoff.md remains untouched
  const built = await buildManagedHandoff({ config: cfgDomain, store, clone: getClone(store, cloneId), toRuntime: 'grok-worker' });
  assert.equal(built.ok, true);
  assert.equal(store.isManagedHandoffPath(built.handoffPath), true);
  assert.notEqual(path.resolve(built.handoffPath), path.resolve(userHandoff));

  // Preserve old session, switch to grok-worker
  await store.writeListenerState('codex-astra', { thread_sessions: { 'thr-h1': { session_id: 'sess-old-codex' } } });
  await store.switchCloneRuntime(cloneId, {
    toRuntime: 'grok-worker',
    mode: 'summary',
    handoffPath: built.handoffPath,
    model: 'grok-4.7',
    managedHandoff: true,
    preserveSourceSession: true,
  });

  // Cross-domain / cross-clone / unmanaged replay guard
  const validRead = readValidatedManagedHandoff(store, getClone(store, cloneId), cfgDomain);
  assert.equal(validRead.ok, true);
  const wrongCloneRead = readValidatedManagedHandoff(store, { ...getClone(store, cloneId), clone_id: 'other/clone' }, cfgDomain);
  assert.equal(wrongCloneRead.ok, false);
  assert.equal(wrongCloneRead.reason, 'handoff_scope_mismatch');
  const wrongDomainRead = readValidatedManagedHandoff(store, { ...getClone(store, cloneId), trust_domain: 'family' }, cfgDomain);
  assert.equal(wrongDomainRead.ok, false);
  assert.equal(wrongDomainRead.reason, 'handoff_scope_mismatch');
  const outsidePathRead = readValidatedManagedHandoff(store, { ...getClone(store, cloneId), handoff_path: userHandoff }, cfgDomain);
  assert.equal(outsidePathRead.ok, false);
  assert.equal(outsidePathRead.reason, 'unmanaged_path_mismatch');

  // Simulated target failure: managed handoff file and source session MUST remain intact, and rollback restores lossless!
  class FailingTargetAdapter extends PushRuntimeAdapter {
    constructor() { super('grok-cli'); }
    async buildCommand() { return { bin: 'node', args: ['-e', 'process.stderr.write("boom"); process.exit(1)'] }; }
  }
  const failAdapter = new FailingTargetAdapter();
  await assert.rejects(() => failAdapter.deliver('grok-worker', cfgDomain.agents['grok-worker'], {
    id: 'f1', from: 'user', target: 'grok-worker', channel: 'discord:thr-h1', thread_id: 'thr-h1', body: 'continue',
  }, store, { awaitCompletion: true, config: cfgDomain }), /boom/);
  assert.equal(fs.existsSync(built.handoffPath), true);
  assert.equal(store.readListenerState('codex-astra').thread_sessions['thr-h1'].session_id, 'sess-old-codex');
  assert.equal(getClone(store, cloneId).pending_handoff, true);

  // Restore original session losslessly
  const restored = await store.restoreCloneFromFailedHandoff(cloneId);
  assert.equal(restored.runtime_agent, 'codex-astra');
  assert.equal(fs.existsSync(built.handoffPath), false);
  assert.equal(fs.existsSync(userHandoff), true);
  assert.equal(store.readListenerState('codex-astra').thread_sessions['thr-h1'].session_id, 'sess-old-codex');

  // Now simulate a SUCCEEDED target run: prompt gets [HANDOFF_CTX], managed temp deleted, old session pruned, user handoff.md still intact!
  const built2 = await buildManagedHandoff({
    config: cfgDomain,
    store,
    clone: getClone(store, cloneId),
    toRuntime: 'grok-worker',
    generateSummaryFn: async () => '当前工作进度：正在排查支付回调重试逻辑，已完成幂等键校验，待补单测。',
  });
  assert.equal(built2.ok, true);
  await store.switchCloneRuntime(cloneId, {
    toRuntime: 'grok-worker',
    mode: 'summary',
    handoffPath: built2.handoffPath,
    model: 'grok-4.7',
    managedHandoff: true,
    preserveSourceSession: true,
  });
  let seenPrompt = '';
  class SucceedingTargetAdapter extends PushRuntimeAdapter {
    constructor() { super('grok-cli'); }
    async buildCommand({ prompt }) {
      seenPrompt = prompt;
      return { bin: 'node', args: ['-e', 'console.log("TARGET_DONE")'] };
    }
  }
  const okAdapter = new SucceedingTargetAdapter();
  await okAdapter.deliver('grok-worker', { runtime: 'grok-cli', runtime_options: { output_format: 'text' } }, {
    id: 'ok1', from: 'user', target: 'grok-worker', channel: 'discord:thr-h1', thread_id: 'thr-h1', body: 'resume task',
  }, store, { awaitCompletion: true, config: cfgDomain });
  assert.match(seenPrompt, /\[HANDOFF_CTX\]/);
  assert.match(seenPrompt, /支付回调重试逻辑/);
  assert.equal(fs.existsSync(built2.handoffPath), false);
  assert.equal(fs.existsSync(userHandoff), true);
  assert.equal(getClone(store, cloneId).pending_handoff, false);
  assert.equal(store.readListenerState('codex-astra')?.thread_sessions?.['thr-h1'], undefined);

  assert.equal(validateHandoffContent('[PUSH_ERROR] failed').ok, false);
  assert.equal(validateHandoffContent('too short').ok, false);
});

test('busy pending_switch applies cleanly post-turn and migrates queued items across engines without losing messages', async t => {
  const { store } = makeTempStore(t, 'relay-pending-switch-');
  const cloneId = 'codex-astra/q1';
  await store.upsertClone({
    clone_id: cloneId,
    owner: 'codex-astra',
    runtime_agent: 'codex-astra',
    channel_id: 'discord:thr-q1',
    thread_id: 'thr-q1',
    status: 'waiting',
  });
  await store.writeListenerState('codex-astra', { thread_sessions: { 'thr-q1': { session_id: 'sess-q1' } } });
  await store.setPendingCloneSwitch(cloneId, { kind: 'cross_engine', toRuntime: 'agy-claude', model: neon, orchestrator_planner: high, reasoning_effort: '' });

  let switchedHookCount = 0;
  class BusyRunAdapter extends PushRuntimeAdapter {
    constructor() { super('codex-exec'); }
    async buildCommand({ items }) {
      // Queue a follow-up item for the SAME thread while turn 1 is executing
      if (items[0].id === 'turn-1') {
        store.enqueue('codex-astra', {
          id: 'turn-2',
          from: 'user',
          target: 'codex-astra',
          channel: 'discord:thr-q1',
          thread_id: 'thr-q1',
          body: 'next step after switch',
        });
      }
      return { bin: 'node', args: ['-e', 'console.log("TURN_OK")'] };
    }
  }
  const adapter = new BusyRunAdapter();
  const cfg = {
    agents: {
      'codex-astra': { runtime: 'codex-exec' },
      'agy-claude': { runtime: 'agy-cli' },
    },
  };
  await adapter.deliver('codex-astra', cfg.agents['codex-astra'], {
    id: 'turn-1',
    from: 'user',
    target: 'codex-astra',
    channel: 'discord:thr-q1',
    thread_id: 'thr-q1',
    body: 'finish current turn',
  }, store, {
    awaitCompletion: true,
    config: cfg,
    onPendingCrossEngineSwitch: async ({ clone, pendingSwitch }) => {
      switchedHookCount += 1;
      return applyPendingCrossEngineSwitch({
        config: cfg,
        store,
        clone,
        pendingSwitch,
        generateSummaryFn: async () => '目标：继续完成队列迁移任务；进展：第1轮已结束，准备由新引擎处理第2轮。',
      });
    },
  });

  assert.equal(switchedHookCount, 1);
  const updatedClone = getClone(store, cloneId);
  assert.equal(updatedClone.runtime_agent, 'agy-claude');
  assert.equal(updatedClone.model, neon);
  assert.equal(updatedClone.orchestrator_planner, high);
  assert.equal(updatedClone.pending_switch, null);
  assert.equal(store.isManagedHandoffPath(updatedClone.handoff_path), true);

  // Queued turn-2 must have moved cleanly from codex-astra queue to agy-claude queue!
  const codexQueue = store.drain('codex-astra', 100);
  const agyQueue = store.drain('agy-claude', 100);
  assert.equal(codexQueue.some(q => q.id === 'turn-2'), false);
  assert.equal(agyQueue.some(q => q.id === 'turn-2'), true);

  // Archive cleanup removes unused managed handoff file cleanly
  await store.archiveClone(cloneId);
  assert.equal(fs.existsSync(updatedClone.handoff_path), false);
});

test('switch draft recovers across daemon reload, renews sliding 15m TTL, invalidates on config change, guards rapid clicks, and offers one-click reopen', async t => {
  const { stateDir, store: storeA } = makeTempStore(t, 'relay-switch-reload-');
  const makeConfig = (allowedModels = ['gpt-6.3-astra', 'gpt-6.4-sol']) => ({
    users: { owner1: { role: 'Owner', allowed_agents: ['*'] }, attacker: { allowed_agents: ['*'] } },
    channels: { discord: { slash_commands: { owner_users: ['owner1'] } } },
    agents: {
      'codex-astra': { runtime: 'codex-exec', runtime_options: { allowed_models: allowedModels } },
      'agy-claude': { runtime: 'agy-cli' },
      'grok-worker': { runtime: 'grok-cli' },
    },
  });
  await storeA.upsertClone({
    clone_id: 'codex-astra/live-1',
    owner: 'codex-astra',
    runtime_agent: 'codex-astra',
    channel_id: 'thr-live',
    thread_id: 'thr-live',
    status: 'waiting',
  });
  await storeA.writeListenerState('codex-astra', { thread_sessions: { 'thr-live': { session_id: 'sess-live' } } });

  const catalogFn = (delays = {}) => async (agentId) => {
    const ms = delays[agentId] || 0;
    if (ms > 0) await new Promise(r => setTimeout(r, ms));
    if (agentId === 'agy-claude') {
      return {
        agentId, runtime: 'agy-cli', source: 'mock', defaultModel: 'gemini-4-carbon-medium',
        models: [{ id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (medium)', efforts: [], embeddedEffort: 'medium', isDefault: true }],
      };
    }
    if (agentId === 'grok-worker') {
      return {
        agentId, runtime: 'grok-cli', source: 'mock', defaultModel: 'grok-4.7',
        models: [{ id: 'grok-4.7', label: 'grok-4.7', efforts: [], embeddedEffort: '', isDefault: true }],
      };
    }
    return {
      agentId, runtime: 'codex-exec', source: 'mock', defaultModel: 'gpt-6.3-astra',
      models: [
        { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', embeddedEffort: '', isDefault: true },
        { id: 'gpt-6.4-sol', label: 'gpt-6.4-sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', embeddedEffort: '', isDefault: false },
      ],
    };
  };

  const runOnProcess = async ({ store, switchDrafts, cfg, name, values, user = 'owner1', channel_id = 'thr-live', delays }) => {
    const calls = [];
    const component = name.startsWith('relay:');
    await handleDiscordInteraction({
      initConfig: cfg,
      store,
      botBindings: [{ agent: 'codex-astra' }],
      switchDrafts,
      getCatalogFn: catalogFn(delays),
      buildHandoffFn: async ({ store: s, clone }) => {
        fs.mkdirSync(s.managedHandoffsDir(), { recursive: true });
        const hp = path.join(s.managedHandoffsDir(), 'handoff-reloaded.md');
        fs.writeFileSync(hp, '<!-- AGENT_RELAY_HANDOFF ' + JSON.stringify({
          clone_id: clone.clone_id, thread_id: clone.thread_id, trust_domain: 'default',
        }) + ' -->\n目标：验证跨重启交接。\n');
        return { ok: true, handoffPath: hp, managed: true, mode: 'session_summary', bytes: 64 };
      },
      interaction: {
        id: 'ix-' + Math.random().toString(36).slice(2, 7),
        application_id: 'app1',
        token: 'tok1',
        user: { id: user },
        channel_id,
        type: component ? 3 : 2,
        data: component ? { custom_id: name, values } : { name },
      },
      rest: async (method, route, _t, body) => { calls.push({ method, route, body }); return { ok: true }; },
    });
    const patch = calls.findLast(c => c.method === 'PATCH');
    return { calls, patch: patch?.body || null, body: patch ? patch.body : calls[0]?.body?.data };
  };

  // Control fake clock for sliding TTL testing
  let fakeNow = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => fakeNow);

  const cfg1 = makeConfig();
  // 1. Process A opens /switch
  const p0 = await runOnProcess({ store: storeA, switchDrafts: new Map(), cfg: cfg1, name: 'switch' });
  const modMenu = p0.body.components[1].components[0].custom_id;
  const draftId = /relay:switch:mod:([a-f0-9]{12}):/.exec(modMenu)[1];

  // 2. Simulate daemon reload right after 20s: brand new storeB + brand new empty Map!
  fakeNow += 20_000;
  const storeB = new RelayStateStore({ stateDir, quietStdout: true });
  const draftsB = new Map();

  // Unauthorized user denied & does NOT erase owner draft
  const badActor = await runOnProcess({ store: storeB, switchDrafts: draftsB, cfg: cfg1, name: modMenu, values: ['gpt-6.4-sol'], user: 'attacker' });
  assert.equal(badActor.body.flags, 64);
  assert.ok(storeB.readSwitchDrafts({ now: fakeNow })[draftId]);

  // Owner selects Sol on reloaded daemon process B -> preview MUST update cleanly to gpt-6.4-sol!
  const pSol = await runOnProcess({ store: storeB, switchDrafts: draftsB, cfg: cfg1, name: modMenu, values: ['gpt-6.4-sol'] });
  assert.match(pSol.body.embeds[0].description, /gpt-6\.3-astra（默认） → \*\*gpt-6\.4-sol\*\*/);

  // 3. Sliding 15m TTL: +10m -> valid click renews; +10m again (20m total, 10m idle) -> still valid & applies!
  fakeNow += 10 * 60 * 1000;
  const effMenu = pSol.body.components[2].components[0].custom_id;
  const pEff = await runOnProcess({ store: storeB, switchDrafts: draftsB, cfg: cfg1, name: effMenu, values: ['high'] });
  assert.match(pEff.body.embeds[0].description, /高（high）/);

  fakeNow += 10 * 60 * 1000; // 20m20s since open, only 10m since last action!
  const storeC = new RelayStateStore({ stateDir, quietStdout: true });
  const applyBtn = pEff.body.components.flatMap(r => r.components).find(b => b.label?.includes('应用更改')).custom_id;
  const applied = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: applyBtn });
  assert.match(applied.body.embeds[0].title, /已更新任务配置/);
  assert.equal(storeC.findCloneByThread('thr-live').model, 'gpt-6.4-sol');
  assert.equal(storeC.findCloneByThread('thr-live').reasoning_effort, 'high');

  // 4. Hard expiry (>15m idle) -> clear notice + one-click reopen, reopen does NOT auto-apply
  const pExp0 = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: 'switch' });
  const engExp = pExp0.body.components[0].components[0].custom_id;
  fakeNow += 16 * 60 * 1000;
  const expiredRes = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: engExp, values: ['grok-worker'] });
  assert.equal(expiredRes.body.flags, 64);
  assert.match(expiredRes.body.content, /15 分钟/);
  assert.equal(expiredRes.body.components[0].components[0].custom_id, 'relay:switch:reopen');
  assert.equal(storeC.findCloneByThread('thr-live').runtime_agent, 'codex-astra');

  // Click reopen -> opens fresh clean card anchored to current live clone (gpt-6.4-sol)
  const reopened = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: 'relay:switch:reopen' });
  assert.match(reopened.body.embeds[0].title, /调整当前任务引擎与模型/);
  assert.equal(storeC.findCloneByThread('thr-live').runtime_agent, 'codex-astra');

  // 5. Config change across reload invalidates draft safely with reopen button
  const cfgChanged = makeConfig(['gpt-6.3-astra']); // removed gpt-6.4-sol
  const engReopened = reopened.body.components[0].components[0].custom_id;
  const cfgInvalid = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfgChanged, name: engReopened, values: ['grok-worker'] });
  assert.equal(cfgInvalid.body.flags, 64);
  assert.match(cfgInvalid.body.content, /配置已在重载后变更/);
  assert.equal(cfgInvalid.body.components[0].components[0].custom_id, 'relay:switch:reopen');

  // A privilege change also invalidates the draft when the target list stays identical.
  const card = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: 'relay:switch:reopen' });
  const scoped = makeConfig();
  scoped.agents['grok-worker'].allowed_owners = ['codex-astra'];
  const invalid = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: scoped,
    name: card.body.components[0].components[0].custom_id, values: ['grok-worker'] });
  assert.match(invalid.body.content, /配置已在重载后变更/);

  // 6. Slow engine switch immediately disables stale controls with loading panel, rejects stale clicks, and fast click on latest card supersedes cleanly
  const pRace = await runOnProcess({ store: storeC, switchDrafts: new Map(), cfg: cfg1, name: 'switch' });
  const engRace = pRace.body.components[0].components[0].custom_id;
  const oldModRace = pRace.body.components[1].components[0].custom_id;
  const oldApplyRace = pRace.body.components.flatMap(r => r.components).find(b => b.custom_id?.startsWith('relay:switch:apply:')).custom_id;
  const raceDraftId = /relay:switch:eng:([a-f0-9]{12}):/.exec(engRace)[1];
  const draftsRace = new Map();
  const slowClick = runOnProcess({
    store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: engRace, values: ['agy-claude'],
    delays: { 'agy-claude': 120 },
  });
  await new Promise(r => setTimeout(r, 15));
  // Stale seq=1 model/engine/apply controls are immediately rejected while new engine loads
  const staleModClick = await runOnProcess({ store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: oldModRace, values: ['gpt-6.4-sol'] });
  assert.equal(staleModClick.body.flags, 64);
  assert.match(staleModClick.body.content, /已更新|已过期/);
  const staleApplyClick = await runOnProcess({ store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: oldApplyRace });
  assert.equal(staleApplyClick.body.flags, 64);
  assert.match(staleApplyClick.body.content, /已更新|已过期/);
  // Fast click arrives via loading card's seq=2 engine menu
  const fastClick = runOnProcess({
    store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: `relay:switch:eng:${raceDraftId}:1:2`, values: ['grok-worker'],
    delays: { 'grok-worker': 5 },
  });
  const [slowOut, fastOut] = await Promise.all([slowClick, fastClick]);
  const loadingAck = slowOut.calls[0]?.body;
  assert.equal(loadingAck.type, 7);
  assert.equal(loadingAck.data.components[0].components[0].disabled, undefined);
  assert.equal(loadingAck.data.components[1].components[0].disabled, true);
  assert.equal(loadingAck.data.components[2].components[0].disabled, true);
  assert.equal(loadingAck.data.components[3].components[0].disabled, true);
  assert.equal(slowOut.patch, null, 'superseded slow click must skip PATCH @original');
  assert.ok(fastOut.patch, 'latest fast click updates card cleanly');
  assert.match(fastOut.body.embeds[0].description, /Grok Build/);
  assert.equal(storeC.readSwitchDrafts({ now: fakeNow })[raceDraftId].engine, 'grok-worker');

  // Stale apply seq (1) rejected, latest seq applies grok-worker cleanly!
  const staleApply = await runOnProcess({ store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: `relay:switch:apply:${raceDraftId}:1` });
  assert.equal(staleApply.body.flags, 64);
  const latestApplyBtn = fastOut.body.components.flatMap(r => r.components).find(b => b.label?.includes('应用更改')).custom_id;
  const okSwitch = await runOnProcess({ store: storeC, switchDrafts: draftsRace, cfg: cfg1, name: latestApplyBtn });
  assert.match(okSwitch.body.embeds[0].title, /已更新任务配置/);
  assert.equal(storeC.findCloneByThread('thr-live').runtime_agent, 'grok-worker');
});

const neon = 'gemini-pro-orchestrator-neon';
const medium = 'gemini-4-neon-medium';
const high = 'gemini-4-neon-high';

function switchFixture(t) {
  const { store, stateDir } = makeTempStore(t);
  const binding = { agent: 'desktop', channel_id: 'main', bot_token_ref: 'test' };
  const initConfig = {
    users: { admin: { role: 'Owner', allowed_agents: ['*'] }, reader: { allowed_agents: ['*'] } },
    channels: { discord: { bindings: [binding], slash_commands: { owner_users: ['admin'] } } },
    agents: {
      desktop: { runtime: 'wait-queue', name: 'Desktop', conversation_id: 'ref-test', trust_domain: 'default' },
      worker: { runtime: 'agy-cli' },
    },
  };
  const catalog = { runtime: 'agy-cli', defaultModel: medium, models: parseAgyModelsOutput([
    neon, 'gemini-pro-orchestrator', medium, high, 'gemini-4-neon-xhigh',
    'gemini-4-carbon-low', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-high', 'standalone',
  ].map(id => id + '\t' + id).join('\n')) };
  const invoke = async (name = 'switch', value, channel_id = 'task', user = 'admin', active = binding) => {
    const calls = [];
    const component = name !== 'switch';
    const result = await handleDiscordInteraction({
      initConfig, store, botBindings: [active], switchDrafts: new Map(), getCatalogFn: async () => catalog,
      interaction: {
        id: 'ix', application_id: 'app', token: 'tok', user: { id: user }, channel_id,
        type: component ? 3 : 2, data: component ? { custom_id: name, values: value ? [value] : undefined } : { name },
      },
      rest: async (method, route, token, body) => { calls.push(body); return { ok: true }; },
    });
    return { ...(calls.at(-1).data || calls.at(-1)), authorized: result.authorized };
  };
  return { store, stateDir, invoke, initConfig, catalog, binding };
}

const control = (card, action) => card.components.flatMap(row => row.components)
  .find(c => c.custom_id.startsWith('relay:switch:' + action + ':'));
const task = { clone_id: 'worker/a', owner: 'worker', runtime_agent: 'worker', channel_id: 'task', thread_id: 'task', status: 'waiting' };

test('desktop switch is private, read-only and scoped to the active bot', async t => {
  const { store, invoke, binding } = switchFixture(t);
  const techLeakRe = /PID|wait-queue|listening|busy_grace|conversation:\/\/|ref-test|安全域|trust_domain/i;
  await store.writeListenerState('desktop', { pid: process.pid, armed_at: Date.now() });
  const card = await invoke('switch', null, 'main');
  assert.equal(card.flags, 64);
  assert.equal(card.components, undefined);
  assert.equal(card.embeds[0].title, 'Desktop 主频道 · 只读');
  assert.match(card.embeds[0].description, /Desktop · AGY 桌面版 · 在线.*当前模型请在 AGY 桌面端查看或切换.*要单独调整分身，请在任务 Thread 中使用 \/switch/s);
  assert.doesNotMatch(card.embeds[0].title + '\n' + card.embeds[0].description, techLeakRe);

  await store.writeListenerState('desktop', { busy_until: Date.now() + 30_000 });
  const busyCard = await invoke('switch', null, 'main');
  assert.match(busyCard.embeds[0].description, /AGY 桌面版 · 处理中/);
  assert.doesNotMatch(busyCard.embeds[0].description, techLeakRe);

  await store.writeListenerState('desktop', { busy_until: Date.now() - 1000 });
  const offlineCard = await invoke('switch', null, 'main');
  assert.match(offlineCard.embeds[0].description, /AGY 桌面版 · 离线/);

  assert.match((await invoke('switch', null, 'main', 'reader')).content, /仅 Owner/);
  assert.match((await invoke('switch', null, 'other')).content, /未绑定/);
  assert.match((await invoke('switch', null, 'main', 'admin', { ...binding, bot_token_ref: 'other' })).content, /未绑定/);
  binding.enabled = false;
  assert.match((await invoke('switch', null, 'main')).content, /未绑定/);
});

test('coordinator bot /switch reads peer desktop and CLI main channels safely without mutations or cross-guild leaks', async t => {
  const { store, initConfig } = switchFixture(t);
  let catalogCalls = 0;
  initConfig.watchdog = { notify_agent: 'coord' };
  initConfig.users.restricted = { role: 'owner', allowed_agents: ['coord', 'desktop', 'cli-fixed'] };
  initConfig.channels.discord.slash_commands.owner_users = ['admin', 'restricted'];
  const coordBinding = { agent: 'coord', channel_id: 'ch-coord', bot_token_ref: 'tok-coord', enabled: true };
  const bulmaLikeBinding = { agent: 'desktop-b', channel_id: 'ch-b', bot_token_ref: 'tok-b', enabled: true, allowed_roles: ['Owner'] };
  const cliFixedBinding = { agent: 'cli-fixed', channel_id: 'ch-cli-fixed', bot_token_ref: 'tok-c', enabled: true };
  const cliUnfixedBinding = { agent: 'cli-unfixed', channel_id: 'ch-cli-unfixed', bot_token_ref: 'tok-d', enabled: true };
  const ambigA = { agent: 'desktop', channel_id: 'ch-ambig', bot_token_ref: 'tok-x', enabled: true };
  const ambigB = { agent: 'desktop-b', channel_id: 'ch-ambig', bot_token_ref: 'tok-y', enabled: true };
  const disabledBinding = { agent: 'desktop-b', channel_id: 'ch-disabled', bot_token_ref: 'tok-z', enabled: false };
  initConfig.channels.discord.bindings = [
    coordBinding, bulmaLikeBinding, cliFixedBinding, cliUnfixedBinding, ambigA, ambigB, disabledBinding,
  ];
  initConfig.agents = {
    coord: { runtime: 'wait-queue', name: '协调员', trust_domain: 'personal' },
    'desktop-b': { runtime: 'wait-queue', name: '🧪 桌面成员B', trust_domain: 'personal' },
    desktop: { runtime: 'wait-queue', name: '桌面成员A', trust_domain: 'personal' },
    'cli-fixed': { runtime: 'agy-cli', name: 'CLI固定', trust_domain: 'personal', runtime_options: { model: 'gemini-4-neon-high', reasoning_effort: 'high' } },
    'cli-unfixed': { runtime: 'agy-cli', name: 'CLI未固定', trust_domain: 'family_restricted' },
    worker: { runtime: 'agy-cli' },
  };
  const channelGuilds = new Map([
    ['ch-coord', 'g1'], ['ch-b', 'g1'], ['ch-cli-fixed', 'g1'], ['ch-cli-unfixed', 'g1'],
    ['ch-ambig', 'g1'], ['ch-disabled', 'g1'], ['ch-other-guild', 'g2'],
  ]);
  const call = async ({ channel_id, guild_id = 'g1', user = 'admin', botBindings = [coordBinding], custom_id = '', map = channelGuilds, resolveChannelGuildFn } = {}) => {
    const calls = [];
    const component = Boolean(custom_id);
    const res = await handleDiscordInteraction({
      initConfig, store, botBindings, channelGuilds: map, switchDrafts: new Map(),
      ...(resolveChannelGuildFn ? { resolveChannelGuildFn } : {}),
      getCatalogFn: async () => { catalogCalls++; throw new Error('catalog must not run'); },
      interaction: {
        id: 'ix', application_id: 'app', token: 'tok', user: { id: user }, channel_id,
        ...(guild_id ? { guild_id } : {}),
        type: component ? 3 : 2,
        data: component ? { custom_id } : { name: 'switch' },
        ...(component ? { message: { flags: 64, channel_id, components: [[{ type: 1, components: [{ type: 2, custom_id }] }][0]] } } : {}),
      },
      rest: async (_m, _r, _t, body) => { calls.push(body); return { ok: true }; },
    });
    return { res, body: calls.at(-1)?.data || calls.at(-1) };
  };

  const forbiddenDetails = /PID|wait-queue|listening|conversation:\/\/|安全域|agy-cli/i;
  for (const ch of ['ch-coord', 'ch-b', 'ch-cli-fixed', 'ch-cli-unfixed']) {
    const out = await call({ channel_id: ch });
    assert.equal(out.res.handled, true);
    assert.equal(out.body.flags, 64);
    assert.equal(out.body.components, undefined);
    assert.match(out.body.embeds[0].title, /主频道 · 只读$/);
    assert.doesNotMatch(out.body.embeds[0].title + '\n' + out.body.embeds[0].description, forbiddenDetails);
  }
  const bCard = await call({ channel_id: 'ch-b' });
  assert.equal(bCard.body.embeds[0].title, '🧪 桌面成员B 主频道 · 只读');
  assert.match(bCard.body.embeds[0].description, /🧪 桌面成员B · AGY 桌面版 · (在线|离线|处理中|状态未知).*当前模型请在 AGY 桌面端查看或切换.*要单独调整分身，请在任务 Thread 中使用 \/switch/s);
  const fixedCard = await call({ channel_id: 'ch-cli-fixed' });
  assert.equal(fixedCard.body.embeds[0].title, 'CLI固定 主频道 · 只读');
  assert.match(fixedCard.body.embeds[0].description, /CLI固定 · AGY CLI · 就绪.*默认模型：gemini-4-neon-high（仅配置默认值，非实际运行回执）.*默认思考强度：高（high）（仅配置默认值）.*要单独调整分身，请在任务 Thread 中使用 \/switch/s);
  const unfixedCard = await call({ channel_id: 'ch-cli-unfixed' });
  assert.equal(unfixedCard.body.embeds[0].title, 'CLI未固定 主频道 · 只读');
  assert.match(unfixedCard.body.embeds[0].description, /CLI未固定 · AGY CLI · 就绪.*默认模型：未固定（实际运行模型未单独回传，不猜测）.*要单独调整分身，请在任务 Thread 中使用 \/switch/s);

  // Rejections: non-coordinator bot, non-owner, DM, cross-guild, unmapped channel, ambiguous, disabled, denied target, forged button
  assert.match((await call({ channel_id: 'ch-b', botBindings: [cliFixedBinding] })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-b', user: 'reader' })).body.content, /仅 Owner/);
  assert.match((await call({ channel_id: 'ch-b', guild_id: '' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-b', guild_id: 'g2' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-other-guild', guild_id: 'g2' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-ambig' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-disabled' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-cli-unfixed', user: 'restricted' })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-b', custom_id: 'relay:switch:apply:123456789012:1' })).body.content, /已失效|参数无效/);

  // Partial channelGuilds cache containing ONLY coordinator's channel: verifies uncached target using target's own binding, caches, and fails closed on mismatch/error
  const partialGuilds = new Map([['ch-coord', 'g1']]);
  const verifiedCalls = [];
  const resolveMock = async ({ binding, channelId }) => {
    verifiedCalls.push({ agent: binding.agent, token: binding.bot_token_ref, channelId });
    return channelId === 'ch-cli-fixed' ? 'g2' : channelId === 'ch-b' ? 'g1' : '';
  };
  const partialOk = await call({ channel_id: 'ch-b', map: partialGuilds, resolveChannelGuildFn: resolveMock });
  assert.equal(partialOk.body.flags, 64);
  assert.match(partialOk.body.embeds[0].description, /🧪 桌面成员B/);
  assert.equal(verifiedCalls.length, 1);
  assert.deepEqual(verifiedCalls[0], { agent: 'desktop-b', token: 'tok-b', channelId: 'ch-b' });
  // Second call hits cached partialGuilds without re-querying
  await call({ channel_id: 'ch-b', map: partialGuilds, resolveChannelGuildFn: resolveMock });
  assert.equal(verifiedCalls.length, 1);
  assert.match((await call({ channel_id: 'ch-cli-fixed', map: partialGuilds, resolveChannelGuildFn: resolveMock })).body.content, /未绑定/);
  assert.match((await call({ channel_id: 'ch-cli-unfixed', map: partialGuilds, resolveChannelGuildFn: resolveMock })).body.content, /未绑定/);
  assert.equal(catalogCalls, 0);
});

test('AGY menus group exact variants, filter planners, and cancel without mutation', async t => {
  const { store, invoke, initConfig, catalog } = switchFixture(t);
  await store.upsertClone({ ...task, model: medium });
  let card = await invoke();
  const pick = async (action, value) => card = await invoke(control(card, action).custom_id, value);
  const models = control(card, 'mod').options;
  assert.equal(models.filter(o => /Orchestrator/.test(o.label)).length, 1);
  assert.equal(models.filter(o => /Orchestrator.*高耗/.test(o.label)).length, 0);
  assert.ok(models.some(o => o.value === 'standalone'));
  await pick('mod', 'claude-sonnet-5-5');
  await pick('eff', 'high');
  assert.match(card.embeds[0].description, /claude-sonnet-5-5-high/);
  await pick('mod', '__orchestrator__');
  assert.equal(card.components.length, 5);
  assert.match(card.embeds[0].description, /配置期望.*Planner 主模型.*Executor 执行模型：自动.*实际运行回执/s);
  assert.deepEqual(control(card, 'planm').options.map(o => o.value), ['neon', 'carbon']);
  await pick('planm', 'carbon');
  assert.deepEqual(control(card, 'plane').options.map(o => o.value), ['low']);
  await pick('cancel');
  assert.equal(getClone(store, task.clone_id).model, medium);
  const agentCfg = initConfig.agents.worker;
  agentCfg.runtime_options = { allowed_models: [neon, medium, high, 'gemini-pro-orchestrator'], allowed_efforts: ['medium'] };
  card = await invoke();
  await pick('mod', '__orchestrator__');
  assert.deepEqual(control(card, 'planm').options.map(o => o.value), ['neon']);
  assert.deepEqual(control(card, 'plane').options.map(o => o.value), ['medium']);
  assert.equal(checkSameEngineOverrideCompatibility('agy-cli', {
    model: neon, orchestratorPlanner: high, agentCfg, catalog,
  }).ok, false);
});

test('planner-only edits survive draft reload, require fresh confirmation, queue, apply and restore in isolation', async t => {
  const { store, invoke, initConfig, stateDir } = switchFixture(t);
  await store.upsertClone({ ...task, model: neon, orchestrator_planner: medium, status: 'running' });
  await store.upsertClone({ ...task, clone_id: 'worker/b', thread_id: 'other', channel_id: 'other', model: 'standalone' });
  const sibling = getClone(store, 'worker/b');
  await store.setThreadDormancy({ threadId: task.channel_id, archived: true });
  let card = await invoke();
  const click = async (action, value) => card = await invoke(control(card, action).custom_id, value);
  assert.ok(control(card, 'step2').disabled);
  await click('plane', 'high');
  assert.ok(!control(card, 'step2').disabled);
  const menu = control(card, 'plane').custom_id;
  await click('step2');
  const stale = control(card, 'confirm').custom_id;
  card = await invoke(menu, 'xhigh');
  assert.match((await invoke(stale)).content, /过期/);
  await click('plane', 'high');
  assert.match((await invoke(control(card, 'step2').custom_id.replace(':step2:', ':confirm:'))).content, /二次确认/);
  await click('step2');
  await click('confirm');
  const clone = () => getClone(store, task.clone_id);
  assert.equal(clone().pending_switch.orchestrator_planner, high);
  assert.equal(clone().dormant, true);
  await store.setThreadDormancy({ threadId: task.channel_id });
  assert.equal(clone().dormant, false);
  card = await invoke();
  await click('unqueue');
  assert.equal(clone().pending_switch, null);
  card = await invoke();
  await click('plane', 'high');
  await click('step2');
  await click('confirm');
  class Fake extends PushRuntimeAdapter {
    async buildCommand({ items }) {
      assert.equal(items[0].meta.runtime_overrides.orchestrator_planner, medium);
      return { bin: process.execPath, args: ['-e', 'console.log("ok")'] };
    }
  }
  await new Fake('agy-cli').deliver('worker', initConfig.agents.worker,
    { id: 'turn', from: 'user', target: 'worker', channel: 'discord:task', thread_id: 'task', body: 'test' },
    store, { awaitCompletion: true, config: initConfig });
  assert.equal(clone().pending_switch, null);
  assert.equal(getClone(new RelayStateStore({ stateDir }), task.clone_id).orchestrator_planner, high);
  await store.switchCloneRuntime(task.clone_id, { toRuntime: 'next', mode: 'fresh', preserveSourceSession: true });
  assert.equal(clone().handoff_source_orchestrator_planner, high);
  assert.equal(clone().orchestrator_planner, '');
  await store.restoreCloneFromFailedHandoff(task.clone_id);
  assert.equal(clone().orchestrator_planner, high);
  assert.deepEqual(getClone(store, 'worker/b'), sibling);
});

test('AGY planner uses inline settings without effort or file mutation and rejects invalid IDs', async t => {
  const { stateDir } = makeTempStore(t);
  const adapter = new AgyCliRuntimeAdapter();
  const build = (planner, settings) => adapter.buildCommand({
    agentCfg: { runtime_options: { model: neon, effort: 'high', settings, allowed_models: [neon, high] } },
    items: [{ meta: { runtime_overrides: { orchestrator_planner: planner } } }], prompt: 'test',
  });
  assert.deepEqual((await build(high)).args, ['--model', neon, '--settings', JSON.stringify({ orchestrator: { planner: high } }), '-p=test']);
  const file = path.join(stateDir, 'settings.json');
  const json = '{"other":true,"orchestrator":{"existing":1}}';
  fs.writeFileSync(file, json);
  for (const settings of [file, json]) {
    assert.deepEqual(JSON.parse((await build(high, settings)).args[3]), { other: true, orchestrator: { existing: 1, planner: high } });
  }
  assert.equal(fs.readFileSync(file, 'utf8'), json);
  for (const bad of [medium, neon, '../bad']) await assert.rejects(build(bad), /orchestrator_planner/);
});

test('planner families require both allowed entries, and pagination stays inside the model row', async t => {
  const { catalog, invoke, store } = switchFixture(t);
  assert.equal(inferAgyOrchestratorModelId(high), neon);
  assert.equal(inferAgyOrchestratorModelId('carbon'), 'gemini-pro-orchestrator');
  assert.equal(resolveAgyPlannerFamily(neon.toUpperCase()), 'neon');
  assert.equal(resolveAgyPlannerFamily('standalone'), '');
  const hidden = buildAgySwitchPresentation(catalog, { allowed_models: [neon, 'gemini-4-carbon-low'] });
  assert.deepEqual(hidden.planners, []);
  assert.deepEqual(hidden.models.map(m => m.id), ['gemini-4-carbon']);
  catalog.models.push(...Array.from({ length: 30 }, (_, i) => ({ id: 'extra-' + i })));
  await store.upsertClone({ ...task, model: medium });
  const initial = control(await invoke(), 'mod');
  const next = await invoke(initial.custom_id, '__orchestrator__');
  const second = await invoke(control(next, 'mod').custom_id, '__optnext:2');
  assert.equal(second.components.length, 5);
  assert.ok(control(second, 'mod').options.length <= 25);
  assert.match(control(second, 'mod').custom_id, /:2:\d+$/);
  assert.equal(control(second, 'plane').options.find(o => o.default).value, 'medium');
});

test('immediate planner confirmation persists only on the selected clone and clears on normal selection', async t => {
  const { store, invoke } = switchFixture(t);
  await store.upsertClone({ ...task, model: medium });
  let card = await invoke();
  const click = async (action, value) => card = await invoke(control(card, action).custom_id, value);
  await click('mod', '__orchestrator__');
  await click('plane', 'high');
  await click('step2');
  assert.equal(getClone(store, task.clone_id).model, medium);
  await click('confirm');
  assert.equal(getClone(store, task.clone_id).orchestrator_planner, high);
  card = await invoke();
  await click('mod', 'gemini-4-neon');
  await click('eff', 'medium');
  await click('apply');
  assert.equal(getClone(store, task.clone_id).model, medium);
  assert.equal(getClone(store, task.clone_id).orchestrator_planner, '');
});

test('switch engine lock: cache-hit instant type-7 update, failure recovery with back button, and superseded failure isolation', async t => {
  clearSwitchCatalogCache();
  t.after(() => clearSwitchCatalogCache());
  const binDir = makeFakeBinDir(t);
  const codexBin = makeExecutable(binDir, 'codex', `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
  if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { data: [
    { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
  ] } }) + '\\n');
});
`);
  const grokBin = makeExecutable(binDir, 'grok', `#!/usr/bin/env node
if (process.argv[2] === 'models') process.stdout.write('Default model: grok-4.7\\n* grok-4.7 (default)\\n');
`);
  const { store } = makeTempStore(t, 'relay-switch-cache-');
  const cfg = {
    users: { owner1: { role: 'owner', allowed_agents: ['*'] } },
    channels: { discord: { bindings: [{ agent: 'main-lead', channel_id: 'ch-1', bot_token_ref: 'tok-1' }] } },
    agents: {
      'main-lead': { runtime: 'wait-queue', trust_domain: 'work' },
      'codex-astra': { runtime: 'codex-exec', trust_domain: 'work', runtime_options: { command: codexBin, model: 'gpt-6.3-astra', reasoning_effort: 'medium' } },
      'grok-worker': { runtime: 'grok-cli', trust_domain: 'work', runtime_options: { command: grokBin, model: 'grok-4.7' } },
    },
  };
  await store.upsertClone({ clone_id: 'main-lead/cache-1', owner: 'main-lead', runtime_agent: 'codex-astra', thread_id: 'thr-cache', channel_id: 'thr-cache', trust_domain: 'work', status: 'waiting' });

  // Warm catalog cache for both engines cleanly
  await getEngineCatalog('codex-astra', cfg.agents['codex-astra'], { config: cfg });
  await getEngineCatalog('grok-worker', cfg.agents['grok-worker'], { config: cfg });

  const drafts = new Map();
  const fireReal = async (actionOrCmd, value) => {
    const calls = [];
    const comp = actionOrCmd !== 'switch';
    await handleDiscordInteraction({
      initConfig: cfg, store, botBindings: [{ agent: 'main-lead' }], switchDrafts: drafts,
      interaction: {
        id: 'ix-' + Math.random().toString(36).slice(2, 7),
        application_id: 'app1', token: 'tok1', user: { id: 'owner1' }, channel_id: 'thr-cache',
        type: comp ? 3 : 2, data: comp ? { custom_id: actionOrCmd, values: value ? [value] : undefined } : { name: 'switch' },
      },
      rest: async (method, route, _t, body) => { calls.push({ method, route, body }); return { ok: true }; },
    });
    const patch = calls.findLast(c => c.method === 'PATCH');
    return { calls, ack: calls[0]?.body, body: patch ? patch.body : calls[0]?.body?.data };
  };

  const openRes = await fireReal('switch');
  const engId = openRes.body.components[0].components[0].custom_id;
  // Cache-hit engine switch responds in 1 round-trip with type 7 and full panel (0 PATCH calls)
  const hitRes = await fireReal(engId, 'grok-worker');
  assert.equal(hitRes.calls.length, 1);
  assert.equal(hitRes.ack.type, 7);
  assert.match(hitRes.body.embeds[0].description, /Codex → \*\*Grok Build\*\*/);
  assert.match(hitRes.body.components[0].components[0].custom_id, /:2$/);

  // Failure recovery & superseded error isolation with custom catalog fn
  const runFailingSwitch = async (mode, overrides = {}) => {
    const calls = [];
    const comp = overrides.name !== 'switch';
    await handleDiscordInteraction({
      initConfig: cfg, store, botBindings: [{ agent: 'main-lead' }], switchDrafts: drafts,
      getCatalogFn: async (agentId) => {
        if (mode === 'fail-grok' && agentId === 'grok-worker') throw new Error('probe timeout');
        if (mode === 'slow-fail-grok' && agentId === 'grok-worker') {
          await new Promise(r => setTimeout(r, 80));
          throw new Error('slow probe boom');
        }
        if (mode === 'slow-fail-grok' && agentId === 'codex-astra') {
          await new Promise(r => setTimeout(r, 10));
        }
        return agentId === 'codex-astra'
          ? { agentId, runtime: 'codex-exec', defaultModel: 'gpt-6.3-astra', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['medium'], defaultEffort: 'medium', embeddedEffort: '', isDefault: true }] }
          : { agentId, runtime: 'grok-cli', defaultModel: 'grok-4.7', models: [{ id: 'grok-4.7', label: 'grok-4.7', efforts: [], embeddedEffort: '', isDefault: true }] };
      },
      interaction: {
        id: 'ix-' + Math.random().toString(36).slice(2, 7),
        application_id: 'app1', token: 'tok1', user: { id: 'owner1' }, channel_id: 'thr-cache',
        type: comp ? 3 : 2, data: comp ? { custom_id: overrides.name, values: overrides.values } : { name: 'switch' },
      },
      rest: async (method, route, _t, body) => { calls.push({ method, route, body }); return { ok: true }; },
    });
    const patch = calls.findLast(c => c.method === 'PATCH');
    return { calls, patch: patch?.body || null, body: patch ? patch.body : calls[0]?.body?.data };
  };

  const openFail = await runFailingSwitch('ok', { name: 'switch' });
  const failEng = openFail.body.components[0].components[0].custom_id;
  const failed = await runFailingSwitch('fail-grok', { name: failEng, values: ['grok-worker'] });
  assert.match(failed.body.embeds[0].title, /切换操作失败/);
  const backBtn = failed.body.components[0].components.find(b => b.custom_id.startsWith('relay:switch:back:'));
  assert.ok(backBtn);
  const recovered = await runFailingSwitch('ok', { name: backBtn.custom_id });
  assert.match(recovered.body.embeds[0].description, /当前配置.*Codex/s);

  // Slow failing engine switch superseded by fast healthy selection must not overwrite with error
  const openSup = await runFailingSwitch('ok', { name: 'switch' });
  const supEng1 = openSup.body.components[0].components[0].custom_id;
  const supDraftId = /relay:switch:eng:([a-f0-9]{12}):/.exec(supEng1)[1];
  const pSlowFail = runFailingSwitch('slow-fail-grok', { name: supEng1, values: ['grok-worker'] });
  await new Promise(r => setTimeout(r, 15));
  const pFastOk = runFailingSwitch('ok', { name: `relay:switch:eng:${supDraftId}:1:2`, values: ['codex-astra'] });
  const [outSlowFail, outFastOk] = await Promise.all([pSlowFail, pFastOk]);
  assert.equal(outSlowFail.patch, null);
  assert.match(outFastOk.body.embeds[0].description, /Codex/);
});

test('cross-engine into AGY CLI defaults to Orchestrator Neon High (no --effort) and rejects Opus fallback when unavailable', async t => {
  const { store } = makeTempStore(t, 'relay-agy-cross-default-');
  const fullAgyCatalog = {
    agentId: 'agy-claude', runtime: 'agy-cli', source: 'cli:agy models', defaultModel: 'claude-sonnet-5-5-medium',
    models: parseAgyModelsOutput([
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'gemini-4-neon-medium\tGemini Neon (Medium)',
      'gemini-4-neon-low\tGemini Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'gemini-4-carbon-medium\tGemini Carbon (Medium)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    ].join('\n')),
  };
  fullAgyCatalog.defaultModel = 'claude-sonnet-5-5-medium';
  const makeCfg = (agyOpts = { model: 'claude-sonnet-5-5-medium' }, extraAgents = {}) => ({
    users: { owner1: { role: 'owner', allowed_agents: ['*'] } },
    channels: { discord: { bindings: [{ agent: 'main-lead', channel_id: 'ch-1', bot_token_ref: 'tok-1' }] } },
    agents: {
      'main-lead': { runtime: 'wait-queue', trust_domain: 'work' },
      'codex-astra': { runtime: 'codex-exec', trust_domain: 'work', runtime_options: { model: 'gpt-6.3-astra', reasoning_effort: 'medium' } },
      'agy-claude': { runtime: 'agy-cli', trust_domain: 'work', runtime_options: agyOpts },
      ...extraAgents,
    },
  });
  await store.upsertClone({ clone_id: 'main-lead/t1', owner: 'main-lead', runtime_agent: 'codex-astra', thread_id: 'thr-1', channel_id: 'thr-1', trust_domain: 'work', status: 'waiting' });
  await store.upsertClone({ clone_id: 'main-lead/existing-agy', owner: 'main-lead', runtime_agent: 'agy-claude', model: 'claude-sonnet-5-5-medium', thread_id: 'thr-agy', channel_id: 'thr-agy', trust_domain: 'work', status: 'waiting' });
  await store.writeListenerState('codex-astra', { thread_sessions: { 'thr-1': { session_id: 'sess-c' } } });

  const invokeWith = async (cfg, catalogOverride, channel_id, name = 'switch', values) => {
    const calls = [];
    const comp = name !== 'switch';
    await handleDiscordInteraction({
      initConfig: cfg, store, botBindings: [{ agent: 'main-lead' }], switchDrafts: new Map(),
      getCatalogFn: async (agentId) => {
        if (agentId === 'codex-astra') {
          return { agentId, runtime: 'codex-exec', defaultModel: 'gpt-6.3-astra', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['medium'], defaultEffort: 'medium', embeddedEffort: '', isDefault: true }] };
        }
        if (typeof catalogOverride === 'function') return catalogOverride(agentId);
        return catalogOverride || fullAgyCatalog;
      },
      buildHandoffFn: async ({ store: s, clone }) => {
        fs.mkdirSync(s.managedHandoffsDir(), { recursive: true });
        const hp = path.join(s.managedHandoffsDir(), 'handoff-agy.md');
        fs.writeFileSync(hp, '<!-- AGENT_RELAY_HANDOFF ' + JSON.stringify({ clone_id: clone.clone_id, thread_id: clone.thread_id, trust_domain: 'work' }) + ' -->\n交接摘要：测试。\n');
        return { ok: true, handoffPath: hp, managed: true, mode: 'session_summary', bytes: 64 };
      },
      interaction: {
        id: 'ix-' + Math.random().toString(36).slice(2, 7),
        application_id: 'app1', token: 'tok1', user: { id: 'owner1' }, channel_id,
        type: comp ? 3 : 2, data: comp ? { custom_id: name, values } : { name: 'switch' },
      },
      rest: async (method, route, _t, body) => { calls.push({ method, route, body }); return { ok: true }; },
    });
    const patch = calls.findLast(c => c.method === 'PATCH');
    return patch ? patch.body : calls[0]?.body?.data;
  };

  // 1. Codex -> generic AGY CLI defaults to Orchestrator Neon + Planner Neon High (even though pool model is claude-sonnet-5-5-medium)
  const cfgDefault = makeCfg({ model: 'claude-sonnet-5-5-medium' });
  let card = await invokeWith(cfgDefault, null, 'thr-1');
  card = await invokeWith(cfgDefault, null, 'thr-1', control(card, 'eng').custom_id, ['agy-claude']);
  assert.match(card.embeds[0].description, /Codex → \*\*AGY CLI\*\*/);
  assert.match(card.embeds[0].description, /编排模式：Orchestrator.*Planner 主模型：Neon（高（high） · gemini-4-neon-high）.*Executor 执行模型：自动/s);
  assert.equal(control(card, 'mod').options.find(o => o.default)?.value, '__orchestrator__');
  assert.equal(control(card, 'planm').options.find(o => o.default)?.value, 'neon');
  assert.equal(control(card, 'plane').options.find(o => o.default)?.value, 'high');
  assert.equal(getClone(store, 'main-lead/t1').runtime_agent, 'codex-astra');
  assert.ok(control(card, 'step2'), 'orchestrator selection must require step2 high-cost confirmation');

  // Complete step2 -> confirm and verify persisted state, reopen card, and exact built agy CLI args (no --effort)
  card = await invokeWith(cfgDefault, null, 'thr-1', control(card, 'step2').custom_id);
  const applied = await invokeWith(cfgDefault, null, 'thr-1', control(card, 'confirm').custom_id);
  assert.match(applied.embeds[0].title, /已更新任务配置/);
  const updated = getClone(store, 'main-lead/t1');
  assert.equal(updated.runtime_agent, 'agy-claude');
  assert.equal(updated.model, DEFAULT_AGY_CROSS_MODEL);
  assert.equal(updated.orchestrator_planner, DEFAULT_AGY_CROSS_PLANNER);
  assert.equal(updated.reasoning_effort, '');

  const reopened = await invokeWith(cfgDefault, null, 'thr-1');
  assert.match(reopened.embeds[0].description, /・引擎：AGY CLI.*・模型：Orchestrator \(Neon\).*・Planner：gemini-4-neon-high/s);
  const built = await new AgyCliRuntimeAdapter().buildCommand({
    agentCfg: cfgDefault.agents['agy-claude'],
    prompt: 'hello',
    items: [{ meta: { runtime_overrides: { model: updated.model, orchestrator_planner: updated.orchestrator_planner } } }],
  });
  assert.ok(built.args.includes('--model') && built.args[built.args.indexOf('--model') + 1] === DEFAULT_AGY_CROSS_MODEL);
  assert.ok(built.args.includes('--settings'));
  assert.deepEqual(JSON.parse(built.args[built.args.indexOf('--settings') + 1]), { orchestrator: { planner: DEFAULT_AGY_CROSS_PLANNER } });
  assert.ok(!built.args.some(a => a === '--effort' || a.startsWith('--effort=')));

  // 2. When Neon High Orchestrator is disallowed/unavailable, must require explicit choice and NEVER fall back to Opus/Claude/XHigh
  for (const agyOpts of [
    { allowed_models: ['claude-opus-5-5-high', 'claude-sonnet-5-5-medium'] },
    { allowed_models: [neon, high, medium], allowed_efforts: ['medium'] },
    { allowed_models: [neon, 'gemini-4-neon-xhigh'] },
  ]) {
    const cloneId = 'main-lead/disallowed-' + Math.random().toString(36).slice(2, 6);
    const thrId = 'thr-' + cloneId;
    await store.upsertClone({ clone_id: cloneId, owner: 'main-lead', runtime_agent: 'codex-astra', thread_id: thrId, channel_id: thrId, trust_domain: 'work', status: 'waiting' });
    await store.writeListenerState('codex-astra', { thread_sessions: { ...(store.readListenerState('codex-astra')?.thread_sessions || {}), [thrId]: { session_id: 'sess-d' } } });
    const cfgLimited = makeCfg(agyOpts);
    const limitedCatalog = {
      ...fullAgyCatalog,
      models: fullAgyCatalog.models.filter(m => (!agyOpts.allowed_models || agyOpts.allowed_models.includes(m.id)) && (!agyOpts.allowed_efforts || !m.embeddedEffort || agyOpts.allowed_efforts.includes(m.embeddedEffort))),
    };
    let c = await invokeWith(cfgLimited, limitedCatalog, thrId);
    c = await invokeWith(cfgLimited, limitedCatalog, thrId, control(c, 'eng').custom_id, ['agy-claude']);
    assert.match(c.embeds[0].description, /未选择（请先手选模型）.*默认推荐组合不可用，请先在下方手选可用的 AGY 模型/s);
    assert.equal(control(c, 'mod').options.some(o => o.default), false);
    assert.equal(control(c, 'apply')?.disabled, true);
    assert.doesNotMatch(c.embeds[0].description, /・模型：.*Claude|・模型：.*Opus|・模型：.*XHigh/);
    // User explicitly choosing an authorized option unlocks apply
    const pickTarget = control(c, 'mod').options[0].value;
    c = await invokeWith(cfgLimited, limitedCatalog, thrId, control(c, 'mod').custom_id, [pickTarget]);
    const actionBtn = control(c, 'apply') || control(c, 'step2');
    assert.equal(actionBtn.disabled, false);
  }

  // 3. Existing AGY clone preserves its own config; dedicated pool (system_prompt_file) preserves its own configured model
  const existingCard = await invokeWith(cfgDefault, null, 'thr-agy');
  assert.match(existingCard.embeds[0].description, /・引擎：AGY CLI.*・模型：Claude Sonnet 5\.5 \(Medium\)/s);

  await store.upsertClone({ clone_id: 'main-lead/ded-src', owner: 'main-lead', runtime_agent: 'codex-astra', thread_id: 'thr-ded', channel_id: 'thr-ded', trust_domain: 'work', status: 'waiting' });
  await store.writeListenerState('codex-astra', { thread_sessions: { ...(store.readListenerState('codex-astra')?.thread_sessions || {}), 'thr-ded': { session_id: 'sess-ded' } } });
  const cfgDedicated = makeCfg({ model: 'claude-sonnet-5-5-medium' }, {
    'agy-dedicated': {
      runtime: 'agy-cli', switchable: true, trust_domain: 'work',
      runtime_options: { system_prompt_file: '/tmp/rules.md', model: 'claude-sonnet-5-5-medium' },
    },
  });
  let dedCard = await invokeWith(cfgDedicated, null, 'thr-ded');
  dedCard = await invokeWith(cfgDedicated, null, 'thr-ded', control(dedCard, 'eng').custom_id, ['agy-dedicated']);
  assert.match(dedCard.embeds[0].description, /・模型：GPT-6\.3-Astra（默认） → \*\*Claude Sonnet 5\.5 \(Medium\)\*\*/);
});

test('Orchestrator distinguishes neutral confirmation from known high-cost across planner levels and blocks stale confirmation reuse', async t => {
  // 1. Unit classification matrix
  for (const level of ['low', 'medium', 'high']) {
    for (const model of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator']) {
      const planner = (model === 'gemini-pro-orchestrator-neon' ? 'gemini-4-neon-' : 'gemini-4-carbon-') + level;
      const c = classifySwitchConfirmation({ model, orchestratorPlanner: planner });
      assert.equal(c.requiresConfirm, true);
      assert.equal(c.isHighCost, false);
      assert.equal(c.level, 'confirm_orchestrator');
      assert.match(c.reason, /确认编排配置/);
      assert.doesNotMatch(c.reason, /显著更高|高耗|低耗/);
      assert.equal(getHighCostWarning({ model, orchestratorPlanner: planner }), '');
    }
  }
  const xh = classifySwitchConfirmation({ model: 'gemini-pro-orchestrator-neon', orchestratorPlanner: 'gemini-4-neon-xhigh' });
  assert.equal(xh.requiresConfirm, true);
  assert.equal(xh.isHighCost, true);
  assert.match(xh.reason, /高强度推理.*xhigh/);

  // Unknown / missing planner requires neutral confirmation without promising high or low cost
  for (const unknownPlanner of ['', 'custom-planner']) {
    const unk = classifySwitchConfirmation({ model: 'gemini-pro-orchestrator-neon', orchestratorPlanner: unknownPlanner });
    assert.equal(unk.requiresConfirm, true);
    assert.equal(unk.isHighCost, false);
    assert.match(unk.reason, /确认编排配置/);
    assert.doesNotMatch(unk.reason, /显著更高/);
  }
  assert.equal(classifySwitchConfirmation({ model: '__orchestrator__' }).isHighCost, false);
  // Explicit high_cost_models policy still alerts even on low planner
  const policyFlagged = classifySwitchConfirmation({
    model: 'gemini-pro-orchestrator-neon',
    orchestratorPlanner: 'gemini-4-neon-low',
    agentCfg: { runtime_options: { high_cost_models: ['gemini-pro-orchestrator-neon'] } },
  });
  assert.equal(policyFlagged.isHighCost, true);
  assert.match(policyFlagged.reason, /高耗额模型/);

  // 2. End-to-end Discord toggle back & forth + forged apply + stale confirm rejection
  const { store, invoke, initConfig, catalog } = switchFixture(t);
  catalog.models.push({ id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (low)', efforts: [], defaultEffort: '', embeddedEffort: 'low', isDefault: false });
  await store.upsertClone({ ...task, model: medium });
  let card = await invoke();
  const click = async (action, value) => card = await invoke(control(card, action).custom_id, value);

  // Generic Orchestrator menu item has NO 高耗 tag
  const modOpts = control(card, 'mod').options;
  const orchOpt = modOpts.find(o => /Orchestrator/.test(o.label));
  assert.ok(orchOpt);
  assert.doesNotMatch(orchOpt.label, /高耗/);

  await click('mod', '__orchestrator__');
  // Planner effort menu marks ONLY xhigh as 高耗
  const planeOpts = control(card, 'plane').options;
  assert.equal(planeOpts.filter(o => /高耗/.test(o.label)).length, 1);
  assert.match(planeOpts.find(o => /xhigh/.test(o.value)).label, /高耗/);
  for (const lv of ['low', 'medium', 'high']) {
    assert.doesNotMatch(planeOpts.find(o => o.value === lv).label, /高耗/);
  }

  // Default Neon medium/high/low -> neutral copy, no 显著更高/高耗额提醒
  for (const lv of ['high', 'low', 'medium']) {
    await click('plane', lv);
    assert.match(card.embeds[0].description, /🧩 \*\*确认编排配置\*\*：/);
    assert.doesNotMatch(card.embeds[0].description, /高耗额提醒|显著更高/);
    assert.equal(control(card, 'step2').label, '下一步：确认编排配置');
  }

  // Back to low -> unconfirmed confirm returns neutral error; forged apply enters neutral Step 2 (cannot bypass)
  await click('plane', 'low');
  const unconfirmedNeutral = await invoke(control(card, 'step2').custom_id.replace(':step2:', ':confirm:'));
  assert.equal(unconfirmedNeutral.flags, 64);
  assert.match(unconfirmedNeutral.content, /确认编排配置.*二次确认/);
  assert.doesNotMatch(unconfirmedNeutral.content, /高耗额/);

  const neutralStep2FromApply = await invoke(control(card, 'step2').custom_id.replace(':step2:', ':apply:'));
  assert.equal(neutralStep2FromApply.embeds[0].title, '🧩 确认编排配置');
  assert.doesNotMatch(neutralStep2FromApply.embeds[0].description, /显著更高|高耗额/);
  assert.equal(control(neutralStep2FromApply, 'confirm').label, '✅ 确认编排配置');
  const staleConfirmLowId = control(neutralStep2FromApply, 'confirm').custom_id;

  // Go back and switch to xhigh -> stale low confirm CANNOT be reused; xhigh restores high-cost warning
  card = await invoke(control(neutralStep2FromApply, 'back').custom_id);
  await click('plane', 'xhigh');
  assert.match(card.embeds[0].description, /💸 \*\*高耗额提醒\*\*：.*显著更高/);
  assert.equal(control(card, 'step2').label, '⚠️ 下一步：确认高耗额');
  const staleReuseLow = await invoke(staleConfirmLowId);
  assert.equal(staleReuseLow.flags, 64);
  assert.match(staleReuseLow.content, /已更新|已过期/);

  const unconfirmedHigh = await invoke(control(card, 'step2').custom_id.replace(':step2:', ':confirm:'));
  assert.match(unconfirmedHigh.content, /高耗额二次确认/);

  // Enter Step 2 on xhigh, capture confirm id, return and drop back to low -> stale xhigh confirm CANNOT be reused
  const highStep2 = await invoke(control(card, 'step2').custom_id);
  assert.equal(highStep2.embeds[0].title, '⚠️ 确认启用高耗额配置？');
  const staleConfirmXhighId = control(highStep2, 'confirm').custom_id;
  card = await invoke(control(highStep2, 'back').custom_id);
  await click('plane', 'low');
  const staleReuseHigh = await invoke(staleConfirmXhighId);
  assert.equal(staleReuseHigh.flags, 64);
  assert.match(staleReuseHigh.content, /已更新|已过期/);

  // Fresh Step 2 -> Confirm on low persists Neon Low cleanly
  const freshLowStep2 = await invoke(control(card, 'step2').custom_id);
  assert.equal(freshLowStep2.embeds[0].title, '🧩 确认编排配置');
  const appliedLow = await invoke(control(freshLowStep2, 'confirm').custom_id);
  assert.match(appliedLow.embeds[0].title, /已更新任务配置/);
  assert.equal(getClone(store, task.clone_id).model, neon);
  assert.equal(getClone(store, task.clone_id).orchestrator_planner, 'gemini-4-neon-low');
  assert.equal(initConfig.agents.worker.runtime, 'agy-cli');
});

test('scoped domain pools isolate /switch lists without polluting unscoped legacy clones or prompt-locked owners', () => {
  const cfg = {
    users: { owner1: { role: 'Owner', allowed_agents: ['*'] } },
    channels: {
      discord: {
        bindings: [
          { agent: 'owner-p', channel_id: 'ch-p', enabled: true },
          { agent: 'doc-spec', channel_id: 'ch-d', enabled: true },
          { agent: 'fam-spec', channel_id: 'ch-f', enabled: true },
        ],
      },
    },
    agents: {
      'owner-p': { runtime: 'wait-queue', trust_domain: 'personal' },
      'codex-legacy': { runtime: 'codex-exec' },
      'grok-legacy': { runtime: 'grok-cli' },
      'claude-legacy': { runtime: 'agy-cli', runtime_options: { model: 'claude-sonnet-5-5-medium' } },
      'agy-personal': { runtime: 'agy-cli', trust_domain: 'personal', deny_peer_to: ['domain:work'] },
      'codex-personal': { runtime: 'codex-exec', trust_domain: 'personal', deny_peer_to: ['domain:work'] },
      'grok-personal': { runtime: 'grok-cli', trust_domain: 'personal', deny_peer_to: ['domain:work'] },
      'agy-work': { runtime: 'agy-cli', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'] },
      'codex-work': { runtime: 'codex-exec', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'] },
      'grok-work': { runtime: 'grok-cli', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'] },
      'doc-spec': { runtime: 'agy-cli', trust_domain: 'personal', runtime_options: { system_prompt_file: 'doc.md' } },
      'fam-spec': { runtime: 'agy-cli', trust_domain: 'family_restricted', deny_peer_to: ['domain:work'], runtime_options: { system_prompt_file: 'fam.md' } },
    },
  };

  // Unscoped legacy clone keeps only the 3 unscoped pools without seeing personal/work dedicated pools.
  const legacyClone = { clone_id: 'owner-p/legacy-room', owner: 'owner-p', runtime_agent: 'codex-legacy', trust_domain: '' };
  assert.deepEqual(listSwitchableAgents(cfg, legacyClone, 'owner1', { isOwner: true }), ['codex-legacy', 'claude-legacy', 'grok-legacy']);

  // Scoped personal clone sees only personal pools; work clone sees only work pools.
  const personalClone = { clone_id: 'owner-p/t1', owner: 'owner-p', runtime_agent: 'agy-personal', trust_domain: 'personal' };
  assert.deepEqual(listSwitchableAgents(cfg, personalClone, 'owner1', { isOwner: true }), ['agy-personal', 'codex-personal', 'grok-personal']);

  const workClone = { clone_id: 'owner-w/t2', owner: 'owner-w', runtime_agent: 'codex-work', trust_domain: 'work' };
  assert.deepEqual(listSwitchableAgents(cfg, workClone, 'owner1', { isOwner: true }), ['codex-work', 'agy-work', 'grok-work']);

  // Prompt-locked clones remain locked to themselves even in personal or family_restricted.
  assert.deepEqual(listSwitchableAgents(cfg, { clone_id: 'doc-spec/t3', owner: 'doc-spec', runtime_agent: 'doc-spec', trust_domain: 'personal' }, 'owner1', { isOwner: true }), ['doc-spec']);
  assert.deepEqual(listSwitchableAgents(cfg, { clone_id: 'fam-spec/t4', owner: 'fam-spec', runtime_agent: 'fam-spec', trust_domain: 'family_restricted' }, 'owner1', { isOwner: true }), ['fam-spec']);
});

test('/switch isolates coordinator main and threads and permits returning to their static owner', () => {
  const cfg = coordinatorConfig();
  const scoped = ['coord-repo', 'agy-coord-repo', 'grok-coord-repo'];
  const shared = ['shared-codex', 'shared-agy', 'shared-grok', 'shared-claude'];
  const check = (owner, runtime_agent, channel_id, expected) => {
    const clone = { owner, runtime_agent, channel_id, cwd: '/tmp/coord-repo' };
    const ids = listSwitchableAgents(cfg, clone, 'tester', { isOwner: true });
    assert.deepEqual(ids, [runtime_agent, ...expected.filter(id => id !== runtime_agent).sort()]);
  };
  check('coord-repo', 'coord-repo', 'main', scoped);
  for (const id of scoped) check('coord-repo', id, 'thread', scoped);
  // Even without its own allowlist, the static coordinator stays private.
  delete cfg.agents['coord-repo'].allowed_owners;
  for (const owner of ['queue', 'shared-codex']) {
    for (const id of shared) check(owner, id, 'thread', shared);
  }
});

test('only the owner can return from a sandboxed helper, with all other restrictions intact', () => {
  for (const helper of ['agy-coord-repo', 'grok-coord-repo']) {
    const cfg = coordinatorConfig();
    const clone = { owner: 'coord-repo', runtime_agent: helper, cwd: '/tmp/threads/task' };
    const owner = cfg.agents[clone.owner];
    cfg.agents.third = structuredClone(owner);
    cfg.agents.other = { ...cfg.agents[helper], allowed_owners: ['other'] };
    const options = () => listSwitchableAgents(cfg, clone, 'admin', { isOwner: true });
    assert.ok(options().includes(clone.owner));
    assert.ok(!options().includes('third'));
    assert.ok(!options().includes('other'));
    for (const role of ['partner', undefined, ' Owner ']) {
      cfg.users = { reader: { role, allowed_agents: ['*'] } };
      const ids = listSwitchableAgents(cfg, clone, 'reader', { isOwner: false });
      if (role === ' Owner ') assert.deepEqual(ids, [helper, helper.startsWith('agy') ? 'grok-coord-repo' : 'agy-coord-repo']);
      else assert.deepEqual(ids, []);
    }
    owner.runtime_options.extra_args = ['--dangerously-skip-permissions'];
    assert.ok(!options().includes(clone.owner));
    delete owner.runtime_options.extra_args;
    cfg.agents[helper].deny_peer_to = ['blocked'];
    assert.ok(!options().includes(clone.owner));
  }
});

test('Discord rejects partners and expires drafts on coordinator, helper or target changes', async t => {
  const { initConfig, store, invoke, binding } = switchFixture(t);
  const owner = 'coord-repo';
  const runtime_agent = 'agy-coord-repo';
  await store.upsertClone({ ...task, clone_id: owner + '/a', owner, runtime_agent, trust_domain: 'personal' });
  initConfig.users.reader.role = 'partner';
  const cfg = coordinatorConfig();
  initConfig.agents = cfg.agents;
  Object.assign(binding, cfg.channels.discord.bindings[0]);
  const denied = await invoke('switch', null, 'task', 'reader');
  assert.equal(denied.authorized, false);

  // Keep the owner outside the menu so its snapshot alone can invalidate the draft.
  const coord = cfg.agents[owner];
  coord.switchable = false;
  const helper = cfg.agents[runtime_agent].runtime_options;
  const target = cfg.agents['grok-coord-repo'].runtime_options;
  for (const [change, options, key, before, after] of [
    ['owner sandbox', coord.runtime_options, 'sandbox', 'workspace-write', 'danger-full-access'],
    ['owner runtime', coord, 'runtime', 'wait-queue', 'codex-exec'],
    ['current sandbox', helper, 'sandbox', 'workspace-write', 'danger-full-access'],
    ['target sandbox', target, 'sandbox', 'workspace-write', 'danger-full-access'],
    ['target arguments', target, 'extra_args', [], ['--verbose']],
  ]) {
    options[key] = before;
    const menu = control(await invoke('switch'), 'eng');
    options[key] = after;
    const stale = await invoke(menu.custom_id, 'grok-coord-repo');
    assert.match(stale.content, /配置已在重载后变更/, change);
    assert.equal(stale.components[0].components[0].custom_id, 'relay:switch:reopen');
  }
});

test('/switch enforces owner, current runtime and binding restrictions independently', () => {
  const clone = { owner: 'parent', runtime_agent: 'current', cwd: '/tmp/repo/task' };
  const base = { runtime: 'codex-exec', allowed_roles: ['owner'], deny_peer_to: ['blocked'], allow_peer_to: ['helper'],
    runtime_options: { cwd: '/tmp/repo', sandbox: 'workspace-write', system_prompt: 'locked' } };
  const bare = { runtime: 'codex-exec' };
  for (const source of ['parent', 'current']) {
    const agents = { parent: { runtime: 'wait-queue' }, current: bare };
    agents[source] = { ...base, runtime: agents[source].runtime };
    const allowed = (fields, options) => {
      agents.target = { ...base, switchable: true, ...fields, runtime_options: { ...base.runtime_options, ...options } };
      return listSwitchableAgents({ agents }, clone, 'tester', { isOwner: true }).includes('target');
    };
    assert.ok(allowed());
    for (const fields of [{ allowed_roles: ['owner', 'user'] }, { deny_peer_to: [] }, { allow_peer_to: ['*'] }]) {
      assert.equal(allowed(fields), false, JSON.stringify(fields));
    }
    for (const options of [{ sandbox: 'danger-full-access' }, { cwd: '/tmp' }, { allowed_cwds: ['/tmp/repo-other'] },
      { cwd: '/tmp/repo/other' }, { add_dirs: ['/tmp'] }, { system_prompt: '' },
      { extra_args: ['--dangerously-skip-permissions'] }]) {
      assert.equal(allowed({}, options), false, JSON.stringify(options));
    }
  }
  const cfg = { agents: { current: bare, target: bare, restricted: { ...bare, allowed_roles: ['owner'] } },
    channels: { discord: { bindings: [{ agent: 'parent', allowed_roles: ['owner'] }] } } };
  assert.deepEqual(listSwitchableAgents(cfg, clone, 'tester', { isOwner: true }), ['current', 'restricted']);
});
