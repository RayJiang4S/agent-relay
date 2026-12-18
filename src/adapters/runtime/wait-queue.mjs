import fs from 'node:fs';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { isAgentRelayProcess, terminateAndWait } from '../../core/proc.mjs';
import { readQuotaHint } from '../../core/quota.mjs';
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
export async function runWaitLoop({ agentId, config, store, replace = false }) {
  const debounceMs = config.defaults.debounce_ms;
  const maxDebounceMs = config.defaults.max_debounce_ms;
  const busyGraceMs = config.defaults.busy_grace_ms;

  store.ensureDirs();
  const existing = store.getListenerStatus(agentId);
  if (existing.mode === 'listening' && existing.pid && existing.pid !== process.pid) {
    if (isAgentRelayProcess(existing.pid)) {
      if (!replace) {
        console.error(`agent-relay wait: ${agentId} is already listening (pid=${existing.pid}); pass --replace to supersede`);
        return 1;
      }
      await terminateAndWait(existing.pid, { timeoutMs: 600, pollMs: 25 });
    }
  }

  const qPath = store.queuePath(agentId);
  if (!fs.existsSync(qPath)) fs.writeFileSync(qPath, '', 'utf8');

  let delivered = false;
  let exiting = false;
  let debounceTimer = null;
  let pollTimer = null;
  let watcher = null;
  let firstSeenAt = 0;

  const cleanupHandles = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  };

  const markOfflineIfSelf = () => {
    const cur = store.readListenerState(agentId);
    if (cur && cur.pid === process.pid) {
      store.writeListenerState(agentId, { pid: 0, busy_until: 0, updated_at: Date.now() });
    }
  };

  process.on('SIGINT', () => { cleanupHandles(); if (!delivered) markOfflineIfSelf(); process.exit(130); });
  process.on('SIGTERM', () => { cleanupHandles(); if (!delivered) markOfflineIfSelf(); process.exit(143); });

  store.writeListenerState(agentId, {
    pid: process.pid,
    armed_at: Date.now(),
    busy_until: 0,
  });

  const flushAndExit = () => {
    if (exiting) return;
    const cur = store.readListenerState(agentId);
    if (cur && cur.pid && cur.pid !== process.pid) {
      exiting = true;
      cleanupHandles();
      process.exit(0);
    }
    const items = store.drain(agentId);
    if (items.length === 0) return;

    exiting = true;
    delivered = true;
    cleanupHandles();
    store.writeListenerState(agentId, {
      pid: 0,
      busy_until: Date.now() + busyGraceMs,
      updated_at: Date.now(),
    });

    const quotaHint = readQuotaHint(config);
    const output = (quotaHint ? quotaHint + '\n' : '') + formatInboundBatch(items) + '\n';
    process.stdout.once('error', () => process.exit(0));
    process.stdout.write(output, () => {
      process.exit(0);
    });
  };

  const scheduleCheck = () => {
    if (exiting || store.peekCount(agentId) === 0) return;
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
    if (exiting) return 0;
  }

  try {
    watcher = fs.watch(store.queueDir, () => scheduleCheck());
    watcher.on('error', () => {
      try { watcher?.close(); } catch {}
      watcher = null;
    });
  } catch {
    watcher = null;
  }
  pollTimer = setInterval(scheduleCheck, 5000);
  return 0;
}
