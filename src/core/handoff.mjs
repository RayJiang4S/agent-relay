import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expandPath } from './config.mjs';

const MAX_HANDOFF_BODY_CHARS = 6000;
const HANDOFF_META_PREFIX = '<!-- AGENT_RELAY_HANDOFF ';
const HANDOFF_META_SUFFIX = ' -->';

const HANDOFF_SUMMARY_PROMPT = [
  '当前任务即将交接给另一个执行引擎，请仅基于你当前会话里的真实上下文生成精简交接摘要（严禁编造、严禁改写工作区文件）。',
  '请严格用中文按以下五节输出，控制在 1200 字以内：',
  '1. 目标：一句话说清当前任务目标与约束',
  '2. 当前进展：已完成事项与当前验证状态',
  '3. 关键决策：已确认的技术方案与不可违背限制',
  '4. 相关文件：实际涉及的文件路径或符号',
  '5. 待办事项：下一步直接要做的事情',
].join('\n');

export function validateHandoffContent(rawText) {
  const content = String(rawText || '').trim();
  if (!content) return { ok: false, reason: 'empty', content: '' };
  if (/^\[PUSH_ERROR\b/i.test(content)) return { ok: false, reason: 'error_payload', content: '' };
  if (content.length < 30) return { ok: false, reason: 'too_short', content: '' };
  const clipped = content.length > MAX_HANDOFF_BODY_CHARS
    ? content.slice(0, MAX_HANDOFF_BODY_CHARS - 12).trimEnd() + '\n…（已截断）'
    : content;
  return { ok: true, content: clipped };
}

function resolveSafeUserHandoff(cwd) {
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return '';
  try {
    const canonCwd = fs.realpathSync(expandPath(rawCwd));
    const candidate = path.join(canonCwd, 'handoff.md');
    if (!fs.existsSync(candidate)) return '';
    const canonFile = fs.realpathSync(candidate);
    if (!canonFile.startsWith(canonCwd + path.sep) || !fs.statSync(canonFile).isFile()) return '';
    return canonFile;
  } catch {
    return '';
  }
}

export function inspectHandoffReadiness({ config, store, clone }) {
  if (!clone?.runtime_agent) {
    return { ready: false, mode: 'unavailable', requiresInference: false, reason: 'missing_runtime' };
  }
  const st = store?.readListenerState?.(clone.runtime_agent);
  const threadKey = String(clone.thread_id || '').trim();
  const sess = (threadKey && st?.thread_sessions?.[threadKey]?.session_id)
    || (clone.channel_id && st?.thread_sessions?.[clone.channel_id]?.session_id);
  if (sess) {
    return { ready: true, mode: 'session_summary', requiresInference: true, sessionId: String(sess) };
  }
  const userHandoffPath = resolveSafeUserHandoff(clone.cwd || config?.agents?.[clone.runtime_agent]?.runtime_options?.cwd);
  if (userHandoffPath) {
    try {
      const check = validateHandoffContent(fs.readFileSync(userHandoffPath, 'utf8'));
      if (check.ok) {
        return { ready: true, mode: 'copy_user_handoff', requiresInference: false, userHandoffPath };
      }
    } catch {}
  }
  return {
    ready: false,
    mode: 'unavailable',
    requiresInference: false,
    reason: '当前分身尚未产生可延续的会话记录，且工作目录缺少有效的 handoff.md。',
  };
}

async function defaultGenerateSummary({ config, store, clone, readiness, timeoutMs = 60_000 }) {
  const { getRuntimeAdapter } = await import('../adapters/runtime/registry.mjs');
  const { extractPushResult } = await import('../adapters/runtime/push-runner.mjs');
  const runtimeAgent = clone.runtime_agent;
  const agentCfg = config?.agents?.[runtimeAgent];
  if (!agentCfg) return { ok: false, error: `unknown runtime agent ${runtimeAgent}` };
  const adapter = getRuntimeAdapter(agentCfg.runtime);
  const effectiveCfg = {
    ...agentCfg,
    runtime_options: {
      ...agentCfg.runtime_options,
      auto_reply: false,
      ...(clone.model ? { model: clone.model } : {}),
      ...(clone.reasoning_effort ? { reasoning_effort: clone.reasoning_effort } : {}),
      ...(clone.orchestrator_planner ? { orchestrator_planner: clone.orchestrator_planner } : {}),
    },
  };
  const fakeItem = {
    thread_id: clone.thread_id,
    meta: {
      runtime_overrides: {
        ...(clone.cwd ? { cwd: clone.cwd } : {}),
        timeout_ms: timeoutMs,
      },
    },
  };
  const prevState = store.readListenerState(runtimeAgent) || {};
  const spec = await adapter.buildCommand({
    agentId: runtimeAgent,
    agentCfg: effectiveCfg,
    prompt: HANDOFF_SUMMARY_PROMPT,
    items: [fakeItem],
    store,
    prevState,
    memoryOnly: false,
  });
  try {
    const res = await adapter._execCommand(spec, { timeoutMs });
    const parsed = extractPushResult(res.stdout, spec.outputFormat || effectiveCfg.runtime_options.output_format, spec.outputFile);
    if (res.code !== 0 || res.timedOut || parsed.error) {
      return { ok: false, error: parsed.error || res.stderr?.trim() || `exit=${res.code}` };
    }
    return { ok: true, text: parsed.replyText };
  } finally {
    if (spec?.cleanup) {
      try { spec.cleanup(); } catch {}
    }
  }
}

export async function buildManagedHandoff({
  config,
  store,
  clone,
  toRuntime,
  generateSummaryFn = defaultGenerateSummary,
  timeoutMs = 60_000,
}) {
  const readiness = inspectHandoffReadiness({ config, store, clone });
  if (!readiness.ready) {
    return { ok: false, reason: 'no_valid_handoff', message: readiness.reason };
  }

  let bodyRaw = '';
  if (readiness.mode === 'session_summary') {
    let summary;
    try {
      summary = await generateSummaryFn({ config, store, clone, readiness, timeoutMs });
    } catch (err) {
      return { ok: false, reason: 'summary_failed', message: `生成交接摘要失败：${err?.message || err}` };
    }
    const text = typeof summary === 'string' ? summary : summary?.ok ? summary.text : '';
    if (typeof summary === 'object' && summary && !summary.ok) {
      return { ok: false, reason: 'summary_failed', message: `生成交接摘要失败：${summary.error || 'unknown error'}` };
    }
    bodyRaw = text;
  } else {
    try {
      bodyRaw = fs.readFileSync(readiness.userHandoffPath, 'utf8');
    } catch (err) {
      return { ok: false, reason: 'handoff_read_failed', message: `读取 handoff.md 失败：${err?.message || err}` };
    }
  }

  const validated = validateHandoffContent(bodyRaw);
  if (!validated.ok) {
    return {
      ok: false,
      reason: 'invalid_handoff',
      message: '生成的交接内容为空或无效，已中止切换以保留原会话上下文。',
    };
  }

  const dir = store.managedHandoffsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = crypto.createHash('sha1').update(String(clone.clone_id)).digest('hex').slice(0, 12);
  const filePath = path.join(dir, `${hash}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.md`);
  const meta = {
    clone_id: clone.clone_id,
    thread_id: clone.thread_id,
    trust_domain: String(clone.trust_domain || config?.agents?.[clone.owner]?.trust_domain || 'default'),
    from_runtime: clone.runtime_agent,
    to_runtime: toRuntime,
    mode: readiness.mode,
    created_at: Date.now(),
  };
  const payload = `${HANDOFF_META_PREFIX}${JSON.stringify(meta)}${HANDOFF_META_SUFFIX}\n${validated.content}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);

  return {
    ok: true,
    handoffPath: filePath,
    managed: true,
    mode: readiness.mode,
    bytes: Buffer.byteLength(payload, 'utf8'),
  };
}

export function readValidatedManagedHandoff(store, clone, config = {}) {
  const filePath = String(clone?.handoff_path || '').trim();
  if (!filePath) return { ok: false, reason: 'missing_path' };
  let raw = '';
  try {
    raw = fs.readFileSync(expandPath(filePath), 'utf8');
  } catch {
    return { ok: false, reason: 'missing_file' };
  }

  if (clone.handoff_managed) {
    if (!store.isManagedHandoffPath(filePath)) {
      return { ok: false, reason: 'unmanaged_path_mismatch' };
    }
    const nl = raw.indexOf('\n');
    const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
    if (!firstLine.startsWith(HANDOFF_META_PREFIX) || !firstLine.endsWith(HANDOFF_META_SUFFIX)) {
      return { ok: false, reason: 'missing_handoff_metadata' };
    }
    let meta;
    try {
      meta = JSON.parse(firstLine.slice(HANDOFF_META_PREFIX.length, -HANDOFF_META_SUFFIX.length));
    } catch {
      return { ok: false, reason: 'invalid_handoff_metadata' };
    }
    const cloneDomain = String(clone.trust_domain || config?.agents?.[clone.owner]?.trust_domain || 'default');
    if (meta.clone_id !== clone.clone_id || meta.thread_id !== clone.thread_id || meta.trust_domain !== cloneDomain) {
      return { ok: false, reason: 'handoff_scope_mismatch' };
    }
    raw = nl >= 0 ? raw.slice(nl + 1) : '';
  }

  const check = validateHandoffContent(raw);
  if (!check.ok) return { ok: false, reason: check.reason };
  return { ok: true, text: check.content };
}

export async function applyPendingCrossEngineSwitch({
  config,
  store,
  clone,
  pendingSwitch,
  generateSummaryFn,
  triggerDrain,
}) {
  if (!pendingSwitch?.toRuntime) return { ok: false, reason: 'missing_target' };
  const hRes = await buildManagedHandoff({
    config,
    store,
    clone,
    toRuntime: pendingSwitch.toRuntime,
    ...(generateSummaryFn ? { generateSummaryFn } : {}),
  });
  if (!hRes.ok) {
    await store.setPendingCloneSwitch(clone.clone_id, null).catch(() => {});
    store.log(`PENDING_SWITCH_ABORT clone=${clone.clone_id} reason=${hRes.reason}`);
    return hRes;
  }
  const fromRuntime = clone.runtime_agent;
  await store.switchCloneRuntime(clone.clone_id, {
    toRuntime: pendingSwitch.toRuntime,
    mode: 'summary',
    handoffPath: hRes.handoffPath,
    model: pendingSwitch.model ?? '',
    reasoningEffort: pendingSwitch.reasoning_effort ?? '',
    orchestratorPlanner: pendingSwitch.orchestrator_planner ?? '',
    managedHandoff: true,
    preserveSourceSession: true,
  });
  store.moveQueuedThreadItems(fromRuntime, pendingSwitch.toRuntime, clone.thread_id, clone.channel_id);
  if (typeof triggerDrain === 'function') {
    await triggerDrain(pendingSwitch.toRuntime);
  }
  return { ok: true, handoffPath: hRes.handoffPath };
}
