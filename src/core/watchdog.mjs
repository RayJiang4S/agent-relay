import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';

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
    const newlyAlertable = [];
    for (const agentId of Object.keys(liveCfg.agents || {})) {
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
