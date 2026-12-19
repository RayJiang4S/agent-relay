export { canonicalPath } from '../../core/session-routing.mjs';
import { canonicalPath, MAIN_SESSION_KEY, resolveSessionKey, resolveMainSessionDecision } from '../../core/session-routing.mjs';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandPath } from '../../core/config.mjs';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { readValidatedManagedHandoff } from '../../core/handoff.mjs';
import { isPidAlive } from '../../core/proc.mjs';
import { RuntimeAdapter } from '../interfaces.mjs';

export function isAgyOrchestratorModel(model) {
  return /^gemini-pro-orchestrator(?:-neon)?$/i.test(model);
}

export function detectEmbeddedEffort(modelId, label = '') {
  const idMatch = String(modelId || '').trim().match(/-(none|low|medium|high|xhigh|max)$/i);
  if (idMatch) return idMatch[1].toLowerCase();
  const labelMatch = String(label || '').trim().match(/\((none|low|medium|high|xhigh|max)\)\s*$/i);
  return labelMatch ? labelMatch[1].toLowerCase() : '';
}

export function matchesModelPattern(value, pattern) {
  const v = String(value || '').trim();
  const p = String(pattern || '').trim();
  if (!v || !p) return false;
  const regex = new RegExp('^' + p.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return regex.test(v);
}

export function isModelAllowed(model, allowedModels) {
  if (!Array.isArray(allowedModels) || !model) return true;
  return allowedModels.some((pat) => matchesModelPattern(model, pat));
}

export function isEffortAllowed(effort, allowedEfforts) {
  if (!Array.isArray(allowedEfforts) || !effort) return true;
  return allowedEfforts.some((pat) => matchesModelPattern(effort, pat));
}

const ABORT_CONTEXT_TTL = 30 * 60 * 1000;

function signalWorker(child, signal, detached = true) {
  if (!child?.pid) return;
  if (detached && process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  try { child.kill(signal); } catch {}
}

function createDiscordRun(agentId, items, lastThreadId, memory) {
  const item = items.findLast(it => it.source_type === 'human' && it.meta?.discord_channel_id && (it.msg_id || it.id));
  if (!item) return {};
  const channelId = item.meta.discord_channel_id;
  // createEnvelope stores msg_id as id and defaults thread_id to that same id.
  const msgId = item.msg_id || item.id;
  const batchMsgIds = [...new Set(
    items
      .filter((it) => it.source_type === 'human' && String(it.meta?.discord_channel_id || '') === String(channelId) && (it.msg_id || it.id))
      .map((it) => String(it.msg_id || it.id))
  )];
  const threadKey = lastThreadId && lastThreadId !== msgId ? lastThreadId : 'discord:' + channelId;
  const memKey = agentId + '::' + threadKey;
  const originalText = String(item.content || '').trim() ||
    (item.attachments?.length ? `[附件 ${item.attachments.length} 个]` : '');
  const prev = memory.get(memKey);
  memory.delete(memKey);
  const now = Date.now();
  for (const [key, value] of memory) {
    if (now - value.at >= ABORT_CONTEXT_TTL) memory.delete(key);
  }
  const run = {
    agentId, channelId, msgId, batchMsgIds, threadKey, originalText,
    aborted: false, finished: false, child: null, killTimer: null,
    abort() {
      if (run.aborted || run.finished) return false;
      run.aborted = true;
      if (originalText) memory.set(memKey, { text: originalText, at: Date.now() });
      if (run.child?.pid) {
        signalWorker(run.child, 'SIGTERM');
        run.killTimer = setTimeout(() => signalWorker(run.child, 'SIGKILL'), 3000);
      }
      return true;
    },
  };
  return { run, previousText: prev && now - prev.at < ABORT_CONTEXT_TTL ? prev.text : '' };
}

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendTail(cur, chunk, maxBytes = 65536) {
  const next = cur + String(chunk || '');
  return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
}

const CLI_ERR_NOISE_RE = /^(for more information\b|usage:|try ['"`]?--help)/i;

/**
 * Extract a concise, informative error summary from multi-line CLI stderr/stdout,
 * preferring explicit `error:`/`fatal:` lines over trailing clap help hints.
 */
export function summarizeProcessError(stderr, stdout, exitCode = 1) {
  const raw = String(stderr || '').trim() || String(stdout || '').trim();
  if (!raw) return `exit_code=${exitCode}`;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return `exit_code=${exitCode}`;

  const errIdx = lines.findIndex((l) => /^(error|fatal|exception)\b[:\s]/i.test(l));
  if (errIdx >= 0) {
    const picked = [lines[errIdx]];
    if (errIdx + 1 < lines.length && !CLI_ERR_NOISE_RE.test(lines[errIdx + 1])) {
      picked.push(lines[errIdx + 1]);
    }
    return picked.join(' | ').slice(0, 200);
  }

  const meaningful = lines.filter((l) => !CLI_ERR_NOISE_RE.test(l));
  if (meaningful.length > 0) {
    return meaningful.slice(0, 2).join(' | ').slice(0, 200);
  }
  return lines[lines.length - 1].slice(0, 200);
}

function tryParseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractTextField(obj) {
  for (const key of ['result', 'response', 'text', 'output', 'message']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  if (typeof obj.content === 'string' && obj.content.trim()) {
    return obj.content.trim();
  }
  if (Array.isArray(obj.content)) {
    const joined = obj.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
    if (joined) return joined;
  }
  return '';
}

function extractSessionId(obj) {
  for (const key of ['session_id', 'conversation_id', 'conversationId', 'sessionId', 'thread_id', 'threadId']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return '';
}

function readNonEmptyOutputFile(outputFile) {
  if (!outputFile) return '';
  try {
    if (fs.existsSync(outputFile)) {
      const content = fs.readFileSync(outputFile, 'utf8').trim();
      if (content) return content;
    }
  } catch {}
  return '';
}

export const AUTO_REPLY_DIRECTIVE =
  '[RELAY_AUTO_REPLY]: Output ONLY your final reply text directly. NEVER run agent-relay reply or send a duplicate --kind reply to the current caller or inbound channel. The daemon delivers text/voice automatically. You may use agent-relay send --kind request|notify to collaborate with your owner or permitted peers/clones. If input_mode=voice, inspect the attached audio file first and answer concisely in natural spoken phrasing.';

export function asList(val) {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return [];
}

export function isPathWithinRoot(targetCanon, rootCanon) {
  if (targetCanon === rootCanon) return true;
  const prefix = rootCanon === path.sep ? rootCanon : `${rootCanon}${path.sep}`;
  return targetCanon.startsWith(prefix);
}

/**
 * Validate a caller-requested directory (`cwd` or `add_dir`) strictly against configured
 * `allowed_cwds` (or the agent's configured base `cwd`), preventing symlink/sibling escapes.
 */
export function resolveAllowedPath(rawPath, opts, baseCwd, { runtimeName, fieldName }) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) {
    throw new Error(`${runtimeName} override rejected: empty ${fieldName}`);
  }
  const canon = canonicalPath(raw);
  const allowedRoots = [...asList(opts?.allowed_cwds), ...(baseCwd ? [baseCwd] : [])].map(canonicalPath);
  if (allowedRoots.length === 0 || !allowedRoots.some((root) => isPathWithinRoot(canon, root))) {
    throw new Error(`${runtimeName} override rejected: ${fieldName} "${raw}" is not permitted by allowed_cwds`);
  }
  return canon;
}

/**
 * Merge static `opts.add_dirs` with caller `overrides.add_dirs` after validating each override
 * against `allowed_cwds`, deduplicating by canonical path while preserving order.
 */
export function resolveAddDirs(opts, overrides, baseCwd, { runtimeName }) {
  const baseDirs = asList(opts?.add_dirs).map((d) => expandPath(d));
  if (overrides?.add_dirs === undefined) {
    const seen = new Set();
    const out = [];
    for (const d of baseDirs) {
      const key = canonicalPath(d);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(d);
      }
    }
    return out;
  }

  const reqList = Array.isArray(overrides.add_dirs)
    ? overrides.add_dirs
    : typeof overrides.add_dirs === 'string'
      ? [overrides.add_dirs]
      : null;
  if (!reqList) {
    throw new Error(`${runtimeName} override rejected: add_dirs must be an array of paths`);
  }
  const validatedReq = reqList.map((dir) =>
    resolveAllowedPath(dir, opts, baseCwd, { runtimeName, fieldName: 'add_dir' })
  );
  const seen = new Set();
  const merged = [];
  for (const d of [...baseDirs, ...validatedReq]) {
    const key = canonicalPath(d);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(d);
    }
  }
  return merged;
}

export function latestThreadId(items) {
  return items.findLast((it) => typeof it?.thread_id === 'string' && it.thread_id.trim())?.thread_id.trim() || '';
}

export function sessionMetadata(effective) {
  return {
    cwd: canonicalPath(effective.cwd || process.cwd()),
    sandbox: effective.sandbox,
    add_dirs: effective.add_dirs.map(canonicalPath),
  };
}

// Apply the saved context atomically. A rejected field must leave fresh-start options intact.
export function resumeThread(entry, effective, opts, runtimeName, resolveSandbox) {
  if (effective.ephemeral || opts.resume === false || typeof entry?.session_id !== 'string' || !entry.session_id.trim()) {
    return '';
  }
  const { overrides, baseCwd, baseSandbox } = effective;
  let { cwd, sandbox, add_dirs: addDirs } = effective;
  try {
    if (overrides.cwd !== undefined) {
      if (canonicalPath(entry.cwd || baseCwd || process.cwd()) !== canonicalPath(cwd)) return '';
    } else if (entry.cwd) {
      // Without a configured cwd the runner itself supplies the default directory.
      if (baseCwd || entry.cwd !== canonicalPath(process.cwd())) {
        cwd = resolveAllowedPath(entry.cwd, opts, baseCwd, { runtimeName, fieldName: 'cwd' });
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return '';
      }
    }

    if (overrides.sandbox !== undefined) {
      if ((entry.sandbox ?? baseSandbox) !== sandbox) return '';
    } else if (entry.sandbox !== undefined) {
      sandbox = resolveSandbox(entry.sandbox, baseSandbox);
    }

    const saved = Array.isArray(entry.add_dirs) ? entry.add_dirs : undefined;
    if (overrides.add_dirs !== undefined) {
      // Legacy Grok and Agy records did not track additional directories.
      if (saved || runtimeName === 'codex-exec') {
        const previous = new Set((saved ?? asList(opts.add_dirs)).map(canonicalPath));
        if (addDirs.some((dir) => !previous.has(canonicalPath(dir)))) return '';
      }
    } else if (saved?.length) {
      // Static directories remain explicitly authorized even outside allowed_cwds.
      const configured = new Set(addDirs.map(canonicalPath));
      addDirs = saved.map((dir) => configured.has(dir)
        ? dir
        : resolveAllowedPath(dir, opts, baseCwd, { runtimeName, fieldName: 'add_dir' }));
    }
  } catch {
    return '';
  }
  Object.assign(effective, { cwd, sandbox, add_dirs: addDirs });
  return entry.session_id.trim();
}

function compactClip(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!maxChars || maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  if (maxChars <= 16) return s.slice(0, maxChars);
  if (maxChars < 48) return `${s.slice(0, maxChars - 1)}…`;
  const headLen = Math.floor((maxChars - 3) * 0.6);
  const tailLen = maxChars - 3 - headLen;
  return `${s.slice(0, headLen).trimEnd()} … ${s.slice(s.length - tailLen).trimStart()}`;
}

async function probeGitDirtySummary(cwd) {
  if (!cwd) return '';
  let resolved = '';
  try {
    resolved = expandPath(String(cwd));
    if (!fs.existsSync(resolved)) return '';
  } catch {
    return '';
  }
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'],
      { cwd: resolved, timeout: 1500, maxBuffer: 256 * 1024 }
    );
    const lines = String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length >= 4);
    if (lines.length === 0) return 'git=clean';
    const names = [];
    for (const line of lines.slice(0, 3)) {
      let rawName = line.slice(3).trim();
      const arrowIdx = rawName.indexOf(' -> ');
      if (arrowIdx >= 0) rawName = rawName.slice(arrowIdx + 4).trim();
      rawName = rawName.replace(/^"(.*)"$/, '$1');
      const base = path.basename(rawName);
      if (base && !names.includes(base)) names.push(base);
    }
    const suffix = lines.length > names.length ? `, +${lines.length - names.length}` : '';
    const sample = names.length > 0 ? ` (${compactClip(names.join(', '), 44)}${suffix})` : '';
    return `git=${lines.length} changed${sample}`;
  } catch {
    return '';
  }
}

export function formatPushErrorBody(agentId, error, diagnostics = '', maxTotalChars = 600) {
  const header = `[PUSH_ERROR agent=${agentId}] ${error || 'unknown push runtime error'}`;
  const diag = typeof diagnostics === 'string' ? diagnostics.trim() : '';
  if (!diag || header.length + 2 >= maxTotalChars) {
    return header.length > maxTotalChars ? `${header.slice(0, maxTotalChars - 1)}…` : header;
  }
  const avail = maxTotalChars - header.length - 1;
  if (diag.length <= avail) return `${header}\n${diag}`;
  const nl = diag.indexOf('\n');
  if (nl > 0 && nl < avail - 12) {
    const firstLine = diag.slice(0, nl);
    const rest = diag.slice(nl + 1).trim();
    const restAvail = avail - firstLine.length - 1;
    if (rest && restAvail >= 12) {
      return `${header}\n${firstLine}\n${compactClip(rest, restAvail)}`;
    }
    return `${header}\n${firstLine}`;
  }
  return `${header}\n${compactClip(diag, avail)}`;
}

/**
 * Extract reply text, resume session ID, structured error, and incremental progress telemetry
 * (partial `agent_message`s, last JSONL event, non-JSON stdout lines) from a headless CLI stdout payload.
 */
export function extractPushResult(stdout, outputFormat = '', outputFile = '') {
  const fileText = readNonEmptyOutputFile(outputFile);
  const trimmed = String(stdout || '').trim();
  const baseEmpty = {
    replyText: fileText,
    sessionId: '',
    error: '',
    agentMessages: fileText ? [fileText] : [],
    nonJsonLines: [],
    lastEvent: '',
  };
  if (!trimmed) return baseEmpty;

  if (outputFormat === 'json' || outputFormat === 'jsonl' || trimmed.startsWith('{')) {
    const obj = tryParseJsonObject(trimmed);
    if (obj) {
      let error = '';
      if (typeof obj.error === 'string' && obj.error.trim()) {
        error = obj.error.trim();
      } else if (typeof obj.status === 'string' && obj.status.trim().toUpperCase() === 'ERROR') {
        error = 'runtime returned status=ERROR';
      } else if (obj.is_error === true) {
        error =
          extractTextField(obj) ||
          (typeof obj.subtype === 'string' && obj.subtype.trim()) ||
          'runtime returned is_error=true';
      }
      const extractedText = fileText || extractTextField(obj);
      const msgs = [];
      if (extractedText) msgs.push(extractedText);
      return {
        replyText: extractedText,
        sessionId: extractSessionId(obj),
        error,
        agentMessages: msgs,
        nonJsonLines: [],
        lastEvent: typeof obj.type === 'string' ? obj.type : '',
      };
    }

    const lines = trimmed.split(/\r?\n/);
    let sessionId = '';
    let replyText = '';
    let error = '';
    let parsedAny = false;
    let lastEvent = '';
    const agentMessages = [];
    const nonJsonLines = [];

    const pushMsg = (txt) => {
      const clean = String(txt || '').trim();
      if (!clean) return;
      if (agentMessages[agentMessages.length - 1] !== clean) {
        agentMessages.push(clean);
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!line.startsWith('{')) {
        nonJsonLines.push(line);
        continue;
      }
      const item = tryParseJsonObject(line);
      if (!item) {
        // Skip truncated JSONL lines written mid-flush during SIGTERM/SIGKILL
        if (!line.startsWith('{"')) nonJsonLines.push(line);
        continue;
      }
      parsedAny = true;

      if (typeof item.type === 'string' && item.type) {
        const subType = typeof item.item?.type === 'string' && item.item.type ? `(${item.item.type})` : '';
        lastEvent = `${item.type}${subType}`;
      }

      if (item.type === 'thread.started' && typeof item.thread_id === 'string' && item.thread_id.trim()) {
        sessionId = item.thread_id.trim();
      } else {
        const sid = extractSessionId(item);
        if (sid) sessionId = sid;
      }

      if (
        (item.type === 'item.completed' || item.type === 'item.updated') &&
        item.item?.type === 'agent_message' &&
        typeof item.item.text === 'string' &&
        item.item.text.trim()
      ) {
        replyText = item.item.text.trim();
        pushMsg(replyText);
      } else {
        const txt = extractTextField(item);
        if (txt) {
          replyText = txt;
          pushMsg(txt);
        }
      }

      if (item.type === 'error') {
        const msg = typeof item.message === 'string' ? item.message : typeof item.error === 'string' ? item.error : '';
        if (msg.trim()) error = msg.trim();
      } else if (item.type === 'turn.failed') {
        const msg = typeof item.error?.message === 'string'
          ? item.error.message
          : typeof item.error === 'string'
            ? item.error
            : 'turn.failed';
        if (msg.trim()) error = msg.trim();
      } else if (typeof item.error === 'string' && item.error.trim()) {
        error = item.error.trim();
      } else if (typeof item.status === 'string' && item.status.trim().toUpperCase() === 'ERROR') {
        error = 'runtime returned status=ERROR';
      } else if (item.is_error === true && !error) {
        error =
          extractTextField(item) ||
          (typeof item.subtype === 'string' && item.subtype.trim()) ||
          'runtime returned is_error=true';
      }
    }

    if (fileText) pushMsg(fileText);

    if (parsedAny) {
      return {
        replyText: fileText || replyText,
        sessionId,
        error,
        agentMessages,
        nonJsonLines,
        lastEvent,
      };
    }
  }

  const plainLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return {
    replyText: fileText || trimmed,
    sessionId: '',
    error: '',
    agentMessages: fileText ? [fileText] : [],
    nonJsonLines: plainLines,
    lastEvent: '',
  };
}

export async function buildPushDiagnostics({
  durationMs,
  timedOut = false,
  code = 1,
  parsed = null,
  stderr = '',
  cwd = '',
  primaryError = '',
  maxChars = 480,
} = {}) {
  const metaParts = [];
  if (Number.isFinite(durationMs)) metaParts.push(`elapsed=${Math.max(0, Math.round(durationMs))}ms`);
  if (!timedOut && Number.isInteger(code)) metaParts.push(`exit=${code}`);
  if (parsed?.sessionId) metaParts.push(`session=${parsed.sessionId}`);

  const gitHint = await probeGitDirtySummary(cwd);
  if (gitHint) metaParts.push(gitHint);

  const rawMsgs = Array.isArray(parsed?.agentMessages) ? parsed.agentMessages : [];
  const msgs = rawMsgs.filter((m) => m && (!primaryError || m !== primaryError));
  if (msgs.length === 0 && parsed?.lastEvent) {
    metaParts.push(`last_event=${parsed.lastEvent}`);
  }

  const metaLine = metaParts.join(' ');
  const remaining = maxChars - metaLine.length - 1;
  if (remaining < 24) {
    return compactClip(metaLine, maxChars);
  }

  let activityLine = '';
  if (msgs.length > 0) {
    const recent = msgs.slice(-2);
    if (recent.length === 1) {
      const label = 'last_msg: ';
      activityLine = `${label}${compactClip(recent[0], remaining - label.length)}`;
    } else {
      const label = 'last_msgs: ';
      const innerBudget = remaining - label.length - 3; // " | "
      if (innerBudget >= 32) {
        const b1 = Math.max(16, Math.floor(innerBudget * 0.4));
        const b2 = Math.max(16, innerBudget - b1);
        activityLine = `${label}${compactClip(recent[0], b1)} | ${compactClip(recent[1], b2)}`;
      } else {
        activityLine = `last_msg: ${compactClip(recent[1], remaining - 10)}`;
      }
    }
  } else {
    const cleanStderr = String(stderr || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !CLI_ERR_NOISE_RE.test(l));
    const cleanStdout = Array.isArray(parsed?.nonJsonLines)
      ? parsed.nonJsonLines.filter((l) => l && !CLI_ERR_NOISE_RE.test(l))
      : [];
    const mergedTail = [];
    for (const line of [...cleanStderr, ...cleanStdout]) {
      if (primaryError && line === primaryError) continue;
      if (mergedTail[mergedTail.length - 1] !== line) mergedTail.push(line);
    }
    const tailText = mergedTail.slice(-3).join(' | ');
    if (tailText) {
      const label = 'tail: ';
      activityLine = `${label}${compactClip(tailText, remaining - label.length)}`;
    }
  }

  return activityLine ? `${metaLine}\n${activityLine}` : metaLine;
}

function buildSystemPromptPrefix(agentCfg) {
  const opts = agentCfg?.runtime_options || {};
  const parts = [];
  if (opts.system_prompt_file) {
    const p = expandPath(String(opts.system_prompt_file));
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8').trim();
      if (content) parts.push(content);
    }
  }
  if (opts.system_prompt_prefix) {
    const prefix = String(opts.system_prompt_prefix).trim();
    if (prefix) parts.push(prefix);
  }
  return parts.join('\n\n');
}

export function resolveResume(runtime, agentCfg, items, prevState, effective, key, resolveSandbox) {
  const opts = agentCfg.runtime_options || {};
  const mode = String(opts.session_mode || 'hybrid').trim();
  const sessionKey = key || latestThreadId(items) || MAIN_SESSION_KEY;
  const main = mode === 'single' || sessionKey === MAIN_SESSION_KEY;
  const defaults = { resumeSessionId: '', canContinue: false, paused: false, pauseReason: '', pauseHint: '', legacySessionId: '' };
  if (mode === 'none' || effective.ephemeral || opts.resume === false) return defaults;
  if (!main) {
    const entry = prevState.thread_sessions?.[sessionKey];
    if (entry?.trust_domain && entry.trust_domain !== agentCfg.trust_domain) return defaults;
    return { ...defaults, resumeSessionId: resumeThread(entry, effective, opts, runtime, resolveSandbox) };
  }
  const decision = resolveMainSessionDecision(prevState, {
    agentCfg: { ...agentCfg, runtime }, effective, opts, resolveSandbox, resumeThread,
  });
  if (decision.status === 'pause') {
    return { paused: true, pauseReason: decision.reason, pauseHint: decision.hint,
      legacySessionId: decision.legacySessionId, resumeSessionId: '', canContinue: false };
  }
  const resumeSessionId = decision.sessionId;
  const canContinue = opts.continue !== false && !prevState.main_session && !prevState.session_id && !opts.session_id &&
    !opts.conversation_id && !Object.keys(prevState.thread_sessions || {}).length &&
    canonicalPath(prevState.session_cwd || effective.baseCwd || process.cwd()) === canonicalPath(effective.cwd || process.cwd());
  return { ...defaults, resumeSessionId, canContinue };
}

function runtimeKey(item, ctx) {
  return ctx.agentCfg?.runtime_options?.session_mode === 'single' ? MAIN_SESSION_KEY : resolveSessionKey(item, ctx);
}

export function sessionLockKey(item, ctx = {}) {
  return 'session:' + runtimeKey(item, ctx);
}

export function threadLockKey(item, ctx) {
  if (ctx) return sessionLockKey(item, ctx);
  return typeof item?.thread_id === 'string' && item.thread_id.trim()
    ? `thread:${item.thread_id.trim()}`
    : `channel:${String(item?.channel || 'default').trim() || 'default'}`;
}

// A shared thread serializes turns, but each reply must have exactly one origin.
export function batchGroupKey(item, ctx) {
  const origin = item?.source_type === 'agent' ? item?.sender?.id : item?.channel;
  return `${threadLockKey(item, ctx)}\0${String(item?.source_type || 'unknown')}\0${String(origin || '')}`;
}

function concurrencyLimit(cfg) {
  return Math.max(1, Math.min(16, Math.floor(Number(cfg?.runtime_options?.max_concurrency || 1)))) || 1;
}

function workerPids(cur, add, remove) {
  const pids = new Set((cur.running_pids || [cur.running_pid]).filter(isPidAlive));
  if (add) pids.add(add);
  pids.delete(remove);
  const running_pids = [...pids];
  return { running_pids, running_pid: running_pids[0] || 0 };
}

function healthSummary(st) {
  if (!st || typeof st !== 'object') {
    return {
      runs_total: 0,
      consecutive_failures: 0,
    };
  }
  return {
    runs_total: Number(st.runs_total || 0),
    consecutive_failures: Number(st.consecutive_failures || 0),
    ...(st.last_run_at ? { last_run_at: st.last_run_at } : {}),
    ...(Number.isFinite(st.last_duration_ms) ? { last_duration_ms: st.last_duration_ms } : {}),
    ...(Number.isInteger(st.last_exit_code) ? { last_exit_code: st.last_exit_code } : {}),
    ...(st.last_error ? { last_error: st.last_error } : {}),
  };
}

/**
 * Base class for headless push RuntimeAdapters (`agy-cli`, `grok-cli`, `codex-queue`, `codex-exec`).
 * Enforces per-thread serial execution via a cross-process lockfile, merges rapid bursts,
 * cleans up temp prompt files, and records structured health telemetry in `listeners/<id>.json`.
 */
export class PushRuntimeAdapter extends RuntimeAdapter {
  constructor(name) {
    super(name, 'push');
    this._activeThreadsByAgent = new Map();
    this._activeWorkers = new Map();
    this._draining = false;
    this._debouncing = new Set();
    this._onReplyByAgent = new Map();
    this._onErrorByAgent = new Map();
    this._onRunStartByAgent = new Map();
    this._onRunFinishByAgent = new Map();
    this._onPendingSwitchByAgent = new Map();
    this._configByAgent = new Map();
    this._abortedContext = new Map();
  }

  _cacheRunCallbacks(agentId, { onRunStart, onRunFinish, onPendingCrossEngineSwitch, config }) {
    if (typeof onRunStart === 'function') this._onRunStartByAgent.set(agentId, onRunStart);
    if (typeof onRunFinish === 'function') this._onRunFinishByAgent.set(agentId, onRunFinish);
    if (typeof onPendingCrossEngineSwitch === 'function') {
      this._onPendingSwitchByAgent.set(agentId, onPendingCrossEngineSwitch);
    }
    if (config && typeof config === 'object') {
      this._configByAgent.set(agentId, config);
    }
  }

  pauseDispatch() { this._draining = true; }

  resumeDispatch() { this._draining = false; }

  activeWorkerCount() {
    let count = 0;
    for (const workers of this._activeWorkers.values()) count += workers.size;
    return count;
  }

  async waitIdle({ timeoutMs = 300_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (this.activeWorkerCount() && Date.now() < deadline) {
      const workers = Array.from(this._activeWorkers.values(), group => [...group]).flat();
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(workers),
          new Promise(resolve => {
            timer = setTimeout(resolve, Math.min(deadline - Date.now(), 2_147_483_647));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    const remaining = this.activeWorkerCount();
    return { idle: remaining === 0, remaining };
  }

  getStatus(agentId, _agentCfg, store) {
    const st = store.readListenerState(agentId);
    const health = healthSummary(st);
    if (st && Number.isInteger(st.running_pid) && st.running_pid > 1 && isPidAlive(st.running_pid)) {
      return {
        alive: true,
        mode: 'running',
        pid: st.running_pid,
        runtime_mode: 'push',
        ...health,
      };
    }
    return {
      alive: true,
      mode: health.consecutive_failures > 0 ? `degraded(${health.consecutive_failures})` : 'ready',
      runtime_mode: 'push',
      ...health,
    };
  }

  /**
   * Subclasses implement `buildCommand({ agentId, agentCfg, prompt, items, store })`
   * returning `{ bin, args, cwd, env?, stdinText?, cleanup? }`.
   */
  async buildCommand(_ctx) {
    throw new Error(`PushRuntimeAdapter(${this.name}).buildCommand() not implemented`);
  }

  async deliver(agentId, agentCfg, envelope, store, opts = {}) {
    this._cacheRunCallbacks(agentId, opts);
    await store.queueClone?.(envelope.thread_id, agentId);
    store.enqueue(agentId, envelope);
    if (this._draining) return { delivered: 'queued', status: this.getStatus(agentId, agentCfg, store) };
    if (typeof opts.onReply === 'function') {
      this._onReplyByAgent.set(agentId, opts.onReply);
    }
    if (typeof opts.onError === 'function') {
      this._onErrorByAgent.set(agentId, opts.onError);
    }
    const onReply = this._onReplyByAgent.get(agentId);
    const onError = this._onErrorByAgent.get(agentId);
    const key = sessionLockKey(envelope, { config: this._configByAgent.get(agentId), agentCfg });
    let delivered;
    if (opts.awaitCompletion) {
      while (store.peekCount(agentId) || this._activeThreadsByAgent.get(agentId)?.has(key)) {
        const worker = this._startBatch(agentId, agentCfg, store, onReply, onError, true);
        if (worker) {
          await worker;
        } else {
          const running = this._activeWorkers.get(agentId);
          if (!running?.size) break;
          await Promise.race(running);
        }
      }
      delivered = 'executed';
    } else {
      const started = this._scheduleWorkers(agentId, agentCfg, store, onReply, onError, key);
      delivered = started ? 'dispatched' : 'queued';
    }
    return { delivered, status: this.getStatus(agentId, agentCfg, store) };
  }

  triggerDrain(agentId, agentCfg, store, opts = {}) {
    this._cacheRunCallbacks(agentId, opts);
    const { onReply, onError } = opts;
    if (this._draining) return false;
    if (typeof onReply === 'function') this._onReplyByAgent.set(agentId, onReply);
    if (typeof onError === 'function') this._onErrorByAgent.set(agentId, onError);
    return this._scheduleWorkers(agentId, agentCfg, store,
      this._onReplyByAgent.get(agentId), this._onErrorByAgent.get(agentId));
  }

  _scheduleWorkers(agentId, agentCfg, store, onReply, onError, requestedKey = '', immediate = false) {
    if (this._draining) return false;
    const active = this._activeThreadsByAgent.get(agentId);
    if (this._debouncing.has(agentId) || !store.peekCount(agentId)) return false;
    const debounceMs = Number(agentCfg?.runtime_options?.debounce_ms ?? 250);
    if (!immediate && !active?.size && debounceMs > 0) {
      this._debouncing.add(agentId);
      setTimeout(() => {
        this._debouncing.delete(agentId);
        this._resumeQueue(agentId, agentCfg, store);
      }, debounceMs);
      return true;
    }
    const busy = active?.has(requestedKey);
    let started = false;
    while (this._startBatch(agentId, agentCfg, store, onReply, onError, false)) {
      started = true;
    }
    return started && !busy && (!requestedKey || this._activeThreadsByAgent.get(agentId)?.has(requestedKey));
  }

  _resumeQueue(agentId, agentCfg, store) {
    try {
      this._scheduleWorkers(agentId, agentCfg, store,
        this._onReplyByAgent.get(agentId), this._onErrorByAgent.get(agentId), '', true);
    } catch (err) {
      store.log(`PUSH_WORKER_ERR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
    }
  }

  _startBatch(agentId, agentCfg, store, onReply, onError, sync) {
    if (this._draining) return null;
    const active = this._activeThreadsByAgent.get(agentId) || new Set();
    const limit = concurrencyLimit(agentCfg);
    if (active.size >= limit || !store.peekCount(agentId)) return null;
    const ctx = { config: this._configByAgent.get(agentId), agentCfg };
    const { items, threadKey } = store.drainBatch(agentId, {
      busyKeys: active, getThreadKey: item => sessionLockKey(item, ctx), getBatchKey: item => batchGroupKey(item, ctx), preferHuman: true,
    });
    if (!items.length) return null;
    active.add(threadKey);
    this._activeThreadsByAgent.set(agentId, active);
    const workers = this._activeWorkers.get(agentId) || new Set();
    this._activeWorkers.set(agentId, workers);
    const lockScope = limit > 1 ? threadKey : '';
    const worker = this._runBatch(agentId, agentCfg, store, items, lockScope, sync, onReply, onError)
      .catch(err => {
        if (sync) throw err;
        store.log(`PUSH_WORKER_ERR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
      })
      .finally(() => {
        active.delete(threadKey);
        workers.delete(worker);
        if (!active.size) {
          this._activeThreadsByAgent.delete(agentId);
          this._activeWorkers.delete(agentId);
        }
        if (!sync && store.peekCount(agentId)) {
          setImmediate(() => this._resumeQueue(agentId, agentCfg, store));
        }
      });
    workers.add(worker);
    return worker;
  }

  async _acquireRunLock(agentId, store, { lockScope = '', timeoutMs = 120_000, staleMs = 360_000 } = {}) {
    store.ensureDirs();
    // Reuse listenerPath validation so unsafe agentId is rejected cleanly
    const stateFile = store.listenerPath(agentId);
    const suffix = lockScope ? '.t-' + crypto.createHash('sha1').update(lockScope).digest('hex').slice(0, 10) : '';
    const lockPath = `${path.dirname(stateFile)}/${path.basename(stateFile, '.json')}${suffix}.run.lock`;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        fs.closeSync(fd);
        fd = null;
        return () => {
          try { fs.unlinkSync(lockPath); } catch {}
        };
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
        if (!err || err.code !== 'EEXIST') throw err;

        let stale = false;
        try {
          const stat = fs.statSync(lockPath);
          const ownerPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
          if (ownerPid > 1 ? !isPidAlive(ownerPid) : Date.now() - stat.mtimeMs > staleMs) {
            stale = true;
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') continue;
        }
        if (stale) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for push run lock: ${lockPath}`);
        }
        await sleep(25);
      }
    }
  }

  async _runBatch(agentId, agentCfg, store, items, lockScope, throwOnError, onReply, onError) {
    let release;
    try {
      release = await this._acquireRunLock(agentId, store, { lockScope });
    } catch (err) {
      for (const item of items) store.enqueue(agentId, item);
      throw err;
    }
    try {
      let workerPid;
      const lastThreadId = latestThreadId(items);
      const lastItem = items.at(-1);
      const startedAt = Date.now();
      const clone = await store.transitionCloneStatus?.({ threadId: lastThreadId, runtimeAgent: agentId },
        () => ({ status: 'running', last_run_at: startedAt, last_error: '' }));
      const sessionKey = runtimeKey(lastItem, { config: this._configByAgent.get(agentId), agentCfg, clone });
      const handoffInjected = Boolean(clone?.pending_handoff && clone.handoff_path);
      const finishClone = async (ok, error, aborted = false) => {
        if (!clone) return;
        let pendingSwitch = null;
        const updatedClone = await store.transitionCloneStatus({ cloneId: clone.clone_id, runtimeAgent: agentId }, cur => {
          if (!ok) {
            if (cur.status === 'done') return null;
            const patch = { status: 'failed', last_error: error.slice(0, 200) };
            if (cur.pending_switch?.kind === 'same_engine') {
              Object.assign(patch, {
                model: cur.pending_switch.model ?? cur.model,
                reasoning_effort: cur.pending_switch.reasoning_effort ?? cur.reasoning_effort,
                orchestrator_planner: cur.pending_switch.orchestrator_planner ?? cur.orchestrator_planner,
                pending_switch: null,
              });
            }
            return patch;
          }
          const patch = { last_error: '' };
          if (cur.status === 'running' || cur.status === 'queued') patch.status = 'waiting';
          if (!aborted && handoffInjected && cur.handoff_path === clone.handoff_path) {
            patch.pending_handoff = false;
            if (cur.handoff_managed) {
              store.cleanupManagedHandoff?.(cur.handoff_path);
              patch.handoff_path = '';
              patch.handoff_managed = false;
            }
            if (cur.handoff_source_runtime) {
              store.pruneThreadSessions?.({ threadId: cur.thread_id, agentIds: [cur.handoff_source_runtime] });
              patch.handoff_source_runtime = '';
              patch.handoff_source_model = '';
              patch.handoff_source_effort = '';
              patch.handoff_source_orchestrator_planner = '';
            }
          }
          if (cur.pending_switch?.kind === 'same_engine') {
            patch.model = cur.pending_switch.model ?? cur.model;
            patch.reasoning_effort = cur.pending_switch.reasoning_effort ?? cur.reasoning_effort;
            patch.orchestrator_planner = cur.pending_switch.orchestrator_planner ?? cur.orchestrator_planner;
            patch.pending_switch = null;
          } else if (!aborted && cur.pending_switch?.kind === 'cross_engine') {
            pendingSwitch = cur.pending_switch;
          }
          return patch;
        });
        if (ok && !aborted && pendingSwitch?.kind === 'cross_engine' && updatedClone) {
          const onPendingSwitch = this._onPendingSwitchByAgent.get(agentId);
          if (typeof onPendingSwitch === 'function') {
            try {
              await onPendingSwitch({ clone: updatedClone, pendingSwitch, store });
            } catch (swErr) {
              store.log(`PENDING_SWITCH_ERR clone=${clone.clone_id} ${swErr?.message || swErr}`);
            }
          }
        }
      };
      const effectiveOnError = typeof onError === 'function' ? onError : this._onErrorByAgent.get(agentId);
      const { run, previousText } = createDiscordRun(agentId, items, lastThreadId, this._abortedContext);
      const onRunStart = this._onRunStartByAgent.get(agentId);
      const onRunFinish = this._onRunFinishByAgent.get(agentId);
      let spec = null;
      let recordedResult = false;

      try {
        const inboundHop = items.reduce((max, it) => Number.isFinite(it.hop) ? Math.max(max, it.hop) : max, 0);
        const inboundMaxHops = items.findLast(it => it.max_hops)?.max_hops || 3;
        let header = clone ? `[CLONE_CTX] self=${clone.clone_id} owner=${clone.owner || '-'} hop=${inboundHop}/${inboundMaxHops}\n` : '';
        if (handoffInjected) {
          const agentConfig = this._configByAgent.get(agentId) || {};
          if (clone.handoff_managed) {
            const hRes = readValidatedManagedHandoff(store, clone, agentConfig);
            if (!hRes.ok) throw new Error(`managed handoff rejected (${hRes.reason})`);
            header += `[HANDOFF_CTX]\n${hRes.text}\n[/HANDOFF_CTX]\n`;
          } else {
            const hRes = readValidatedManagedHandoff(store, clone, agentConfig);
            header += hRes.ok
              ? `[HANDOFF_CTX path=${clone.handoff_path}]\n${hRes.text}\n[/HANDOFF_CTX]\n`
              : `[HANDOFF_CTX] Read ${clone.handoff_path} first to resume handoff context.\n`;
          }
        }
        if (previousText) {
          header += `[上一条被用户中途叫停的原始需求（如你的会话记忆里已包含则直接以新更正为准）]：\n${previousText}\n\n[用户现在的更正/补充]：\n`;
        }
        const batchText = header + formatInboundBatch(items);
        const sysPrefix = buildSystemPromptPrefix(agentCfg);
        const autoReplyPrefix = agentCfg?.runtime_options?.auto_reply === true ? AUTO_REPLY_DIRECTIVE : '';
        const prompt = [sysPrefix, autoReplyPrefix, batchText].filter(Boolean).join('\n\n');
        const prev = store.readListenerState(agentId) || {};
        const clonePrefs = {};
        if (clone?.model) clonePrefs.model = clone.model;
        if (clone?.reasoning_effort) clonePrefs.reasoning_effort = clone.reasoning_effort;
        if (clone?.orchestrator_planner) clonePrefs.orchestrator_planner = clone.orchestrator_planner;
        let buildItems = items;
        if (Object.keys(clonePrefs).length > 0 && items.length > 0) {
          let ovIdx = items.findLastIndex((it) => it?.thread_id?.trim() === lastThreadId && it?.meta?.runtime_overrides && typeof it.meta.runtime_overrides === 'object' && !Array.isArray(it.meta.runtime_overrides));
          if (ovIdx < 0) ovIdx = items.findLastIndex(it => it.thread_id?.trim() === lastThreadId);
          buildItems = items.map((it, idx) => idx !== ovIdx ? it : {
            ...it,
            meta: {
              ...it?.meta,
              runtime_overrides: { ...clonePrefs, ...(it?.meta?.runtime_overrides || {}) },
            },
          });
        }
        spec = await this.buildCommand({ sessionKey, agentId, agentCfg, prompt, items: buildItems, store, prevState: prev, memoryOnly: Boolean(previousText) });
        if (spec?.paused === true) {
          const reason = spec.pauseReason || 'paused';
          store.updateListenerState(agentId, cur => ({ ...cur, last_error: reason, updated_at: Date.now() }));
          store.log(`PUSH_PAUSED agent=${agentId} reason=${reason} legacy_session=${spec.legacySessionId || ''}`);
          const effectiveOnReply = typeof onReply === 'function' ? onReply : this._onReplyByAgent.get(agentId);
          const context = { agentId, agentCfg, items, store };
          try {
            if (lastItem?.source_type === 'human' && effectiveOnReply) {
              await effectiveOnReply({ ...context, replyText: spec.pauseHint });
            } else {
              await effectiveOnError?.({ ...context, error: spec.pauseHint });
            }
          } catch (err) {
            store.log(`PUSH_PAUSE_NOTICE_ERR agent=${agentId} ${err.message}`);
          }
          return;
        }
        const managedDaemonPid = store?.getDaemonStatus?.().pid;
        spec.env = {
          ...spec.env,
          ...(managedDaemonPid === process.pid ? { AGENT_RELAY_DAEMON_PID: String(process.pid), AGENT_RELAY_TURN_AGENT: agentId } : {}),
          AGENT_RELAY_INBOUND_HOP: String(inboundHop),
          AGENT_RELAY_INBOUND_THREAD: lastThreadId,
          AGENT_RELAY_ACTOR: clone?.clone_id || agentId,
          AGENT_RELAY_OWNER: clone?.owner || '',
          AGENT_RELAY_INBOUND_SENDER: lastItem.meta?.from_actor || lastItem.sender?.id || '',
          AGENT_RELAY_INBOUND_SOURCE: String(lastItem.source_type || ''),
          AGENT_RELAY_AUTO_REPLY: autoReplyPrefix ? '1' : '0',
        };
        const timeoutMs = Number(spec.timeoutMs ?? agentCfg?.runtime_options?.timeout_ms ?? 300_000);
        if (run) {
          try { Promise.resolve(onRunStart?.(run)).catch(() => {}); } catch {}
        }
        const res = await this._execCommand(spec, {
          run,
          timeoutMs,
          onSpawn: (pid) => {
            workerPid = pid;
            store.updateListenerState(agentId, cur => ({
              ...cur,
              mode: 'push',
              runtime: this.name,
              ...workerPids(cur, pid),
              started_at: startedAt,
              updated_at: Date.now(),
            }));
          },
        });

        const finishedAt = Date.now();
        const durationMs = finishedAt - startedAt;
        if (run) run.finished = true;
        if (res.aborted) {
          recordedResult = true;
          store.updateListenerState(agentId, cur => ({
            ...cur, ...workerPids(cur, null, workerPid), last_error: '', updated_at: finishedAt,
          }));
          await finishClone(true, '', true);
          store.log(`PUSH_ABORTED agent=${agentId} runtime=${this.name} dur=${durationMs}ms`);
          return;
        }
        const outputFormat = spec.outputFormat || agentCfg?.runtime_options?.output_format;
        const parsed = extractPushResult(res.stdout, outputFormat, spec.outputFile);
        const ok = res.code === 0 && !res.timedOut && !parsed.error;
        const errMsg = ok
          ? ''
          : res.timedOut
            ? `timeout(${timeoutMs}ms)`
            : parsed.error
              ? parsed.error.slice(0, 200)
              : summarizeProcessError(res.stderr, res.stdout, res.code);
        const isEphemeral = spec.ephemeral === true;
        const next = store.updateListenerState(agentId, cur => {
          const state = {
            ...cur,
            mode: 'push',
            runtime: this.name,
            ...workerPids(cur, null, workerPid),
            last_run_at: finishedAt,
            last_duration_ms: durationMs,
            last_exit_code: Number.isInteger(res.code) ? res.code : 1,
            runs_total: Number(cur.runs_total || 0) + 1,
            consecutive_failures: ok ? 0 : Number(cur.consecutive_failures || 0) + 1,
            last_error: errMsg,
            updated_at: finishedAt,
          };
          if (!ok || isEphemeral) return state;
          const trust_domain = String(agentCfg.trust_domain || '');
          const entry = { session_id: parsed.sessionId || '', ...spec.sessionMeta, trust_domain, updated_at: finishedAt };
          if (sessionKey === MAIN_SESSION_KEY) {
            entry.session_id ||= state.main_session?.session_id || '';
            state.main_session = entry;
            state.session_id = entry.session_id;
            state.session_cwd = entry.cwd;
            state.session_trust_domain = trust_domain;
          } else if (parsed.sessionId) {
            const sessions = { ...cur.thread_sessions, [sessionKey]: entry };
            state.thread_sessions = Object.fromEntries(Object.entries(sessions)
              .sort((a, b) => (a[1]?.updated_at || 0) - (b[1]?.updated_at || 0)).slice(-200));
          }
          return state;
        });
        recordedResult = true;
        await finishClone(ok, errMsg);

        if (ok) {
          store.recordMetric?.('push_ok', 1, { agent: agentId });
          store.log(`PUSH_OK agent=${agentId} runtime=${this.name} items=${items.length} dur=${durationMs}ms`);
          const effectiveOnReply = typeof onReply === 'function' ? onReply : this._onReplyByAgent.get(agentId);
          if (
            agentCfg?.runtime_options?.auto_reply === true &&
            parsed.replyText &&
            parsed.replyText !== 'NO_REPLY' &&
            typeof effectiveOnReply === 'function'
          ) {
            try {
              await effectiveOnReply({
                agentId,
                agentCfg,
                items,
                replyText: parsed.replyText,
                sessionId: parsed.sessionId || (sessionKey !== MAIN_SESSION_KEY
                  ? next.thread_sessions?.[sessionKey]?.session_id
                  : next.session_id) || '',
                store,
              });
            } catch (replyErr) {
              store.log(`PUSH_AUTOREPLY_ERR agent=${agentId} ${replyErr?.message || replyErr}`);
            }
          }
        } else {
          store.recordMetric?.('push_err', 1, { agent: agentId });
          if (res.timedOut) store.recordMetric?.('push_timeout', 1, { agent: agentId });
          const diagnostics = await buildPushDiagnostics({
            durationMs,
            timedOut: Boolean(res.timedOut),
            code: Number.isInteger(res.code) ? res.code : 1,
            parsed,
            stderr: res.stderr,
            cwd: spec.cwd || agentCfg?.runtime_options?.cwd || '',
            primaryError: errMsg,
          });
          store.log(
            `PUSH_ERROR agent=${agentId} runtime=${this.name} code=${res.code} dur=${durationMs}ms err=${errMsg}${
              diagnostics ? ` diag=${diagnostics.replace(/\s+/g, ' ').slice(0, 240)}` : ''
            }`
          );
          if (agentCfg?.runtime_options?.auto_reply === true && typeof effectiveOnError === 'function') {
            try {
              await effectiveOnError({
                agentId,
                agentCfg,
                items,
                error: errMsg,
                diagnostics,
                durationMs,
                sessionId: parsed.sessionId || '',
                code: Number.isInteger(res.code) ? res.code : 1,
                timedOut: Boolean(res.timedOut),
                store,
              });
            } catch (errCbErr) {
              store.log(`PUSH_AUTOERROR_ERR agent=${agentId} ${errCbErr?.message || errCbErr}`);
            }
          }
          if (throwOnError) {
            throw new Error(`${this.name} failed (${errMsg})${diagnostics ? `\n${diagnostics}` : ''}`);
          }
        }
      } catch (err) {
        if (run) run.finished = true;
        if (!recordedResult) {
          const finishedAt = Date.now();
          const durationMs = finishedAt - startedAt;
          const errMsg = String(err?.message || err).slice(0, 200);
          await finishClone(false, errMsg);
          store.updateListenerState(agentId, cur => ({
            ...cur,
            mode: 'push',
            runtime: this.name,
            ...workerPids(cur, null, workerPid),
            last_run_at: finishedAt,
            last_duration_ms: durationMs,
            last_exit_code: 1,
            runs_total: Number(cur.runs_total || 0) + 1,
            consecutive_failures: Number(cur.consecutive_failures || 0) + 1,
            last_error: errMsg,
            updated_at: finishedAt,
          }));
          store.recordMetric?.('push_err', 1, { agent: agentId });
          store.log(`PUSH_ERROR agent=${agentId} runtime=${this.name} ${err?.message || err}`);
          if (agentCfg?.runtime_options?.auto_reply === true && typeof effectiveOnError === 'function') {
            try {
              await effectiveOnError({
                agentId,
                agentCfg,
                items,
                error: errMsg,
                diagnostics: `elapsed=${Math.max(0, durationMs)}ms`,
                durationMs,
                sessionId: '',
                code: 1,
                timedOut: false,
                store,
              });
            } catch (errCbErr) {
              store.log(`PUSH_AUTOERROR_ERR agent=${agentId} ${errCbErr?.message || errCbErr}`);
            }
          }
        }
        if (throwOnError) throw err;
      } finally {
        if (run) {
          try { await onRunFinish?.(run, { aborted: Boolean(run.aborted) }); } catch {}
        }
        if (spec && typeof spec.cleanup === 'function') {
          try { spec.cleanup(); } catch {}
        }
      }
    } finally {
      release();
    }
  }

  _execCommand(spec, { timeoutMs = 300_000, onSpawn, run } = {}) {
    return new Promise((resolve, reject) => {
      const abortedResult = { code: 143, stdout: '', stderr: '', timedOut: false, aborted: true };
      if (run?.aborted) return resolve(abortedResult);
      const child = spawn(spec.bin, spec.args, {
        cwd: spec.cwd || process.cwd(),
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        detached: Boolean(run) && process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (run) {
        run.child = child;
        if (run.aborted) signalWorker(child, 'SIGKILL');
      }
      if (child.pid && typeof onSpawn === 'function') {
        try { onSpawn(child.pid); } catch {}
      }

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let killTimer = null;
      const timer = setTimeout(() => {
        if (run?.aborted) return;
        timedOut = true;
        signalWorker(child, 'SIGTERM', Boolean(run));
        killTimer = setTimeout(() => {
          signalWorker(child, 'SIGKILL', Boolean(run));
        }, 2000);
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk, 65536); });
      child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk, 8192); });

      const cleanup = () => {
        if (run) {
          run.finished = true;
          clearTimeout(run.killTimer);
          run.killTimer = null;
        }
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
      };
      child.on('error', (err) => {
        cleanup();
        if (run?.aborted) return resolve(abortedResult);
        reject(err);
      });

      child.on('close', (code) => {
        cleanup();
        resolve({ code: code ?? 1, stdout, stderr, timedOut, aborted: Boolean(run?.aborted) });
      });

      child.stdin?.on('error', () => {});
      try {
        if (spec.stdinText !== undefined) {
          child.stdin?.end(String(spec.stdinText));
        } else {
          child.stdin?.end();
        }
      } catch {}
    });
  }
}
