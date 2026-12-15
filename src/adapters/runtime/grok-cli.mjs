import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandPath } from '../../core/config.mjs';
import { PushRuntimeAdapter } from './push-runner.mjs';

const REASONING_EFFORT_RE = /^[a-zA-Z0-9_-]+$/;

function asList(val) {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return [];
}

function canonicalPath(raw) {
  const resolved = path.resolve(expandPath(String(raw)));
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(resolved));
      } catch {}
    }
    return resolved;
  }
}

function isPathWithinRoot(targetCanon, rootCanon) {
  if (targetCanon === rootCanon) return true;
  const prefix = rootCanon === path.sep ? rootCanon : `${rootCanon}${path.sep}`;
  return targetCanon.startsWith(prefix);
}

/**
 * Resolve effective per-request options for `grok-cli`, enforcing strict non-privilege-escalation
 * invariants (`sandbox` cannot escalate above configured ceiling, `cwd` constrained by `allowed_cwds`,
 * `timeout_ms` capped, `ephemeral` forces stateless `--no-memory`).
 */
export function resolveGrokCliOverrides(agentCfg, items = []) {
  const opts = agentCfg?.runtime_options || {};
  const baseSandbox = opts.sandbox ? String(opts.sandbox).trim() : 'enabled';
  if (!baseSandbox) {
    throw new Error('grok-cli config error: empty sandbox');
  }

  const baseCwdRaw = opts.cwd || opts.cd ? String(opts.cwd || opts.cd).trim() : '';
  const baseCwd = baseCwdRaw ? expandPath(baseCwdRaw) : '';
  const baseTimeoutMs = Number(opts.timeout_ms ?? 300_000);
  const maxTimeoutMs = Number(opts.max_timeout_ms ?? Math.max(baseTimeoutMs, 1_800_000));

  let baseEffort = opts.reasoning_effort ? String(opts.reasoning_effort).trim() : '';
  if (baseEffort && !REASONING_EFFORT_RE.test(baseEffort)) {
    throw new Error(`grok-cli config error: invalid reasoning_effort "${baseEffort}"`);
  }

  const overrideItem = [...(items || [])]
    .reverse()
    .find(
      (it) =>
        it &&
        typeof it === 'object' &&
        it.meta &&
        typeof it.meta.runtime_overrides === 'object' &&
        !Array.isArray(it.meta.runtime_overrides)
    );
  const overrides = overrideItem ? overrideItem.meta.runtime_overrides : {};

  let sandbox = baseSandbox;
  if (overrides.sandbox !== undefined) {
    const reqSandbox = String(overrides.sandbox).trim();
    if (!reqSandbox) {
      throw new Error('grok-cli override rejected: empty sandbox');
    }
    if (reqSandbox === 'disabled' && baseSandbox !== 'disabled') {
      throw new Error(
        `grok-cli override rejected: sandbox escalation "disabled" exceeds configured limit "${baseSandbox}"`
      );
    }
    if (reqSandbox !== baseSandbox && !(baseSandbox === 'disabled' && reqSandbox === 'enabled')) {
      throw new Error(
        `grok-cli override rejected: sandbox "${reqSandbox}" is not permitted under configured limit "${baseSandbox}"`
      );
    }
    sandbox = reqSandbox;
  }

  let cwd = baseCwd;
  if (overrides.cwd !== undefined) {
    const reqCwdRaw = String(overrides.cwd).trim();
    if (!reqCwdRaw) {
      throw new Error('grok-cli override rejected: empty cwd');
    }
    const reqCwdCanon = canonicalPath(reqCwdRaw);
    const allowedRoots = [...asList(opts.allowed_cwds), ...(baseCwd ? [baseCwd] : [])].map(canonicalPath);
    if (allowedRoots.length === 0 || !allowedRoots.some((root) => isPathWithinRoot(reqCwdCanon, root))) {
      throw new Error(`grok-cli override rejected: cwd "${reqCwdRaw}" is not permitted by allowed_cwds`);
    }
    cwd = reqCwdCanon;
  }

  let model = opts.model ? String(opts.model).trim() : '';
  if (overrides.model !== undefined) {
    const reqModel = typeof overrides.model === 'string' ? overrides.model.trim() : '';
    if (!reqModel) {
      throw new Error('grok-cli override rejected: model must be a non-empty string');
    }
    model = reqModel;
  }

  let reasoningEffort = baseEffort;
  if (overrides.reasoning_effort !== undefined) {
    const reqEffort = String(overrides.reasoning_effort).trim();
    if (!reqEffort || !REASONING_EFFORT_RE.test(reqEffort)) {
      throw new Error(`grok-cli override rejected: invalid reasoning_effort "${reqEffort}"`);
    }
    reasoningEffort = reqEffort;
  }

  let worktree = Boolean(opts.worktree);
  if (overrides.worktree !== undefined) {
    if (typeof overrides.worktree !== 'boolean') {
      throw new Error('grok-cli override rejected: worktree must be a boolean');
    }
    worktree = overrides.worktree;
  }

  let ephemeral = Boolean(opts.ephemeral);
  if (overrides.ephemeral !== undefined) {
    if (typeof overrides.ephemeral !== 'boolean') {
      throw new Error('grok-cli override rejected: ephemeral must be a boolean');
    }
    ephemeral = overrides.ephemeral;
  }

  let timeoutMs = baseTimeoutMs;
  if (overrides.timeout_ms !== undefined) {
    const rawTimeout = Number(overrides.timeout_ms);
    if (!Number.isFinite(rawTimeout) || rawTimeout < 1000) {
      throw new Error('grok-cli override rejected: timeout_ms must be >= 1000');
    }
    timeoutMs = Math.min(Math.floor(rawTimeout), maxTimeoutMs);
  }

  const noMemory = ephemeral ? true : opts.no_memory !== false;

  return {
    baseSandbox,
    baseCwd,
    overrides,
    sandbox,
    cwd,
    model,
    reasoning_effort: reasoningEffort,
    worktree,
    ephemeral,
    no_memory: noMemory,
    timeout_ms: timeoutMs,
  };
}

/**
 * Push RuntimeAdapter for headless Grok Build CLI (`grok -p --prompt-file ... --output-format json`).
 */
export class GrokCliRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('grok-cli');
  }

  async buildCommand({ agentCfg, prompt, items = [], prevState = {} }) {
    const opts = agentCfg?.runtime_options || {};
    const effective = resolveGrokCliOverrides(agentCfg, items);
    const bin = opts.command ? expandPath(String(opts.command)) : 'grok';

    const sessionMode = String(opts.session_mode || (opts.session_id ? 'single' : 'thread')).trim();
    const lastThreadId =
      [...(items || [])]
        .reverse()
        .find((it) => it && typeof it.thread_id === 'string' && it.thread_id.trim())
        ?.thread_id.trim() || '';

    let resumeSessionId = '';
    if (!effective.ephemeral && opts.resume !== false) {
      if (sessionMode === 'thread') {
        const entry = lastThreadId ? prevState?.thread_sessions?.[lastThreadId] : null;
        if (entry && typeof entry.session_id === 'string' && entry.session_id.trim()) {
          const prevCwdCanon = canonicalPath(entry.cwd || effective.baseCwd || process.cwd());
          const nextCwdCanon = canonicalPath(effective.cwd || process.cwd());
          const prevSandbox = entry.sandbox || effective.baseSandbox;
          const cwdChanged = effective.overrides.cwd !== undefined && prevCwdCanon !== nextCwdCanon;
          const sandboxChanged = effective.overrides.sandbox !== undefined && prevSandbox !== effective.sandbox;
          if (!cwdChanged && !sandboxChanged) {
            resumeSessionId = entry.session_id.trim();
          }
        }
      } else if (sessionMode === 'single') {
        const candidate = opts.session_id
          ? String(opts.session_id).trim()
          : prevState?.session_id
            ? String(prevState.session_id).trim()
            : '';
        if (candidate) {
          const baseCwdCanon = canonicalPath(effective.baseCwd || process.cwd());
          const nextCwdCanon = canonicalPath(effective.cwd || process.cwd());
          const cwdChanged = effective.overrides.cwd !== undefined && baseCwdCanon !== nextCwdCanon;
          const sandboxChanged = effective.overrides.sandbox !== undefined && effective.baseSandbox !== effective.sandbox;
          if (!cwdChanged && !sandboxChanged) {
            resumeSessionId = candidate;
          }
        }
      }
    }

    const promptFile = path.join(
      os.tmpdir(),
      `agent-relay-grok-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`
    );
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });

    const outputFormat = String(opts.output_format || 'json');
    const args = ['-p', '--prompt-file', promptFile];

    if (resumeSessionId) {
      args.push('-r', resumeSessionId);
    } else if (opts.continue === true && !effective.ephemeral) {
      args.push('-c');
    }

    if (effective.no_memory) {
      args.push('--no-memory');
    }
    if (effective.cwd) {
      args.push('--cwd', effective.cwd);
    }
    for (const dir of asList(opts.add_dirs)) {
      args.push('--add-dir', expandPath(dir));
    }
    args.push('--output-format', outputFormat);
    args.push('--sandbox', effective.sandbox);

    if (opts.permission_mode) {
      args.push('--permission-mode', String(opts.permission_mode));
    }
    if (effective.model) {
      args.push('-m', effective.model);
    }
    if (effective.reasoning_effort) {
      args.push('--reasoning-effort', effective.reasoning_effort);
    }
    if (effective.worktree) {
      args.push('--worktree');
    }
    if (opts.max_turns) {
      args.push('--max-turns', String(opts.max_turns));
    }
    if (opts.system_prompt_file) {
      args.push('--system-prompt-file', expandPath(String(opts.system_prompt_file)));
    }
    if (opts.json_schema) {
      const schemaVal =
        typeof opts.json_schema === 'string' ? opts.json_schema : JSON.stringify(opts.json_schema);
      args.push('--json-schema', schemaVal);
    }
    if (opts.disable_web_search) {
      args.push('--disable-web-search');
    }
    if (opts.no_subagents) {
      args.push('--no-subagents');
    }
    if (opts.rules) {
      args.push('--rules', String(opts.rules));
    }
    for (const tool of asList(opts.tools)) {
      args.push('--tools', tool);
    }
    for (const tool of asList(opts.disallowed_tools)) {
      args.push('--disallowed-tools', tool);
    }
    if (Array.isArray(opts.extra_args)) {
      for (const a of opts.extra_args) {
        if (a !== undefined && a !== null) args.push(String(a));
      }
    }

    return {
      bin,
      args,
      cwd: effective.cwd || process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
      outputFormat,
      timeoutMs: effective.timeout_ms,
      ephemeral: effective.ephemeral,
      sessionMeta: {
        cwd: canonicalPath(effective.cwd || process.cwd()),
        sandbox: effective.sandbox,
      },
      cleanup: () => {
        try { fs.unlinkSync(promptFile); } catch {}
      },
    };
  }
}
