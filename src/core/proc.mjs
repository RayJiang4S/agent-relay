import { execFileSync } from 'node:child_process';

/**
 * Return true if `pid` is a valid running OS process.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify that `pid` is actually an `agent-relay` process (guard against recycled PIDs).
 */
export function isAgentRelayProcess(pid) {
  if (!isPidAlive(pid)) return false;
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 });
    return /agent-relay/i.test(out);
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    return false;
  }
}

/**
 * Verify that `pid` is an `agent-relay wait [agentId]` process (never killing
 * daemon, other agents, or unrelated recycled PIDs).
 */
export function isAgentRelayWaitProcess(pid, agentId = '') {
  if (!isPidAlive(pid) || pid === process.pid) return false;
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 });
    if (!/agent-relay/i.test(out)) return false;
    const tokens = out.trim().split(/\s+/);
    if (!tokens.includes('wait')) return false;
    const targetId = String(agentId || '').trim();
    if (targetId && !tokens.includes(targetId)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Send SIGTERM to `pid` and wait up to `timeoutMs` for it to exit.
 */
export async function terminateAndWait(pid, { timeoutMs = 1500, pollMs = 25 } = {}) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return !isPidAlive(pid);
}
