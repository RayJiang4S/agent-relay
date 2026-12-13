import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  };
}
