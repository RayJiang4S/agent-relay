import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { formatInboundBatch } from '../../core/envelope.mjs';
import { RuntimeAdapter } from '../interfaces.mjs';

function isAgentRelayProcess(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 });
    return /agent-relay/i.test(out);
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
      try {
        process.kill(existing.pid, 'SIGTERM');
      } catch {}
      const deadline = Date.now() + 600;
      while (Date.now() < deadline && isPidAlive(existing.pid)) {
        await sleep(25);
      }
    }
  }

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
    const cur = store.readListenerState(agentId);
    if (cur && cur.pid && cur.pid !== process.pid) {
      process.exit(0);
    }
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
  return 0;
}
