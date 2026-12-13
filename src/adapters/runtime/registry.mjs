import { WaitQueueRuntimeAdapter } from './wait-queue.mjs';

const adapters = new Map([
  ['wait-queue', new WaitQueueRuntimeAdapter()],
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
