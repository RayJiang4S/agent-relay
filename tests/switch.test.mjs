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

  // Even a forged direct apply cannot bypass the 2-step confirmation gate
  const forgedApply = await invoke(`relay:switch:apply:${draftId}`);
  assert.match(forgedApply.body.embeds[0].title, /确认启用高耗额配置/);

  // Non-owner or different user cannot confirm
  const outsiderRes = await invoke(`relay:switch:confirm:${draftId}`, { user: 'outsider' });
  assert.equal(outsiderRes.body.flags, 64);
  const wrongChan = await invoke(`relay:switch:confirm:${draftId}`, { channel_id: 'thr-other' });
  assert.equal(wrongChan.body.flags, 64);

  // Simulated concurrent double-click rejection when draft.applying = true
  switchDrafts.get(draftId).applying = true;
  const dbl = await invoke(`relay:switch:confirm:${draftId}`);
  assert.match(dbl.body.content, /请勿重复点击/);
  switchDrafts.get(draftId).applying = false;

  // Valid confirmation applies xhigh preference while keeping codex session intact
  const confirmed = await invoke(`relay:switch:confirm:${draftId}`);
  assert.match(confirmed.body.embeds[0].title, /已更新任务配置/);
  assert.equal(store.findCloneByThread('thr-100').reasoning_effort, 'xhigh');
  assert.equal(store.readListenerState('codex-astra').thread_sessions['thr-100'].session_id, 'sess-c1');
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
  await store.setPendingCloneSwitch(cloneId, { kind: 'cross_engine', toRuntime: 'agy-claude', model: 'gemini-4-carbon-medium', reasoning_effort: '' });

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
  assert.equal(updatedClone.model, 'gemini-4-carbon-medium');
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
