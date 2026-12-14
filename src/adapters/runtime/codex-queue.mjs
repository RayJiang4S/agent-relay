import { expandPath } from '../../core/config.mjs';
import { PushRuntimeAdapter } from './push-runner.mjs';

export class CodexQueueRuntimeAdapter extends PushRuntimeAdapter {
  constructor() {
    super('codex-queue');
  }

  async buildCommand({ agentCfg, prompt }) {
    const opts = agentCfg?.runtime_options || {};
    const thread = opts.thread ? String(opts.thread).trim() : '';
    if (!thread) {
      throw new Error('codex-queue runtime requires runtime_options.thread');
    }
    const bin = opts.command ? expandPath(String(opts.command)) : 'codex';
    const args = ['queue', '--thread', thread, '--message', prompt];

    if (opts.resume !== false) {
      args.push('--resume');
    }
    const workdir = opts.cd || opts.cwd ? expandPath(String(opts.cd || opts.cwd)) : '';
    if (workdir) {
      args.push('--cd', workdir);
    }
    if (opts.remote) {
      args.push('--remote', String(opts.remote));
    }
    if (opts.remote_auth_token_env) {
      args.push('--remote-auth-token-env', String(opts.remote_auth_token_env));
    }
    if (opts.profile) {
      args.push('--profile', String(opts.profile));
    }
    if (Array.isArray(opts.extra_args)) {
      for (const a of opts.extra_args) {
        if (a !== undefined && a !== null) args.push(String(a));
      }
    }

    return {
      bin,
      args,
      cwd: workdir || process.cwd(),
      env: opts.env && typeof opts.env === 'object' ? opts.env : undefined,
    };
  }
}
