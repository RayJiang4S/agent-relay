import { readFile } from 'node:fs/promises';
import { expandPath } from '../../core/config.mjs';
import {
  canonicalPath,
  detectEmbeddedEffort,
  isAgyOrchestratorModel,
  isEffortAllowed,
  isModelAllowed,
  latestThreadId,
  PushRuntimeAdapter,
  resumeThread,
  sessionMetadata,
  resolveAddDirs,
  resolveAllowedPath,
} from './push-runner.mjs';

const EFFORT_RE = /^[a-zA-Z0-9_-]+$/;
const SANDBOX_TRUE_TOKENS = new Set(['true', '1', 'enabled', 'read-only', 'workspace-write']);
const SANDBOX_FALSE_TOKENS = new Set(['false', '0', 'disabled', 'danger-full-access']);

function parseAgySandboxOverride(raw) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (SANDBOX_TRUE_TOKENS.has(s)) return true;
  if (SANDBOX_FALSE_TOKENS.has(s)) return false;
  throw new Error(`agy-cli override rejected: invalid sandbox "${String(raw)}"`);
}

function resolveSandbox(raw, baseSandbox) {
  const reqSandbox = parseAgySandboxOverride(raw);
  if (baseSandbox && !reqSandbox) {
    throw new Error(
      `agy-cli override rejected: sandbox escalation "${String(raw)}" exceeds configured limit "true"`
    );
  }
  return reqSandbox;
}

/**
 * Resolve effective per-request options for `agy-cli`, enforcing strict non-privilege-escalation
 * invariants (`sandbox` cannot disable configured `--sandbox`, `cwd` and `add_dirs` constrained
 * by `allowed_cwds`, `timeout_ms` capped).
 */
export function resolveAgyCliOverrides(agentCfg, items = []) {
  const opts = agentCfg?.runtime_options || {};
  const baseSandbox = Boolean(opts.sandbox);
  const baseCwdRaw = opts.cwd || opts.cd ? String(opts.cwd || opts.cd).trim() : '';
  const baseCwd = baseCwdRaw ? expandPath(baseCwdRaw) : '';
  const baseTimeoutMs = Number(opts.timeout_ms ?? 300_000);
  const maxTimeoutMs = Number(opts.max_timeout_ms ?? Math.max(baseTimeoutMs, 1_800_000));

  const baseEffortRaw = opts.reasoning_effort ?? opts.effort;
  let effort = baseEffortRaw ? String(baseEffortRaw).trim() : '';
  if (effort && !EFFORT_RE.test(effort)) {
    throw new Error(`agy-cli config error: invalid effort "${effort}"`);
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

  const sandbox = overrides.sandbox === undefined ? baseSandbox : resolveSandbox(overrides.sandbox, baseSandbox);

  let cwd = baseCwd;
  if (overrides.cwd !== undefined) {
    cwd = resolveAllowedPath(overrides.cwd, opts, baseCwd, { runtimeName: 'agy-cli', fieldName: 'cwd' });
  }

  const addDirs = resolveAddDirs(opts, overrides, baseCwd, { runtimeName: 'agy-cli' });

  let model = opts.model ? String(opts.model).trim() : '';
  if (overrides.model !== undefined) {
    const reqModel = typeof overrides.model === 'string' ? overrides.model.trim() : '';
    if (!reqModel) {
      throw new Error('agy-cli override rejected: model must be a non-empty string');
    }
    model = reqModel;
  }
  if (model && !isModelAllowed(model, opts.allowed_models)) {
    throw new Error(`agy-cli override rejected: model "${model}" is not in allowed_models`);
  }

  const reqEffortRaw = overrides.reasoning_effort !== undefined ? overrides.reasoning_effort : overrides.effort;
  if (reqEffortRaw !== undefined) {
    const reqEffort = String(reqEffortRaw).trim();
    if (!reqEffort || !EFFORT_RE.test(reqEffort)) {
      throw new Error(`agy-cli override rejected: invalid effort "${reqEffort}"`);
    }
    effort = reqEffort;
  }
  const orchestrated = isAgyOrchestratorModel(model);
  const rawPlanner = orchestrated ? (overrides.orchestrator_planner ?? opts.orchestrator_planner ?? '') : '';
  const planner = typeof rawPlanner === 'string' ? rawPlanner.trim() : null;
  if (planner === null || (planner && (
    !/^[a-z0-9][a-z0-9._-]+$/i.test(planner) || isAgyOrchestratorModel(planner)
    || !isModelAllowed(planner, opts.allowed_models)
    || !isEffortAllowed(detectEmbeddedEffort(planner), opts.allowed_efforts)
  ))) throw new Error('agy-cli override rejected: invalid or disallowed orchestrator_planner');
  const embedded = detectEmbeddedEffort(model);
  if (embedded && !isEffortAllowed(embedded, opts.allowed_efforts)) {
    throw new Error('agy-cli override rejected: embedded effort is not in allowed_efforts');
  }
  if (orchestrated || embedded) {
    effort = '';
  } else if (effort && !isEffortAllowed(effort, opts.allowed_efforts)) {
    throw new Error(`agy-cli override rejected: effort "${effort}" is not in allowed_efforts`);
  }

  let ephemeral = Boolean(opts.ephemeral);
  if (overrides.ephemeral !== undefined) {
    if (typeof overrides.ephemeral !== 'boolean') {
      throw new Error('agy-cli override rejected: ephemeral must be a boolean');
    }
    ephemeral = overrides.ephemeral;
  }

  let timeoutMs = baseTimeoutMs;
  if (overrides.timeout_ms !== undefined) {
    const rawTimeout = Number(overrides.timeout_ms);
    if (!Number.isFinite(rawTimeout) || rawTimeout < 1000) {
      throw new Error('agy-cli override rejected: timeout_ms must be >= 1000');
    }
    timeoutMs = Math.min(Math.floor(rawTimeout), maxTimeoutMs);
  }

  return {
    baseSandbox,
    baseCwd,
    overrides,
    sandbox,
    cwd,
    add_dirs: addDirs,
    model,
    effort,
    orchestrator_planner: planner,
    ephemeral,
    timeout_ms: timeoutMs,
  };
}

export class AgyCliRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('agy-cli');
  }

  async buildCommand({ agentCfg, prompt, items = [], prevState = {} }) {
    const opts = agentCfg?.runtime_options || {};
    const effective = resolveAgyCliOverrides(agentCfg, items);
    const bin = opts.command ? expandPath(String(opts.command)) : 'agy';
    const args = [];

    const lastThreadId = latestThreadId(items);
    const sessionMode = String(
      opts.session_mode || (lastThreadId.startsWith('discord:thread:') ? 'thread' : 'single')
    ).trim();

    const nextCwdCanon = canonicalPath(effective.cwd || process.cwd());
    if (!effective.ephemeral && sessionMode !== 'none') {
      if (opts.conversation_id) {
        const prevCwdCanon = canonicalPath(prevState?.session_cwd || effective.baseCwd || process.cwd());
        const cwdChanged = effective.overrides.cwd !== undefined && prevCwdCanon !== nextCwdCanon;
        if (!cwdChanged) args.push('-r', String(opts.conversation_id));
      } else if (sessionMode === 'thread') {
        const entry = lastThreadId ? prevState?.thread_sessions?.[lastThreadId] : null;
        const resumeSessionId = resumeThread(entry, effective, opts, 'agy-cli', resolveSandbox);
        if (resumeSessionId) args.push('-r', resumeSessionId);
      } else if (opts.continue !== false) {
        const prevCwdCanon = canonicalPath(prevState?.session_cwd || effective.baseCwd || process.cwd());
        const cwdChanged = effective.overrides.cwd !== undefined && prevCwdCanon !== nextCwdCanon;
        if (!cwdChanged) {
          if (prevState?.session_id) {
            args.push('-r', String(prevState.session_id));
          } else if (Number(prevState?.runs_total || 0) > 0 && prevState?.last_exit_code === 0) {
            args.push('-c');
          }
        }
      }
    }
    if (opts.output_format) {
      args.push('--output-format', String(opts.output_format));
    }
    if (effective.sandbox) {
      args.push('--sandbox');
    }
    if (opts.mode) {
      args.push('--mode', String(opts.mode));
    }
    if (effective.model) {
      args.push('--model', effective.model);
    }
    if (effective.effort) {
      args.push('--effort', effective.effort);
    }
    if (opts.agent) {
      args.push('--agent', String(opts.agent));
    }
    if (opts.project) {
      args.push('--project', String(opts.project));
    }
    if (effective.orchestrator_planner) {
      const raw = String(opts.settings || '{}').trim();
      const settings = JSON.parse(raw.startsWith('{') ? raw : await readFile(expandPath(raw), 'utf8'));
      const object = value => value && typeof value === 'object' && !Array.isArray(value);
      if (!object(settings) || ('orchestrator' in settings && !object(settings.orchestrator))) {
        throw new Error('agy-cli config error: expected object settings and orchestrator');
      }
      args.push('--settings', JSON.stringify({
        ...settings, orchestrator: { ...settings.orchestrator, planner: effective.orchestrator_planner },
      }));
    } else if (opts.settings) {
      args.push('--settings', String(opts.settings));
    }
    if (opts.print_timeout) {
      args.push('--print-timeout', String(opts.print_timeout));
    }
    if (opts.disable_slash_commands === true) {
      args.push('--disable-slash-commands');
    }
    for (const dir of effective.add_dirs) {
      args.push('--add-dir', dir);
    }
    if (Array.isArray(opts.extra_args)) {
      for (const a of opts.extra_args) {
        if (isAgyOrchestratorModel(effective.model) && /^--effort(?:=|$)/.test(a)) {
          throw new Error('agy-cli config error: Orchestrator does not support --effort');
        }
        if (a !== undefined && a !== null) args.push(String(a));
      }
    }
    // Pass prompt attached to -p=<prompt> after all other flags so Go flag parsing never consumes adjacent flags.
    args.push(`-p=${prompt}`);

    return {
      bin,
      args,
      cwd: effective.cwd || process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
      timeoutMs: effective.timeout_ms,
      ephemeral: effective.ephemeral,
      sessionMeta: sessionMetadata(effective),
    };
  }
}
