import { coordinatorConfig, pollUntil } from './helpers.mjs';
import { sendPeerMessage } from '../src/adapters/channel/local-peer.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { RelayStateStore } from '../src/core/state.mjs';
import { MAIN_SESSION_KEY, resolveSessionKey, resolveMainSessionDecision, resolveMainSessionEntry } from '../src/core/session-routing.mjs';
import { listAuthorizedThreadCandidates, parseFirstMessageEngineDirective, resolveThreadEngineSelection, checkLeastPrivilegeInheritance } from '../src/core/thread-preselect.mjs';
import { taskPanel } from '../src/adapters/channel/discord-panels.mjs';
import { threadOverrides, materializeManualThreadClone, claimInheritedThreadRoute, cleanupThreadState } from '../src/adapters/channel/discord-bindings.mjs';
import { sessionLockKey, batchGroupKey } from '../src/adapters/runtime/push-runner.mjs';
import { getRuntimeAdapter } from '../src/adapters/runtime/registry.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return new RelayStateStore({ stateDir, quietStdout: true });
}

const personal = { trust_domain: 'personal' };
const config = { agents: {
  owner: { ...personal, runtime: 'wait-queue' },
  'agy-claude': { ...personal, runtime: 'agy-cli', runtime_options: { model: 'claude-sonnet', allowed_models: ['claude-sonnet', 'claude-opus'] } },
  'agy-worker': { ...personal, runtime: 'agy-cli', runtime_options: { allowed_models: ['orchestrator'] } },
  'codex-worker': { ...personal, runtime: 'codex-exec' },
  'grok-worker': { ...personal, runtime: 'grok-cli' },
} };
const select = opts => resolveThreadEngineSelection({ config, ownerId: 'owner', ...opts });

test('personal peers share the main lock with humans but keep independent reply origins', () => {
  const ctx = { agentCfg: personal, config };
  const human = { source_type: 'human', channel: 'discord:room', thread_id: 'msg' };
  const peer = { source_type: 'agent', sender: { id: 'owner' }, thread_id: 'request' };
  assert.equal(sessionLockKey(peer, ctx), 'session:__main__');
  assert.equal(sessionLockKey(peer, ctx), sessionLockKey(human, ctx));
  assert.notEqual(batchGroupKey(peer, ctx), batchGroupKey(human, ctx));
  for (const trust_domain of ['work', 'family_restricted', '']) {
    assert.equal(resolveSessionKey(peer, { config, agentCfg: { trust_domain } }), 'request');
    assert.equal(resolveSessionKey(peer, { agentCfg: personal, config: { agents: { owner: { trust_domain } } } }), 'request');
  }
  assert.equal(resolveSessionKey({ ...peer, meta: { isolate_session: true } }, ctx), 'request');
  assert.equal(resolveSessionKey(peer, { ...ctx, clone: { thread_id: 'clone:task' } }), 'clone:task');
  assert.equal(resolveSessionKey({ ...human, meta: { inherited_from_parent: true, discord_channel_id: '12' } }), 'discord:thread:12');
  assert.equal(resolveSessionKey({ ...human, meta: { session_key: ' custom ' } }), 'custom');
});

test('legacy adoption rejects mixed, polluted, moved or foreign histories', () => {
  const old = { session_id: 'old', session_cwd: process.cwd() };
  const resume = state => resolveMainSessionEntry(state, { agentCfg: personal });
  assert.equal(resume(old), 'old');
  assert.equal(resume({ ...old, thread_sessions: { task: old } }), '');
  assert.equal(resume({ ...old, session_cwd: '', thread_sessions: { task: {} } }), '');
  assert.equal(resume({ ...old, session_cwd: '..' }), '');
  assert.equal(resume({ ...old, session_trust_domain: 'work' }), '');
  assert.equal(resume({ ...old, main_session: { ...old, trust_domain: 'work' } }), '');
  assert.equal(resolveMainSessionEntry({}, { opts: { conversation_id: 'pin' } }), 'pin');
});

for (const runtime of ['agy-cli', 'grok-cli', 'codex-exec']) {
  test(runtime + ' never resumes a thread as main or uses blind continue in mixed history', async () => {
    const adapter = getRuntimeAdapter(runtime);
    const thread = 'discord:thread:12';
    const state = { runs_total: 2, last_exit_code: 0, session_id: 'child', thread_sessions: { [thread]: { session_id: 'child' } } };
    for (const sessionKey of [MAIN_SESSION_KEY, thread, 'other']) {
      const spec = await adapter.buildCommand({ sessionKey, memoryOnly: true, prompt: 'test', prevState: state,
        agentCfg: { runtime, runtime_options: { continue: true } } });
      assert.equal(spec.args.includes('-c') && runtime !== 'codex-exec', false);
      assert.equal(spec.args.includes('child'), sessionKey === thread);
    }
  });
}

test('dormant clones retain sessions and task links until formal cleanup', async t => {
  const store = fixture(t);
  const entry = { session_id: 'child' };
  await store.upsertClone({ owner: 'owner', slug: 'task', runtime_agent: 'agy-worker', channel_id: '12' });
  store.writeListenerState('agy-worker', { thread_sessions: { 'discord:thread:12': entry } });
  for (const flags of [{ archived: true }, { locked: true }]) {
    await store.setThreadDormancy({ threadId: '12', ...flags });
    const clones = store.readClones();
    assert.equal(clones.length, 1);
    assert.equal(clones[0].dormant, true);
    assert.match(taskPanel(config, clones, '*', false).embeds[0].description, /💤 <#12>.*\n.*休眠/);
    await store.setThreadDormancy({ threadId: '12' });
    assert.equal(store.readClones()[0].dormant, false);
    assert.deepEqual(store.readListenerState('agy-worker').thread_sessions['discord:thread:12'], entry);
  }
  store.claimThreadRoute('12', () => select());
  await cleanupThreadState({ store, threadId: '12', reason: 'THREAD_DELETE' });
  assert.equal(store.readThreadRoute('12'), null);
  assert.equal(store.readClones().length, 0);
  assert.equal(store.readListenerState('agy-worker').thread_sessions?.['discord:thread:12'], undefined);
});

test('only a leading directive selects a different pool before route lock', () => {
  for (const text of ['我昨天用 codex 写过类似功能，你看看这个问题', '要不要试试 grok 或 claude？', '用codex处理']) {
    assert.deepEqual(parseFirstMessageEngineDirective(text), { matched: false });
  }
  for (const text of ['/use grok', '[engine:grok]', '[引擎:Grok]', '用 grok，', '引擎：grok ']) {
    assert.equal(select({ firstMessageText: text }).runtime_agent, 'grok-worker');
  }
  assert.equal(select().runtime_agent, 'agy-worker');
  assert.equal(select({ explicitEngine: 'claude' }).runtime_agent, 'agy-claude');
  for (const family of ['codex', 'grok']) {
    assert.equal(select({ ownerId: family + '-worker' }).engine_family, family);
  }
  assert.equal(select({ config: { agents: { owner: config.agents.owner, worker: config.agents['agy-claude'] } } }).reason,
    'no_matching_headless_runtime');
  assert.equal(select({ existingRoute: select(), firstMessageText: '/use grok' }).engine_family, 'agy');
  for (const opts of [{ explicitEngine: 'claude', explicitModel: 'claude-opus' }, { explicitEffort: 'xhigh' }]) {
    assert.equal(select(opts).action, 'confirm_high_cost');
    assert.equal(select({ ...opts, allowHighCost: true }).ok, true);
  }
  assert.equal(select({ explicitModel: 'orchestrator' }).action, 'selected');
  const gatedOrch = structuredClone(config);
  gatedOrch.agents['agy-worker'].runtime_options.allowed_models = ['orchestrator', 'gemini-pro-orchestrator-neon'];
  gatedOrch.agents['agy-worker'].runtime_options.orchestrator_planner = 'gemini-4-neon-xhigh';
  assert.equal(select({ config: gatedOrch, explicitModel: 'gemini-pro-orchestrator-neon' }).action, 'confirm_high_cost');
  assert.equal(select({ config: gatedOrch, explicitModel: 'gemini-pro-orchestrator-neon', allowHighCost: true }).ok, true);
});

test('domain, prompt, role, cwd and permission widening pause selection', () => {
  const check = (parentCfg, candidateCfg, requestedCwd) =>
    checkLeastPrivilegeInheritance({ parentCfg, candidateCfg, requestedCwd });
  for (const trust_domain of ['work', 'family_restricted']) assert.equal(check({ trust_domain }, personal).ok, false);
  assert.equal(check({ allowed_roles: ['owner'] }, {}).ok, false);
  assert.equal(check({ runtime_options: { system_prompt_file: 'policy' } }, {}).ok, false);
  assert.equal(check({}, { runtime_options: { extra_args: ['--dangerously-skip-permissions'] } }).ok, false);
  const scoped = { runtime_options: { cwd: process.cwd() } };
  assert.equal(check(scoped, scoped, '..').ok, false);
  assert.equal(check(scoped, scoped, '.').ok, true);
});

test('concurrent first turns build a single route across independent workers', async t => {
  const store = fixture(t);
  const source = new URL('../src/core/state.mjs', import.meta.url).href;
  const workers = ['agy-worker', 'grok-worker', 'codex-worker'].map(id => new Worker(new URL('data:text/javascript,' +
    encodeURIComponent(`
      import { RelayStateStore } from '${source}';
      import { parentPort, workerData } from 'node:worker_threads';
      const store = new RelayStateStore(workerData);
      let built = false;
      const route = store.claimThreadRoute('12', () => {
        built = true;
        return { ok: true, runtime_agent: workerData.id };
      });
      parentPort.postMessage({ built, route });
    `)), { workerData: { stateDir: store.stateDir, id } }));
  const results = (await Promise.all(workers.map(w => once(w, 'message')))).flat();
  assert.equal(results.filter(r => r.built).length, 1);
  for (const r of results) assert.deepEqual(r.route, store.readThreadRoute('discord:thread:12'));
  assert.deepEqual(store.readClones(), []);
});

test('clones preselect previews JSON without creating state', t => {
  const tmp = fixture(t).stateDir;
  const file = path.join(tmp, 'config.json');
  const state_dir = path.join(tmp, 'preview');
  fs.writeFileSync(file, JSON.stringify({ ...config, state_dir }));
  const result = execFileSync(process.execPath, ['bin/agent-relay.mjs', 'clones', 'preselect', '--owner', 'owner',
    '--config', file, '--text', '/use codex', '--effort', 'xhigh', '--allow-high-cost', '--json']);
  assert.equal(JSON.parse(result).runtime_agent, 'codex-worker');
  assert.equal(fs.existsSync(state_dir), false);
});

test('inherited desktop threads pause safely, pin one worker and recheck changed permissions', t => {
  const store = fixture(t);
  const live = structuredClone(config);
  const claim = firstMessageText => claimInheritedThreadRoute({
    store, config: live, ownerId: 'owner', threadId: '34', firstMessageText,
    parentBinding: { inherit_parent_threads: true, thread_fallback_runtime: 'agy-worker' },
  });
  live.agents['agy-worker'].trust_domain = 'work';
  assert.equal(claim('hello').action, 'pause');
  assert.equal(store.readThreadRoute('34'), null);
  live.agents['agy-worker'].trust_domain = 'personal';
  assert.equal(claim('/use grok --effort xhigh').action, 'confirm_high_cost');
  assert.equal(store.readThreadRoute('34'), null);
  assert.equal(claim('/use codex').runtime_agent, 'codex-worker');
  assert.equal(claim('/use grok').runtime_agent, 'codex-worker');
  live.agents['codex-worker'].runtime_options = { reasoning_effort: 'xhigh' };
  assert.equal(claim('hello').action, 'confirm_high_cost');
  live.agents['codex-worker'].runtime_options = { model: 'gpt-6.3-astra' };
  assert.equal(claim('hello').reason, 'locked_route_changed');
  assert.equal(store.peekCount('owner'), 0);
  assert.deepEqual(store.readClones(), []);
});

test('a peer cannot address the reserved main key or inject sender identity', async t => {
  const store = fixture(t);
  const request = { store, config, fromAgent: 'owner', toAgent: 'agy-worker', queuePush: true,
    body: 'test', slaSec: 0, meta: { session_key: MAIN_SESSION_KEY, from_actor: 'worker', from_trust_domain: 'work' } };
  const refused = await sendPeerMessage({ ...request, threadId: MAIN_SESSION_KEY });
  assert.equal(refused.error, 'reserved_thread_id');
  const sent = await sendPeerMessage({ ...request, threadId: 'request' });
  assert.equal(sent.ok, true);
  const [item] = store.drain('agy-worker');
  assert.equal(item.thread_id, 'request');
  assert.equal(item.meta.session_key, undefined);
  assert.equal(item.meta.from_actor, undefined);
  assert.equal(item.meta.from_trust_domain, 'personal');
});

test('main recovery checks provenance, precedence and the newest message permissions', () => {
  const cwd = process.cwd();
  const entry = { session_id: 'old', cwd, ...personal };
  const old = { session_id: 'old', session_cwd: cwd };
  const decide = (state, opts = {}) => resolveMainSessionDecision({ ...old, ...state }, { agentCfg: personal, opts });
  for (const key of ['clone:one', 'discord:thread:12', 'unknown']) {
    assert.equal(decide({ thread_sessions: { 11: entry, [key]: entry } }).reason, 'legacy_session_conflict');
  }
  for (const conflict of [{ trust_domain: 'work' }, { cwd: '..' }]) {
    assert.equal(decide({ thread_sessions: { 11: entry, rel_x: { ...entry, ...conflict } } }).reason, 'legacy_session_conflict');
  }
  assert.equal(decide({ thread_sessions: { 11: entry }, session_cwd: '' }).status, 'pause');
  assert.equal(decide({ session_trust_domain: 'work' }).reason, 'legacy_session_domain_mismatch');
  assert.equal(decide({ session_cwd: '..' }, { session_id: 'pin' }).reason, 'pinned_session_cwd_mismatch');
  assert.equal(decide({ main_session: { ...entry, cwd: '..' } }, { session_id: 'pin' }).reason, 'main_session_cwd_mismatch');
  assert.equal(decide({ main_session: entry }, { session_id: 'pin' }).sessionId, 'old');
  assert.equal(decide({ thread_sessions: { rel_x: entry } }, { conversation_id: 'pin' }).sessionId, 'pin');
  assert.equal(decide({ session_cwd: '..' }, { resume: false }).status, 'fresh');
  assert.equal(decide({ thread_sessions: { 11: { ...entry, updated_at: 2, sandbox: 'restricted' },
    12: { ...entry, updated_at: 1 } } }).status, 'pause');
});

test('static business owners require opt-in and scoped pools stay in their domain', () => {
  const scoped = { ...personal, cwd: process.cwd(), allowed_roles: ['user'] };
  const agents = { owner: { ...scoped, runtime: 'wait-queue' }, business: { ...scoped, runtime: 'agy-cli' } };
  const bindings = [{ agent: 'owner' }, { agent: 'business' }];
  const live = { agents, channels: { discord: { bindings } } };
  const choose = opts => select({ config: live, ...opts });
  assert.equal(choose().reason, 'no_matching_headless_runtime');
  assert.equal(choose({ explicitEngine: 'business' }).reason, 'static_owner_forbidden');
  agents.business.thread_selectable = true;
  assert.equal(choose().runtime_agent, 'business');
  delete agents.business.thread_selectable;
  for (const runtime of ['agy-cli', 'codex-exec', 'grok-cli']) {
    agents[runtime] = { ...scoped, runtime, runtime_options: runtime === 'agy-cli' ? { model: 'gemini-4-neon-high' } : {} };
  }
  for (const trust_domain of ['personal', 'work', 'family_restricted']) {
    agents.owner.trust_domain = trust_domain;
    for (const runtime of ['agy-cli', 'codex-exec', 'grok-cli']) {
      const route = choose({ firstMessageText: '用 ' + runtime.split('-')[0] });
      if (trust_domain === 'personal') assert.equal(route.runtime_agent, runtime);
      else assert.equal(route.reason, 'trust_domain_mismatch');
    }
  }
});

test('first-turn directives distinguish requests from questions, reports and comparisons', () => {
  for (const [text, family, model, effort] of [
    ['这个分身用Codex Astra', 'codex', 'astra', ''],
    ['这个分身用 Codex Astra，帮我看看能不能做？', 'codex', 'astra', ''],
    ['使用Codex Astra\n能不能做？', 'codex', 'astra', ''],
    ['改为Codex Astra，强度 High；讨论一下哪个更稳？', 'codex', 'astra', 'high'],
    ['这个分身用 Codex Astra', 'codex', 'astra', ''],
    ['用 Codex Astra，强度 High', 'codex', 'astra', 'high'],
    ['用 Codex Astra，思考强度 high', 'codex', 'astra', 'high'],
    ['这个分身用 AGY Neon，强度 High', 'agy', 'neon', 'high'],
    ['用 Codex --model gpt-6.3-astra --effort high', 'codex', 'gpt-6.3-astra', 'high'],
    ['[engine:grok] 帮我查资料', 'grok', '', ''],
    ['当前线程改用 AGY Carbon 强度：极高', 'agy', 'carbon', 'xhigh'],
  ]) assert.deepEqual(parseFirstMessageEngineDirective(text), { matched: true, family, model, effort });
  for (const text of ['讨论一下 Codex Astra 和 Gemini Neon 哪个更稳', '之前用 Codex Astra 跑过',
    '昨天用 Codex Astra，强度 High 失败了', '要不要用 Codex Astra，强度 High？', '能否用 Codex',
    '可以不用 Codex 吗', '为什么用 Codex Astra 会慢？', '对比 Codex Astra 和 Grok',
    '帮我看看这个报错，Codex Astra 怎么样', '用 Codex Astra 怎么样', '用 Codex Astra？', '用 Codex 之前跑过',
    '用 Codex 还是 Grok？', '用 Codex Astra 吗？', '讨论一下 Codex Astra 和 Neon', 'useCodex', 'useful Codex']) {
    assert.deepEqual(parseFirstMessageEngineDirective(text), { matched: false });
  }
});

test('alias selection honors model, embedded effort, cost and effort policy', () => {
  const live = structuredClone(config);
  live.agents['codex-worker'].runtime_options = { model: 'gpt-6.3-astra', allowed_efforts: ['high'] };
  live.agents['agy-worker'].runtime_options = { model: 'gemini-4-neon-low',
    allowed_models: ['gemini-4-neon-*', 'gemini-4-carbon-medium'], allowed_efforts: ['low', 'medium', 'high'] };
  const choose = firstMessageText => select({ config: live, firstMessageText });
  assert.equal(choose('这个分身用 Codex Astra').model, 'gpt-6.3-astra');
  assert.equal(choose('这个分身用Codex Astra').model, 'gpt-6.3-astra');
  assert.equal(choose('这个分身用 Codex Astra，帮我看看能不能做？').model, 'gpt-6.3-astra');
  const route = choose('用 Codex Astra，强度 High');
  assert.equal(route.model, 'gpt-6.3-astra');
  assert.equal(route.effort, 'high');
  assert.equal(choose('用 AGY Neon，强度 High').model, 'gemini-4-neon-high');
  assert.equal(choose('用 AGY Carbon，强度 中').model, 'gemini-4-carbon-medium');
  assert.equal(choose('用 Claude Sonnet').model, 'claude-sonnet');
  assert.equal(choose('用 Claude Opus').action, 'confirm_high_cost');
  for (const text of ['用 Codex Neon', '用 Codex Missing', '用 Codex --model', '用 AGY Carbon 强度 高']) {
    assert.equal(choose(text).reason, 'model_mismatch');
  }
  for (const text of ['用 Codex Astra，强度 低', '用 Codex Astra --effort', '用 AGY Neon 强度 最大',
    '用 AGY gemini-4-neon-low --effort high']) assert.equal(choose(text).reason, 'effort_disallowed');
  live.agents['codex-worker'].runtime_options.allowed_models = ['other'];
  assert.equal(choose('用 Codex Astra').reason, 'model_mismatch');
});

test('six desktop owners and eight mixed bindings keep scoped workers isolated', () => {
  for (const count of [6, 8]) {
    const agents = {}, bindings = [];
    const domains = ['personal', 'work', 'family_restricted'];
    for (let i = 0; i < count; i++) {
      const agent = 'owner' + i;
      agents[agent] = { runtime: i < 6 ? 'wait-queue' : 'agy-cli', trust_domain: domains[i % 3], allowed_roles: ['member'] };
      bindings.push({ agent, allowed_roles: ['member'] });
    }
    const live = { agents, channels: { discord: { bindings } } };
    for (const domain of domains) agents[domain] = { runtime: 'agy-cli', trust_domain: domain, allowed_roles: ['member'] };
    for (const parentBinding of bindings.slice(0, 6)) {
      const ownerId = parentBinding.agent;
      const choose = () => resolveThreadEngineSelection({ config: live, ownerId, parentBinding });
      const domain = agents[ownerId].trust_domain;
      assert.equal(choose().runtime_agent, domain);
      agents[domain].allowed_roles.push('extra');
      assert.equal(choose().ok, false);
      agents[domain].allowed_roles.pop();
    }
  }
});

test('dedicated personal codex-exec coordinator serializes main and same-domain peers without bleeding into threads or cross-domain peers', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-coord-codex-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const store = new RelayStateStore({ stateDir, quietStdout: true });
  const counterFile = path.join(tmp, 'counter.txt');
  const startedFile = path.join(tmp, 'main.started');
  const releaseFile = path.join(tmp, 'main.release');
  const callsFile = path.join(tmp, 'calls.jsonl');
  const scriptFile = path.join(tmp, 'fake-codex.mjs');
  const wrapperFile = path.join(tmp, 'fake-codex.sh');

  fs.writeFileSync(counterFile, '0');
  fs.writeFileSync(scriptFile, `
import fs from 'node:fs';
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('-o');
const outFile = outIdx >= 0 ? argv[outIdx + 1] : '';
const resumeSid = argv.find(a => /^sid-\\d+$/.test(a)) || '';
const prompt = fs.readFileSync(0, 'utf8');
let sid = resumeSid;
if (!sid) {
  const next = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8') || '0') + 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(next));
  sid = 'sid-' + next;
}
if (prompt.includes('HOLD_MAIN')) {
  fs.writeFileSync(${JSON.stringify(startedFile)}, sid);
  const deadline = Date.now() + 4500;
  while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 15));
  }
}
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv, sid, resumed: resumeSid, prompt }) + '\\n');
if (outFile) fs.writeFileSync(outFile, 'reply:' + sid);
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: sid }) + '\\n');
`);
  fs.writeFileSync(wrapperFile, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)} "$@"\n`, { mode: 0o755 });

  const cfg = {
    agents: {
      coord: {
        name: 'Coord',
        trust_domain: 'personal',
        runtime: 'codex-exec',
        runtime_options: { command: wrapperFile, cwd: tmp, model: 'gpt-6.3-astra', reasoning_effort: 'high', debounce_ms: 0, max_concurrency: 3, timeout_sec: 10 },
      },
      peer: { name: 'Peer', trust_domain: 'personal', runtime: 'wait-queue' },
      workpeer: { name: 'WorkPeer', trust_domain: 'work', runtime: 'wait-queue' },
    },
    channels: { discord: { bindings: [{ agent: 'coord', channel_id: 'chan-main', allowed_roles: ['owner'] }] } },
  };
  const runtime = getRuntimeAdapter('codex-exec');

  await runtime.deliver('coord', cfg.agents.coord, {
    id: '1001', channel: 'discord:chan-main', thread_id: 'discord:chan-main',
    source_type: 'human', sender: { id: 'owner-u1', role: 'owner', name: 'Ray' }, content: 'HOLD_MAIN hello main',
  }, store, { config: cfg });
  await pollUntil(() => fs.existsSync(startedFile));

  await runtime.deliver('coord', cfg.agents.coord, {
    id: 'rel_p1', target: 'coord', channel: 'local-peer:peer', thread_id: 'rel_thread_p1',
    source_type: 'agent', sender: { id: 'peer', name: 'Peer', role: 'agent' }, kind: 'request', content: 'from personal peer',
  }, store, { config: cfg });

  await runtime.deliver('coord', cfg.agents.coord, {
    id: '2001', channel: 'discord:thread:777', thread_id: 'discord:thread:777',
    source_type: 'human', sender: { id: 'owner-u1', role: 'owner', name: 'Ray' }, content: 'isolated thread msg',
  }, store, { config: cfg });
  await pollUntil(() => store.readListenerState('coord')?.runs_total === 1);

  // While main human turn is still held, thread 777 completed independently and peer is still queued.
  assert.equal(store.peekCount('coord'), 1);
  const midCalls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(midCalls.length, 1);
  assert.match(midCalls[0].prompt, /isolated thread msg/);
  assert.equal(midCalls[0].resumed, '');

  fs.writeFileSync(releaseFile, 'go');
  await pollUntil(() => store.readListenerState('coord')?.runs_total === 3);

  await runtime.deliver('coord', cfg.agents.coord, {
    id: 'rel_w1', target: 'coord', channel: 'local-peer:workpeer', thread_id: 'rel_thread_w1',
    source_type: 'agent', sender: { id: 'workpeer', name: 'WorkPeer', role: 'agent' }, kind: 'request', content: 'from work peer',
  }, store, { config: cfg, awaitCompletion: true });

  const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 4);
  const mainCall = calls.find(c => c.prompt.includes('HOLD_MAIN'));
  const peerCall = calls.find(c => c.prompt.includes('from personal peer'));
  const threadCall = calls.find(c => c.prompt.includes('isolated thread msg'));
  const workCall = calls.find(c => c.prompt.includes('from work peer'));
  for (const { argv } of calls) {
    assert.equal(argv[argv.indexOf('-m') + 1], 'gpt-6.3-astra');
    assert.ok(argv.some((v, i) => v === '-c' && argv[i + 1] === 'model_reasoning_effort=high'));
  }
  assert.equal(mainCall.resumed, '');
  assert.equal(peerCall.resumed, mainCall.sid);
  assert.notEqual(threadCall.sid, mainCall.sid);
  assert.equal(threadCall.resumed, '');
  assert.equal(workCall.resumed, '');
  assert.notEqual(workCall.sid, mainCall.sid);

  const st = store.readListenerState('coord');
  assert.equal(st.main_session.session_id, mainCall.sid);
  assert.equal(st.session_id, mainCall.sid);
  assert.equal(st.thread_sessions['discord:thread:777'].session_id, threadCall.sid);
  assert.equal(st.thread_sessions['rel_thread_w1'].session_id, workCall.sid);
  assert.equal(st.thread_sessions['discord:chan-main'], undefined);
  assert.equal(st.thread_sessions['rel_thread_p1'], undefined);
});

test('desktop owners default to same-domain AGY Neon High skipping Claude pool, map legacy --bind same-family only, and restrict locked owners', async t => {
  const { DiscordChannelAdapter } = await import('../src/adapters/channel/discord.mjs');
  const store = fixture(t);
  const pRoot = path.join(store.stateDir, 'p-threads');
  const wRoot = path.join(store.stateDir, 'w-threads');
  const famRoot = path.join(store.stateDir, 'fam');
  const docRoot = path.join(store.stateDir, 'doc');
  for (const d of [pRoot, wRoot, famRoot, docRoot]) fs.mkdirSync(d, { recursive: true });

  const live = {
    agents: {
      'owner-p': { runtime: 'wait-queue', trust_domain: 'personal' },
      'owner-w': { runtime: 'wait-queue', trust_domain: 'work' },
      'doc-spec': { runtime: 'agy-cli', trust_domain: 'personal', runtime_options: { cwd: docRoot, allowed_cwds: [docRoot], system_prompt_file: 'doc.md', model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high'] } },
      'fam-spec': { runtime: 'agy-cli', trust_domain: 'family_restricted', deny_peer_to: ['domain:work'], runtime_options: { cwd: famRoot, allowed_cwds: [famRoot], sandbox: true, system_prompt_file: 'fam.md', model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high'] } },
      'codex-legacy': { runtime: 'codex-exec', runtime_options: { cwd: pRoot, model: 'gpt-6.3-astra', sandbox: 'danger-full-access' } },
      'grok-legacy': { runtime: 'grok-cli', runtime_options: { cwd: pRoot, model: 'grok-4.7', sandbox: 'enabled' } },
      'claude-legacy': { runtime: 'agy-cli', runtime_options: { cwd: pRoot, model: 'claude-sonnet-5-5-medium', sandbox: true } },
      'agy-personal': { runtime: 'agy-cli', trust_domain: 'personal', deny_peer_to: ['domain:work'], runtime_options: { cwd: pRoot, allowed_cwds: [pRoot], sandbox: true, model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high'] } },
      'codex-personal': { runtime: 'codex-exec', trust_domain: 'personal', deny_peer_to: ['domain:work'], runtime_options: { cwd: pRoot, allowed_cwds: [pRoot], sandbox: 'workspace-write', model: 'gpt-6.3-astra', reasoning_effort: 'medium', allowed_models: ['gpt-6.3-astra'] } },
      'grok-personal': { runtime: 'grok-cli', trust_domain: 'personal', deny_peer_to: ['domain:work'], runtime_options: { cwd: pRoot, allowed_cwds: [pRoot], sandbox: 'enabled', model: 'grok-4.7', allowed_models: ['grok-4.7'] } },
      'agy-work': { runtime: 'agy-cli', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'], runtime_options: { cwd: wRoot, allowed_cwds: [wRoot], sandbox: true, model: 'gemini-4-neon-high', allowed_models: ['gemini-4-neon-high'] } },
      'codex-work': { runtime: 'codex-exec', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'], runtime_options: { cwd: wRoot, allowed_cwds: [wRoot], sandbox: 'workspace-write', model: 'gpt-6.3-astra', reasoning_effort: 'medium', allowed_models: ['gpt-6.3-astra'] } },
      'grok-work': { runtime: 'grok-cli', trust_domain: 'work', deny_peer_to: ['domain:personal', 'domain:family_restricted'], runtime_options: { cwd: wRoot, allowed_cwds: [wRoot], sandbox: 'enabled', model: 'grok-4.7', allowed_models: ['grok-4.7'] } },
    },
    channels: {
      discord: {
        bindings: [
          { agent: 'owner-p', channel_id: 'ch-p', enabled: true, inherit_parent_threads: true, bot_token_ref: 'env:MOCK' },
          { agent: 'owner-w', channel_id: 'ch-w', enabled: true, inherit_parent_threads: true, bot_token_ref: 'env:MOCK' },
          { agent: 'doc-spec', channel_id: 'ch-d', enabled: true, inherit_parent_threads: true, bot_token_ref: 'env:MOCK' },
          { agent: 'fam-spec', channel_id: 'ch-f', enabled: true, inherit_parent_threads: true, bot_token_ref: 'env:MOCK' },
        ],
      },
    },
  };

  // Default for personal and work owners selects same-domain AGY Gemini Neon High, skipping Claude pool.
  const defP = resolveThreadEngineSelection({ config: live, ownerId: 'owner-p', parentBinding: live.channels.discord.bindings[0] });
  assert.equal(defP.ok, true);
  assert.equal(defP.runtime_agent, 'agy-personal');
  assert.equal(defP.model, 'gemini-4-neon-high');
  const defW = resolveThreadEngineSelection({ config: live, ownerId: 'owner-w', parentBinding: live.channels.discord.bindings[1] });
  assert.equal(defW.runtime_agent, 'agy-work');

  // Legacy --engine codex-legacy / grok-legacy maps strictly within domain + engine family; claude-legacy cannot silently switch family.
  const mapP = resolveThreadEngineSelection({ config: live, ownerId: 'owner-p', parentBinding: live.channels.discord.bindings[0], explicitEngine: 'codex-legacy' });
  assert.equal(mapP.ok, true);
  assert.equal(mapP.runtime_agent, 'codex-personal');
  assert.equal(mapP.mapped_from, 'codex-legacy');
  const mapW = resolveThreadEngineSelection({ config: live, ownerId: 'owner-w', parentBinding: live.channels.discord.bindings[1], explicitEngine: 'grok-legacy' });
  assert.equal(mapW.ok, true);
  assert.equal(mapW.runtime_agent, 'grok-work');
  assert.equal(mapW.mapped_from, 'grok-legacy');
  assert.equal(resolveThreadEngineSelection({ config: live, ownerId: 'owner-p', parentBinding: live.channels.discord.bindings[0], explicitEngine: 'claude-legacy' }).ok, false);

  // Restricted doc-spec and fam-spec keep only their own authorized AGY option.
  assert.deepEqual(listAuthorizedThreadCandidates({ config: live, ownerId: 'doc-spec', parentBinding: live.channels.discord.bindings[2] }).map(c => c.runtime_agent), ['doc-spec']);
  assert.deepEqual(listAuthorizedThreadCandidates({ config: live, ownerId: 'fam-spec', parentBinding: live.channels.discord.bindings[3] }).map(c => c.runtime_agent), ['fam-spec']);
  assert.equal(resolveThreadEngineSelection({ config: live, ownerId: 'fam-spec', parentBinding: live.channels.discord.bindings[3], explicitEngine: 'codex-legacy' }).ok, false);

  // createThread --preselected --bind codex-legacy maps cleanly to codex-personal and stores mapped clone.
  process.env.MOCK = 'mock-tok';
  const adapter = new DiscordChannelAdapter();
  const created = await adapter.createThread({
    config: live, store, agent: 'owner-p', channelId: 'ch-p', name: 'mapped-thread',
    preselected: true, bindAgent: 'codex-legacy', owner: 'owner-p', cwd: pRoot,
    restJson: async () => ({ id: '5511', name: 'mapped-thread' }),
  });
  assert.equal(created.mapped_from, 'codex-legacy');
  assert.equal(created.binding.runtime_agent, 'codex-personal');
});

test('coordinator effort follows same-family preselection through manual and bound clones', async t => {
  const store = fixture(t);
  const model = 'gpt-6.3-astra';
  const pool = { model, reasoning_effort: 'medium' };
  const config = { agents: {
    coord: { ...personal, runtime: 'codex-exec', runtime_options: { model, reasoning_effort: 'high' } },
    'codex-personal': { ...personal, runtime: 'codex-exec', runtime_options: pool },
    'agy-personal': { ...personal, runtime: 'agy-cli', runtime_options: { model: 'gemini-4-neon-low' } },
    'grok-personal': { ...personal, runtime: 'grok-cli', runtime_options: { model: 'grok-4.7' } },
  }, channels: { discord: { bindings: [{ agent: 'coord', channel_id: '71', bot_token_ref: 'env:MOCK' }] } } };
  const ctx = { config, ownerId: 'coord' };
  const choose = (explicitEngine = 'codex-personal', explicitEffort) =>
    resolveThreadEngineSelection({ ...ctx, explicitEngine, explicitEffort });
  const route = choose();
  assert.equal(route.action, 'selected');
  assert.equal(threadOverrides(route).reasoning_effort, 'high');
  await materializeManualThreadClone({ ...ctx, store, threadId: '72', route });
  assert.equal(store.findCloneByThread('72').reasoning_effort, 'high');
  const { DiscordChannelAdapter } = await import('../src/adapters/channel/discord.mjs');
  const created = await new DiscordChannelAdapter().createThread({ config, store, agent: 'coord', owner: 'coord',
    channelId: '71', token: 'mock', name: 'subtask', preselected: true, bindAgent: 'codex-personal',
    restJson: async () => ({ id: '73', name: 'subtask' }) });
  assert.equal(created.binding.reasoning_effort, 'high');
  pool.allowed_efforts = ['medium'];
  assert.equal(choose().reason, 'effort_disallowed');
  assert.equal(choose(undefined, 'medium').effort, 'medium');
  assert.equal(choose('agy-personal').effort, 'low');
  assert.equal(choose('grok-personal').effort, '');
  config.agents.coord.runtime = 'agy-cli';
  assert.equal(choose('agy-personal').reason, 'effort_disallowed');
});

test('coordinator and same-runtime clone require exact actors and correlate one SLA at a time', async t => {
  const store = fixture(t);
  const coord = { ...personal, runtime: 'codex-exec', allow_peer_to: ['coord'] };
  const config = { agents: { coord } };
  const clone = await store.upsertClone({ owner: 'coord', slug: 'task', agent: 'coord', channel_id: '91' });
  const send = args => sendPeerMessage({ config, store, queuePush: true, body: 'local', ...args });
  t.after(() => { delete process.env.AGENT_RELAY_ACTOR; });
  process.env.AGENT_RELAY_ACTOR = 'coord';
  const toAgent = clone.clone_id;
  coord.deny_peer_to = [toAgent];
  assert.match((await send({ toAgent })).error, /peer_denied/);
  delete coord.deny_peer_to;
  coord.allow_peer_to = ['other'];
  assert.match((await send({ toAgent })).error, /peer_denied/);
  coord.allow_peer_to = ['coord'];
  const a = await send({ toAgent }), b = await send({ toAgent });
  const threadId = b.id;
  assert.ok(a.ok && b.ok);
  process.env.AGENT_RELAY_ACTOR = toAgent;
  assert.equal((await send({ fromAgent: 'coord', toAgent })).error, 'actor_mismatch');
  const reply = await send({ toAgent: 'coord', threadId, kind: 'reply', replyTo: b.id });
  assert.ok(reply.ok, reply.error);
  assert.deepEqual(store.readSlaRequests().filter(r => !r.resolved_at).map(r => r.id), [a.id]);
});

test('cross-engine sandbox inheritance allows equivalent or stricter known levels', () => {
  const check = (sandbox, parent = 'workspace-write') => checkLeastPrivilegeInheritance({
    parentId: 'owner', parentCfg: { runtime: 'codex-exec', runtime_options: { sandbox: parent } },
    candidateId: 'pool', candidateCfg: { runtime: sandbox === true ? 'agy-cli' : 'grok-cli', runtime_options: { sandbox } },
  });
  for (const value of [true, 'enabled', 'on', 'sandboxed', 'read-only', 'readonly', 'ro']) assert.ok(check(value).ok);
  for (const value of [false, 'danger-full-access', 'off', 'disabled', 'none', 'full-access', undefined, 'custom']) {
    assert.equal(check(value).reason, 'sandbox_mismatch');
  }
  assert.equal(check(true, 'ro').reason, 'sandbox_mismatch');
  assert.equal(check(undefined, false).reason, 'sandbox_mismatch');
  assert.ok(check('custom', 'custom').ok);
  assert.equal(check('other', 'custom').reason, 'sandbox_mismatch');
});

test('same-domain role failure takes priority over an earlier unscoped pool', () => {
  const agents = {
    owner: { runtime: 'wait-queue', trust_domain: 'personal', allowed_roles: ['owner'] },
    restricted: { runtime: 'codex-exec', trust_domain: 'personal', allowed_owners: ['other'] },
    legacy: { runtime: 'codex-exec' },
    scoped: { runtime: 'codex-exec', trust_domain: 'personal', allowed_roles: ['owner', 'user'] },
  };
  assert.equal(resolveThreadEngineSelection({ config: { agents }, ownerId: 'owner', explicitEngine: 'codex' }).reason,
    'roles_restricted');
});

test('thread choices isolate scoped helpers from shared personal engines', () => {
  const config = coordinatorConfig();
  const shared = ['shared-codex', 'shared-agy', 'shared-grok', 'shared-claude'];
  for (const parentBinding of config.channels.discord.bindings) {
    const ownerId = parentBinding.agent;
    const ctx = { config, parentBinding, ownerId };
    const expected = ownerId === 'coord-repo' ? ['coord-repo', 'agy-coord-repo', 'grok-coord-repo'] : shared;
    const choices = [ownerId === 'queue' ? 'shared-agy' : ownerId, ...expected];
    for (const [i, explicitEngine] of ['', 'codex', 'agy', 'grok', 'claude'].entries()) {
      const route = resolveThreadEngineSelection({ ...ctx, explicitEngine });
      assert.equal(route.ok, Boolean(choices[i]), ownerId + '/' + explicitEngine);
      assert.equal(route.runtime_agent, choices[i]);
      if (ownerId === 'coord-repo' && route.ok) {
        const opts = config.agents[route.runtime_agent].runtime_options;
        assert.equal(opts.sandbox, ['danger-full-access', 'danger-full-access', true, 'enabled'][i]);
        assert.ok(!opts.extra_args?.includes('--dangerously-bypass-approvals-and-sandbox'));
        assert.ok(!opts.extra_args?.includes('--dangerously-bypass-hook-trust'));
      }
    }
    assert.deepEqual(listAuthorizedThreadCandidates(ctx).map(c => c.runtime_agent).sort(), [...expected].sort());
  }
  const ctx = { config, ownerId: 'coord-repo', explicitEngine: 'coord-repo' };
  for (const explicitEngine of shared) {
    assert.equal(resolveThreadEngineSelection({ ...ctx, explicitEngine }).ok, false);
  }
  config.agents['coord-repo'].allowed_owners = ['other'];
  assert.equal(resolveThreadEngineSelection(ctx).reason, 'owner_restricted');
  config.agents['coord-repo'].allowed_owners = ['*'];
  assert.ok(resolveThreadEngineSelection(ctx).ok);
});
