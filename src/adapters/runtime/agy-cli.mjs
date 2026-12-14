import { expandPath } from '../../core/config.mjs';
import { PushRuntimeAdapter } from './push-runner.mjs';

export class AgyCliRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('agy-cli');
  }

  async buildCommand({ agentCfg, prompt, prevState }) {
    const opts = agentCfg?.runtime_options || {};
    const bin = opts.command ? expandPath(String(opts.command)) : 'agy';
    const args = [];

    if (opts.conversation_id) {
      args.push('-r', String(opts.conversation_id));
    } else if (opts.continue !== false) {
      if (prevState?.session_id) {
        args.push('-r', String(prevState.session_id));
      } else if (Number(prevState?.runs_total || 0) > 0 && prevState?.last_exit_code === 0) {
        args.push('-c');
      }
    }
    if (opts.output_format) {
      args.push('--output-format', String(opts.output_format));
    }
    if (opts.sandbox) {
      args.push('--sandbox');
    }
    if (opts.mode) {
      args.push('--mode', String(opts.mode));
    }
    if (opts.model) {
      args.push('--model', String(opts.model));
    }
    if (opts.effort) {
      args.push('--effort', String(opts.effort));
    }
    if (opts.agent) {
      args.push('--agent', String(opts.agent));
    }
    if (opts.project) {
      args.push('--project', String(opts.project));
    }
    if (opts.settings) {
      args.push('--settings', String(opts.settings));
    }
    if (opts.print_timeout) {
      args.push('--print-timeout', String(opts.print_timeout));
    }
    if (opts.disable_slash_commands === true) {
      args.push('--disable-slash-commands');
    }
    if (Array.isArray(opts.add_dirs)) {
      for (const dir of opts.add_dirs) {
        if (dir) args.push('--add-dir', expandPath(String(dir)));
      }
    }
    if (Array.isArray(opts.extra_args)) {
      for (const a of opts.extra_args) {
        if (a !== undefined && a !== null) args.push(String(a));
      }
    }
    // Pass prompt attached to -p=<prompt> after all other flags so Go flag parsing never consumes adjacent flags.
    args.push(`-p=${prompt}`);

    return {
      bin,
      args,
      cwd: opts.cwd ? expandPath(String(opts.cwd)) : process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
    };
  }
}
