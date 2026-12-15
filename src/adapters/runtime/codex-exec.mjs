import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandPath } from '../../core/config.mjs';
import { PushRuntimeAdapter } from './push-runner.mjs';

const VALID_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
const SANDBOX_RANK = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
};
const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const VALID_SERVICE_TIERS = new Set(['default', 'fast', 'ultrafast', 'flex']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.heif']);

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
 * Resolve effective per-request options for `codex-exec`, enforcing strict non-privilege-escalation
 * invariants (`sandbox` downgrade-only, `cwd` constrained by `allowed_cwds`, `timeout_ms` capped).
 */
export function resolveCodexExecOverrides(agentCfg, items = []) {
  const opts = agentCfg?.runtime_options || {};
  const baseSandbox = opts.sandbox ? String(opts.sandbox).trim() : 'read-only';
  if (!VALID_SANDBOXES.includes(baseSandbox)) {
    throw new Error(`codex-exec config error: invalid sandbox "${baseSandbox}"`);
  }

  const baseCwdRaw = opts.cwd || opts.cd ? String(opts.cwd || opts.cd).trim() : '';
  const baseCwd = baseCwdRaw ? expandPath(baseCwdRaw) : '';
  const baseTimeoutMs = Number(opts.timeout_ms ?? 300_000);
  const maxTimeoutMs = Number(opts.max_timeout_ms ?? Math.max(baseTimeoutMs, 1_800_000));

  let baseEffort = opts.reasoning_effort ? String(opts.reasoning_effort).trim() : '';
  if (baseEffort && !VALID_REASONING_EFFORTS.has(baseEffort)) {
    throw new Error(`codex-exec config error: invalid reasoning_effort "${baseEffort}"`);
  }

  let baseTier = opts.service_tier ? String(opts.service_tier).trim() : '';
  if (baseTier && !VALID_SERVICE_TIERS.has(baseTier)) {
    throw new Error(`codex-exec config error: invalid service_tier "${baseTier}"`);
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
    if (!VALID_SANDBOXES.includes(reqSandbox)) {
      throw new Error(`codex-exec override rejected: invalid sandbox "${reqSandbox}"`);
    }
    if (SANDBOX_RANK[reqSandbox] > SANDBOX_RANK[baseSandbox]) {
      throw new Error(
        `codex-exec override rejected: sandbox escalation "${reqSandbox}" exceeds configured limit "${baseSandbox}"`
      );
    }
    sandbox = reqSandbox;
  }

  let cwd = baseCwd;
  if (overrides.cwd !== undefined) {
    const reqCwdRaw = String(overrides.cwd).trim();
    if (!reqCwdRaw) {
      throw new Error('codex-exec override rejected: empty cwd');
    }
    const reqCwdCanon = canonicalPath(reqCwdRaw);
    const allowedRoots = [...asList(opts.allowed_cwds), ...(baseCwd ? [baseCwd] : [])].map(canonicalPath);
    if (allowedRoots.length === 0 || !allowedRoots.some((root) => isPathWithinRoot(reqCwdCanon, root))) {
      throw new Error(`codex-exec override rejected: cwd "${reqCwdRaw}" is not permitted by allowed_cwds`);
    }
    cwd = reqCwdCanon;
  }

  let model = opts.model ? String(opts.model).trim() : '';
  if (overrides.model !== undefined) {
    const reqModel = typeof overrides.model === 'string' ? overrides.model.trim() : '';
    if (!reqModel) {
      throw new Error('codex-exec override rejected: model must be a non-empty string');
    }
    model = reqModel;
  }

  let reasoningEffort = baseEffort;
  if (overrides.reasoning_effort !== undefined) {
    const reqEffort = String(overrides.reasoning_effort).trim();
    if (!VALID_REASONING_EFFORTS.has(reqEffort)) {
      throw new Error(`codex-exec override rejected: invalid reasoning_effort "${reqEffort}"`);
    }
    reasoningEffort = reqEffort;
  }

  let serviceTier = baseTier;
  if (overrides.service_tier !== undefined) {
    const reqTier = String(overrides.service_tier).trim();
    if (!VALID_SERVICE_TIERS.has(reqTier)) {
      throw new Error(`codex-exec override rejected: invalid service_tier "${reqTier}"`);
    }
    serviceTier = reqTier;
  }

  let worktree = Boolean(opts.worktree);
  if (overrides.worktree !== undefined) {
    if (typeof overrides.worktree !== 'boolean') {
      throw new Error('codex-exec override rejected: worktree must be a boolean');
    }
    worktree = overrides.worktree;
  }

  let ephemeral = Boolean(opts.ephemeral);
  if (overrides.ephemeral !== undefined) {
    if (typeof overrides.ephemeral !== 'boolean') {
      throw new Error('codex-exec override rejected: ephemeral must be a boolean');
    }
    ephemeral = overrides.ephemeral;
  }

  let timeoutMs = baseTimeoutMs;
  if (overrides.timeout_ms !== undefined) {
    const rawTimeout = Number(overrides.timeout_ms);
    if (!Number.isFinite(rawTimeout) || rawTimeout < 1000) {
      throw new Error('codex-exec override rejected: timeout_ms must be >= 1000');
    }
    timeoutMs = Math.min(Math.floor(rawTimeout), maxTimeoutMs);
  }

  return {
    baseSandbox,
    baseCwd,
    overrides,
    sandbox,
    cwd,
    model,
    reasoning_effort: reasoningEffort,
    service_tier: serviceTier,
    worktree,
    ephemeral,
    timeout_ms: timeoutMs,
  };
}

/**
 * Push RuntimeAdapter for non-interactive OpenAI Codex CLI (`codex exec` / `codex exec resume`).
 */
export class CodexExecRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('codex-exec');
  }

  async buildCommand({ agentCfg, prompt, items = [], prevState = {} }) {
    const opts = agentCfg?.runtime_options || {};
    const effective = resolveCodexExecOverrides(agentCfg, items);
    const bin = opts.command ? expandPath(String(opts.command)) : 'codex';

    const sessionMode = String(opts.session_mode || 'thread').trim();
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

    const outputFile = path.join(
      os.tmpdir(),
      `agent-relay-codex-out-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`
    );

    const imageAttachments = [];
    const seenImages = new Set();
    for (const item of items || []) {
      for (const att of Array.isArray(item?.attachments) ? item.attachments : []) {
        const resolvedAtt = expandPath(String(att));
        if (!seenImages.has(resolvedAtt) && IMAGE_EXTENSIONS.has(path.extname(resolvedAtt).toLowerCase())) {
          try {
            if (fs.existsSync(resolvedAtt) && fs.statSync(resolvedAtt).isFile()) {
              seenImages.add(resolvedAtt);
              imageAttachments.push(resolvedAtt);
            }
          } catch {}
        }
      }
    }

    const disableFeatures = new Set(asList(opts.disable_features));
    const enableFeatures = new Set(asList(opts.enable_features));
    if (effective.service_tier === 'fast' && !disableFeatures.has('fast_mode')) {
      enableFeatures.add('fast_mode');
    } else if (effective.service_tier === 'ultrafast' && !disableFeatures.has('ultrafast_mode')) {
      enableFeatures.add('ultrafast_mode');
    }

    const args = resumeSessionId ? ['exec', 'resume'] : ['exec', '-s', effective.sandbox];
    if (!resumeSessionId) {
      if (effective.cwd) {
        args.push('-C', effective.cwd);
      }
      for (const dir of asList(opts.add_dirs)) {
        args.push('--add-dir', expandPath(dir));
      }
      if (opts.profile) {
        args.push('-p', String(opts.profile));
      }
    }

    if (effective.model) {
      args.push('-m', effective.model);
    }
    if (effective.reasoning_effort) {
      args.push('-c', `model_reasoning_effort=${effective.reasoning_effort}`);
    }
    if (effective.service_tier && effective.service_tier !== 'default') {
      args.push('-c', `service_tier="${effective.service_tier}"`);
    }
    for (const feat of enableFeatures) {
      args.push('--enable', feat);
    }
    for (const feat of disableFeatures) {
      args.push('--disable', feat);
    }
    if (effective.worktree) {
      args.push('--worktree');
    }
    if (opts.skip_git_repo_check !== false) {
      args.push('--skip-git-repo-check');
    }
    if (effective.ephemeral) {
      args.push('--ephemeral');
    }
    if (opts.output_schema) {
      args.push('--output-schema', expandPath(String(opts.output_schema)));
    }
    if (opts.remote) {
      args.push('--remote', String(opts.remote));
    }
    if (opts.remote_auth_token_env) {
      args.push('--remote-auth-token-env', String(opts.remote_auth_token_env));
    }
    for (const img of imageAttachments) {
      args.push('-i', img);
    }
    if (opts.json !== false) {
      args.push('--json');
    }
    args.push('-o', outputFile);
    if (Array.isArray(opts.extra_args)) {
      for (const a of opts.extra_args) {
        if (a !== undefined && a !== null) args.push(String(a));
      }
    }

    if (resumeSessionId) {
      args.push(resumeSessionId, '-');
    } else {
      args.push('-');
    }

    return {
      bin,
      args,
      cwd: effective.cwd || process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
      stdinText: prompt,
      outputFile,
      timeoutMs: effective.timeout_ms,
      ephemeral: effective.ephemeral,
      sessionMeta: {
        cwd: canonicalPath(effective.cwd || process.cwd()),
        sandbox: effective.sandbox,
      },
      cleanup: () => {
        try { fs.unlinkSync(outputFile); } catch {}
      },
    };
  }
}
