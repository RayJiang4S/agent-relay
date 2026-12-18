import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPidAlive } from './proc.mjs';

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config/agent-relay/config.json');
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.local/share/agent-relay/state');
export const DEFAULT_ATTACHMENT_DIR = path.join(os.tmpdir(), 'agent-relay-attachments');

export function expandPath(p) {
  if (!p) return p;
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function resolveConfigPath(explicitPath) {
  if (explicitPath) return expandPath(explicitPath);
  if (process.env.AGENT_RELAY_CONFIG) return expandPath(process.env.AGENT_RELAY_CONFIG);
  return DEFAULT_CONFIG_PATH;
}

function posNum(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(explicitPath) {
  const cfgPath = resolveConfigPath(explicitPath);
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`agent-relay config not found: ${cfgPath} (run 'agent-relay init' or set AGENT_RELAY_CONFIG)`);
  }
  const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`invalid JSON config: ${cfgPath}`);
  }
  const quota = parsed.quota && typeof parsed.quota === 'object' && !Array.isArray(parsed.quota) ? parsed.quota : {};
  return {
    configPath: cfgPath,
    schema_version: parsed.schema_version || 1,
    state_dir: expandPath(parsed.state_dir || DEFAULT_STATE_DIR),
    attachment_dir: expandPath(parsed.attachment_dir || DEFAULT_ATTACHMENT_DIR),
    defaults: {
      debounce_ms: posNum(parsed.defaults?.debounce_ms, 1500),
      max_debounce_ms: posNum(parsed.defaults?.max_debounce_ms, 4500),
      busy_grace_ms: posNum(parsed.defaults?.busy_grace_ms, 300_000),
      max_hops: posNum(parsed.defaults?.max_hops, 3),
      attachment_retention_days: posNum(parsed.defaults?.attachment_retention_days, 7),
      peer_mesh: parsed.defaults?.peer_mesh !== false,
    },
    agents: parsed.agents || {},
    users: parsed.users || {},
    channels: parsed.channels || {},
    voice: parsed.voice || {},
    watchdog: parsed.watchdog || { enabled: false },
    quota: {
      ...quota,
      hint_file: typeof quota.hint_file === 'string' ? quota.hint_file.trim() : '',
      hint_max_age_sec: posNum(quota.hint_max_age_sec, 86400),
    },
  };
}

/**
 * Atomically mutate a JSON config file under an exclusive lockfile so concurrent
 * `register` / `unregister` invocations never overwrite each other.
 */
export async function updateConfigFile(cfgPath, mutator, { timeoutMs = 5000, staleMs = 10_000 } = {}) {
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`config not found: ${cfgPath} (run 'agent-relay init' first)`);
  }
  const lockPath = `${cfgPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      fs.closeSync(fd);
      fd = null;
      acquired = true;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (!err || err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        const ownerPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
        if ((Number.isInteger(ownerPid) && ownerPid > 1 && !isPidAlive(ownerPid)) || Date.now() - stat.mtimeMs > staleMs) {
          stale = true;
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for config lock: ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const result = await mutator(raw);
    if (result !== false) {
      const tmp = `${cfgPath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, cfgPath);
    }
    return result;
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}
