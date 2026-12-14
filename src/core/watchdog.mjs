import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { loadConfig } from './config.mjs';

export function buildDropAlertBody(droppedAgents, liveCfg) {
  const names = droppedAgents.map((id) => {
    const nm = liveCfg?.agents?.[id]?.name;
    return nm ? `${nm} (\`${id}\`)` : `\`${id}\``;
  });
  return (
    `检测到以下常驻会话监听已离线（可能因桌面应用更新或主机重启）：\n` +
    names.map((n) => `- ${n}`).join('\n') +
    `\n\n重启期间的消息均已安全暂存本地队列。请在对应项目任意 1 个常驻会话里说一句「恢复总线监听」，即可联动同项目同伴一键恢复。`
  );
}

/**
 * Execute an external watchdog notifier command, passing structured JSON via stdin
 * and summary fields via AGENT_RELAY_* environment variables.
 */
export function runNotifyCommand(notifyCmd, payload, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    const env = {
      ...process.env,
      AGENT_RELAY_EVENT: String(payload?.event || 'listener_drop'),
      AGENT_RELAY_DROPPED_AGENTS: Array.isArray(payload?.dropped_agents) ? payload.dropped_agents.join(',') : '',
      AGENT_RELAY_ALERT_BODY: String(payload?.body || ''),
    };

    if (Array.isArray(notifyCmd) && notifyCmd.length > 0) {
      child = spawn(String(notifyCmd[0]), notifyCmd.slice(1).map(String), {
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } else if (typeof notifyCmd === 'string' && notifyCmd.trim()) {
      child = spawn(notifyCmd.trim(), {
        shell: true,
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } else {
      reject(new Error('watchdog notify_cmd is empty or invalid'));
      return;
    }

    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`notify_cmd timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) {
        stderr += String(chunk).slice(0, 4096 - stderr.length);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
      } else {
        const msg = stderr.trim();
        reject(new Error(`notify_cmd exited with code ${code}${msg ? `: ${msg}` : ''}`));
      }
    });

    child.stdin?.on('error', () => {});
    try {
      child.stdin?.end(JSON.stringify(payload) + '\n');
    } catch {}
  });
}

/**
 * ListenerDropWatchdog: detects previously-active standing agents that unexpectedly
 * went offline (e.g. after Antigravity desktop auto-update or host reboot) and emits
 * ONE consolidated notification without spamming.
 */
export class ListenerDropWatchdog {
  constructor({ config, store, onAlert }) {
    this.config = config;
    this.configPath = config.configPath || null;
    this.store = store;
    this.onAlert = onAlert;
    this.stateFile = path.join(store.stateDir, 'watchdog-seen.json');
    this.offlineGraceMs = Number(config.watchdog?.offline_grace_ms ?? 120_000);
    this.state = this._loadState();
  }

  _liveConfig() {
    if (this.configPath) {
      try {
        return loadConfig(this.configPath);
      } catch {}
    }
    return this.config;
  }

  _loadState() {
    if (!fs.existsSync(this.stateFile)) {
      return { ever_online: {}, dropped_since: {}, alerted: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return {
        ever_online: parsed.ever_online || {},
        dropped_since: parsed.dropped_since || {},
        alerted: parsed.alerted || {},
      };
    } catch {
      return { ever_online: {}, dropped_since: {}, alerted: {} };
    }
  }

  _saveState() {
    try {
      this.store.ensureDirs();
      const tmp = `${this.stateFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {}
  }

  async tick(now = Date.now()) {
    const liveCfg = this._liveConfig();
    const graceMs = Number(liveCfg.watchdog?.offline_grace_ms ?? this.offlineGraceMs);
    const configuredIds = new Set(Object.keys(liveCfg.agents || {}));
    for (const map of [this.state.ever_online, this.state.dropped_since, this.state.alerted]) {
      for (const id of Object.keys(map)) {
        if (!configuredIds.has(id)) delete map[id];
      }
    }

    const newlyAlertable = [];
    for (const agentId of configuredIds) {
      const agentCfg = liveCfg.agents?.[agentId] || {};
      let runtime = null;
      try {
        runtime = getRuntimeAdapter(agentCfg.runtime || 'wait-queue');
      } catch {}
      if (runtime?.mode === 'push') {
        delete this.state.ever_online[agentId];
        delete this.state.dropped_since[agentId];
        delete this.state.alerted[agentId];
        continue;
      }
      const st = this.store.getListenerStatus(agentId);
      if (st.alive) {
        this.state.ever_online[agentId] = now;
        delete this.state.dropped_since[agentId];
        delete this.state.alerted[agentId];
        continue;
      }
      // Only watch agents that were previously armed at least once
      if (!this.state.ever_online[agentId]) continue;

      if (!this.state.dropped_since[agentId]) {
        this.state.dropped_since[agentId] = now;
      }
      const downMs = now - this.state.dropped_since[agentId];
      if (downMs >= graceMs && !this.state.alerted[agentId]) {
        newlyAlertable.push(agentId);
      }
    }

    if (newlyAlertable.length > 0) {
      let delivered = false;
      try {
        await this.onAlert(newlyAlertable, liveCfg);
        delivered = true;
      } catch (err) {
        this.store.log(`WATCHDOG_ALERT_ERR agents=[${newlyAlertable.join(',')}] ${err?.message || err}`);
      }
      if (delivered) {
        for (const id of newlyAlertable) {
          this.state.alerted[id] = now;
        }
        this.store.log(`WATCHDOG_ALERTED agents=[${newlyAlertable.join(',')}]`);
      }
    }

    this._saveState();
    return newlyAlertable;
  }
}
