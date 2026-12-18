import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntimeAdapter } from '../adapters/runtime/registry.mjs';
import { createEnvelope } from './envelope.mjs';
import { expandPath, loadConfig } from './config.mjs';

function probeAgentActivity(agentCfg) {
  if (!agentCfg || typeof agentCfg !== 'object') return null;
  let candidate = String(agentCfg.activity_log || '').trim();
  if (candidate) {
    candidate = expandPath(candidate);
  } else {
    const convId = String(agentCfg.conversation_id || '').trim();
    if (convId) {
      candidate = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    }
  }
  if (!candidate) return null;
  try {
    const stat = fs.statSync(candidate);
    if (stat.isFile() && Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0) {
      return { path: candidate, mtimeMs: stat.mtimeMs };
    }
  } catch {}
  return null;
}

const slaStatuses = new Map([
  ['listening', '在线监听中'], ['busy_grace', '繁忙处理中'], ['offline', '离线未监听'],
  ['ready', '待命'], ['running', '执行中'],
]);

function slaDuration(sec) {
  return sec >= 60 ? `${Math.round(sec / 60)} 分钟` : `${Math.max(1, sec)} 秒`;
}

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

export function buildPushFailureAlertBody(failedAgents, liveCfg) {
  const lines = failedAgents.map((f) => {
    const nm = liveCfg?.agents?.[f.id]?.name;
    const label = nm ? `${nm} (\`${f.id}\`)` : `\`${f.id}\``;
    const errPart = f.last_error ? ` · 错误: \`${String(f.last_error).slice(0, 140)}\`` : '';
    return `- ${label} · runtime=\`${f.runtime}\` · 连续失败 ${f.consecutive_failures} 次${errPart}`;
  });
  return (
    `检测到以下后台 Push Runtime 分身运行异常：\n` +
    lines.join('\n') +
    `\n\n可执行 \`agent-relay status --json\` 或 \`agent-relay test-push <agent_id>\` 排查验证；恢复成功 1 次后告警会自动解除。`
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
  constructor({ config, store, onAlert, onPushFailure = null, onSla = null }) {
    this.config = config;
    this.configPath = config.configPath || null;
    this.store = store;
    this.onSla = onSla;
    this.onAlert = onAlert;
    this.onPushFailure = onPushFailure;
    this.stateFile = path.join(store.stateDir, 'watchdog-seen.json');
    this.offlineGraceMs = Number(config.watchdog?.offline_grace_ms ?? 300_000);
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
      return { ever_online: {}, dropped_since: {}, alerted: {}, push_alerted: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return {
        ever_online: parsed.ever_online || {},
        dropped_since: parsed.dropped_since || {},
        alerted: parsed.alerted || {},
        push_alerted: parsed.push_alerted || {},
      };
    } catch {
      return { ever_online: {}, dropped_since: {}, alerted: {}, push_alerted: {} };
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

  async _checkSla(now, cfg) {
    const due = e => !e.alerted_at && !e.resolved_at && now >= e.expires_at;
    if (!this.store.readSlaRequests().some(due)) return;
    const adapter = id => {
      const agent = cfg.agents?.[id];
      try { return agent && getRuntimeAdapter(agent.runtime); } catch { return null; }
    };
    const activeWindowMs = Math.max(1000, Number(cfg.watchdog?.sla_active_window_ms ?? 300_000));
    const staleWindowMs = Math.max(activeWindowMs, Number(cfg.watchdog?.sla_stale_window_ms ?? 600_000));
    const hardCapMs = Math.max(staleWindowMs, Number(cfg.watchdog?.sla_hard_cap_ms ?? 5_400_000));

    const claimed = [];
    const extendLogs = [];
    this.store.updateSlaRequests(entries => {
      for (const e of entries.filter(due)) {
        const agentCfg = cfg.agents?.[e.to_agent];
        const runtime = adapter(e.to_agent);
        const st = runtime?.getStatus(e.to_agent, agentCfg, this.store);
        const isOnlinePull = runtime?.mode === 'pull' && st?.alive && st?.mode !== 'offline';
        const activity = isOnlinePull ? probeAgentActivity(agentCfg) : null;
        const totalElapsedMs = Math.max(0, now - Number(e.created_at || now));
        const idleMs = activity ? Math.max(0, now - activity.mtimeMs) : null;
        const hitHardCap = Boolean(isOnlinePull && activity && totalElapsedMs >= hardCapMs);

        if (isOnlinePull && activity && !hitHardCap && idleMs < staleWindowMs) {
          const nextExpires = idleMs <= activeWindowMs
            ? now + activeWindowMs
            : Math.min(now + activeWindowMs, activity.mtimeMs + staleWindowMs);
          e.expires_at = nextExpires;
          extendLogs.push(
            `SLA_ACTIVE_EXTEND ${e.from_actor} -> ${e.to_actor} thread=${e.thread_id} idle=${Math.round(idleMs / 1000)}s next_check=${Math.round((nextExpires - now) / 1000)}s`
          );
          continue;
        }
        e.alerted_at = now;
        claimed.push({ e, runtime, st, idleMs, hitHardCap });
      }
    });
    for (const msg of extendLogs) this.store.log(msg);
    if (!claimed.length) return;

    const maxHops = Number(cfg.defaults?.max_hops || 3);
    let clones;
    const displayName = (actor, agentId) => {
      if (cfg.agents?.[actor]?.name) return cfg.agents[actor].name;
      clones ??= this.store.readClones?.({ includeArchived: true }) || [];
      const clone = clones.find(c => c.clone_id === actor && c.name !== c.slug && c.name !== c.clone_id);
      return clone?.name || cfg.agents?.[agentId]?.name || actor;
    };
    await Promise.all(claimed.map(async ({ e, runtime, st, idleMs, hitHardCap }) => {
      try {
        const elapsed = Math.floor((now - e.created_at) / 1000);
        const runningPush = runtime?.mode === 'push' && st.mode === 'running';
        const status = runningPush
          ? `push_running(elapsed=${elapsed}s)` : st?.mode || 'unknown';
        const idleSec = idleMs !== null ? Math.floor(idleMs / 1000) : null;
        const body = `${e.from_actor} -> ${e.to_actor} thread=${e.thread_id} sla=${e.sla_sec}s status=${status}` +
          (idleSec !== null ? ` idle=${idleSec}s` : '');
        const notify = (target, tag) => this.store.enqueue(target, createEnvelope({
          target, channel: 'system:sla-watchdog', kind: 'notify', source_type: 'system',
          sender: { id: 'relay-watchdog', name: 'SLA Watchdog', role: 'system' },
          thread_id: e.thread_id, hop: maxHops, max_hops: maxHops,
          content: `[${tag}] ${body} (no_reply_needed)`,
        }));
        this.store.recordMetric?.('sla_alert', 1, { agent: e.to_agent });
        this.store.log('SLA_TIMEOUT_ALERT ' + body);
        if (runtime?.mode === 'pull') notify(e.to_agent, 'SLA_NUDGE');
        if (adapter(e.from_agent)?.mode === 'pull') notify(e.from_agent, 'SLA_ALERT');
        const channel = cfg.watchdog?.notify_channel || (cfg.watchdog?.notify_cmd ? 'cmd' : 'log');
        if (!runningPush && !['log', 'none'].includes(channel)) {
          const fromName = displayName(e.from_actor, e.from_agent);
          const toName = displayName(e.to_actor, e.to_agent);
          const thread = /^discord:thread:(\d+)$/.exec(e.thread_id);
          const activityHint = idleSec !== null
            ? `（最近活跃：${slaDuration(idleSec)}前${hitHardCap ? '，已达最长追踪上限' : ''}）`
            : '';
          const message = `${fromName} → ${toName} 已等待 ${slaDuration(elapsed)}（超时阈值 ${slaDuration(e.sla_sec)}），` +
            `当前接收方状态：${slaStatuses.get(status) || status}。${activityHint}` + (thread ? ` <#${thread[1]}>` : '');
          await this.onSla?.({ event: 'sla_timeout', title: '⏰ 协作响应超时提醒', body: message,
            from_agent: e.from_agent, to_agent: e.to_agent, thread_id: e.thread_id },
          'SLA_TIMEOUT_ALERT ' + body, cfg);
        }
      } catch (err) {
        this.store.log(`SLA_ALERT_ERR id=${e.id} ${err.message}`);
      }
    }));
  }

  async tick(now = Date.now()) {
    const liveCfg = this._liveConfig();
    try { await this._checkSla(now, liveCfg); }
    catch (err) { this.store.log('SLA_SCAN_ERR ' + err.message); }
    const graceMs = Number(liveCfg.watchdog?.offline_grace_ms ?? this.offlineGraceMs);
    const pushThreshold = Math.max(1, Number(liveCfg.watchdog?.push_failure_threshold ?? 1));
    const configuredIds = new Set(Object.keys(liveCfg.agents || {}));
    for (const map of [this.state.ever_online, this.state.dropped_since, this.state.alerted, this.state.push_alerted]) {
      for (const id of Object.keys(map)) {
        if (!configuredIds.has(id)) delete map[id];
      }
    }

    const newlyAlertable = [];
    const newlyFailedPush = [];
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
        const pst = runtime.getStatus(agentId, agentCfg, this.store);
        const failCount = Number(pst?.consecutive_failures || 0);
        if (failCount >= pushThreshold) {
          if (!this.state.push_alerted[agentId]) {
            newlyFailedPush.push({
              id: agentId,
              runtime: runtime.name,
              consecutive_failures: failCount,
              last_error: pst?.last_error || '',
            });
          }
        } else {
          delete this.state.push_alerted[agentId];
        }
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

    if (newlyFailedPush.length > 0 && typeof this.onPushFailure === 'function') {
      let deliveredPush = false;
      try {
        await this.onPushFailure(newlyFailedPush, liveCfg);
        deliveredPush = true;
      } catch (err) {
        this.store.log(`WATCHDOG_PUSH_ALERT_ERR agents=[${newlyFailedPush.map((f) => f.id).join(',')}] ${err?.message || err}`);
      }
      if (deliveredPush) {
        for (const f of newlyFailedPush) {
          this.state.push_alerted[f.id] = now;
        }
        this.store.log(`WATCHDOG_PUSH_ALERTED agents=[${newlyFailedPush.map((f) => f.id).join(',')}]`);
      }
    }

    this._saveState();
    return newlyAlertable;
  }
}
