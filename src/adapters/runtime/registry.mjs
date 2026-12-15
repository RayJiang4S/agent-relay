import { AgyCliRuntimeAdapter } from './agy-cli.mjs';
import { CodexExecRuntimeAdapter } from './codex-exec.mjs';
import { CodexQueueRuntimeAdapter } from './codex-queue.mjs';
import { GrokCliRuntimeAdapter } from './grok-cli.mjs';
import { WaitQueueRuntimeAdapter } from './wait-queue.mjs';

const adapters = new Map([
  ['wait-queue', new WaitQueueRuntimeAdapter()],
  ['agy-cli', new AgyCliRuntimeAdapter()],
  ['grok-cli', new GrokCliRuntimeAdapter()],
  ['codex-queue', new CodexQueueRuntimeAdapter()],
  ['codex-exec', new CodexExecRuntimeAdapter()],
]);

export function getRuntimeAdapter(name = 'wait-queue') {
  const adapter = adapters.get(name);
  if (!adapter) {
    throw new Error(
      `unsupported runtime adapter: ${name} (available: ${[...adapters.keys()].join(', ')})`
    );
  }
  return adapter;
}

export function listRuntimeAdapters() {
  return [...adapters.keys()];
}
