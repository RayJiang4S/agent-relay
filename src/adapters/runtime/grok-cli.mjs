import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandPath } from '../../core/config.mjs';
import { PushRuntimeAdapter } from './push-runner.mjs';

function asList(val) {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return [];
}

export class GrokCliRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('grok-cli');
  }

  async buildCommand({ agentCfg, prompt }) {
    const opts = agentCfg?.runtime_options || {};
    const bin = opts.command ? expandPath(String(opts.command)) : 'grok';
    const promptFile = path.join(
      os.tmpdir(),
      `agent-relay-grok-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`
    );
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });

    const args = ['-p', '--prompt-file', promptFile];
    if (opts.session_id) {
      args.push('-r', String(opts.session_id));
    } else if (opts.continue !== false) {
      args.push('-c');
    }
    if (opts.cwd) {
      args.push('--cwd', expandPath(String(opts.cwd)));
    }
    args.push('--output-format', String(opts.output_format || 'json'));
    if (opts.sandbox) {
      args.push('--sandbox', String(opts.sandbox));
    }
    if (opts.permission_mode) {
      args.push('--permission-mode', String(opts.permission_mode));
    }
    if (opts.model) {
      args.push('-m', String(opts.model));
    }
    if (opts.max_turns) {
      args.push('--max-turns', String(opts.max_turns));
    }
    if (opts.system_prompt_file) {
      args.push('--system-prompt-file', expandPath(String(opts.system_prompt_file)));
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
      cwd: opts.cwd ? expandPath(String(opts.cwd)) : process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
      cleanup: () => {
        try { fs.unlinkSync(promptFile); } catch {}
      },
    };
  }
}
