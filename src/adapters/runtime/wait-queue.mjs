import fs from 'node:fs';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { RuntimeAdapter } from '../interfaces.mjs';

export class WaitQueueRuntimeAdapter extends RuntimeAdapter {
  constructor() {
    super('wait-queue');
  }

  async deliver(agentId, _agentCfg, envelope, store) {
    store.enqueue(agentId, envelope);
    const status = store.getListenerStatus(agentId);
    const delivered = status.alive
      ? (status.mode === 'listening' ? 'awake' : 'queued_busy_grace')
      : 'queued_offline';
    return { delivered, status };
  }
}

/**
 * Block with 0% CPU and zero network sockets inside a standing agent conversation
 * until one or more envelopes arrive in queues/<agentId>.jsonl.
 */
export function runWaitLoop({ agentId, config, store }) {
  const debounceMs = config.defaults.debounce_ms;
  const maxDebounceMs = config.defaults.max_debounce_ms;
  const busyGraceMs = config.defaults.busy_grace_ms;

  store.ensureDirs();
  const qPath = store.queuePath(agentId);
  if (!fs.existsSync(qPath)) fs.writeFileSync(qPath, '', 'utf8');

  let delivered = false;
  const markOfflineIfSelf = () => {
    const cur = store.readListenerState(agentId);
    if (cur && cur.pid === process.pid) {
      store.writeListenerState(agentId, { pid: 0, busy_until: 0, updated_at: Date.now() });
    }
  };

  process.on('SIGINT', () => { if (!delivered) markOfflineIfSelf(); process.exit(130); });
  process.on('SIGTERM', () => { if (!delivered) markOfflineIfSelf(); process.exit(143); });

  store.writeListenerState(agentId, {
    pid: process.pid,
    armed_at: Date.now(),
    busy_until: 0,
  });

  let debounceTimer = null;
  let firstSeenAt = 0;

  const flushAndExit = () => {
    const items = store.drain(agentId);
    if (items.length === 0) return;

    delivered = true;
    store.writeListenerState(agentId, {
      pid: 0,
      busy_until: Date.now() + busyGraceMs,
      updated_at: Date.now(),
    });

    console.log(formatInboundBatch(items));
    process.exit(0);
  };

  const scheduleCheck = () => {
    if (store.peekCount(agentId) === 0) return;
    const now = Date.now();
    if (!firstSeenAt) firstSeenAt = now;
    const elapsed = now - firstSeenAt;

    if (debounceTimer) clearTimeout(debounceTimer);
    if (elapsed >= maxDebounceMs) {
      flushAndExit();
      return;
    }
    const wait = Math.min(debounceMs, maxDebounceMs - elapsed);
    debounceTimer = setTimeout(flushAndExit, wait);
  };

  // Immediately deliver if messages accumulated while the previous turn ran
  if (store.peekCount(agentId) > 0) {
    flushAndExit();
  }

  fs.watch(store.queueDir, () => scheduleCheck());
  setInterval(scheduleCheck, 5000);
}
