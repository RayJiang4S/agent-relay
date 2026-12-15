import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './proc.mjs';

const MAX_LOG_BYTES = 200 * 1024;
const KEEP_LOG_BYTES = 100 * 1024;

function assertSafeAgentId(agentId) {
  const id = String(agentId || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new Error(`unsafe agent_id: ${id}`);
  }
  return id;
}

export class RelayStateStore {
  constructor({ stateDir, attachmentDir, attachmentRetentionDays = 7, quietStdout = false }) {
    this.stateDir = stateDir;
    this.queueDir = path.join(stateDir, 'queues');
    this.listenerDir = path.join(stateDir, 'listeners');
    this.outboxDir = path.join(stateDir, 'outbox');
    this.daemonFile = path.join(stateDir, 'daemon.json');
    this.logFile = path.join(stateDir, 'relay.log');
    this.attachmentDir = attachmentDir;
    this.attachmentRetentionMs = attachmentRetentionDays * 24 * 60 * 60 * 1000;
    this.quietStdout = Boolean(quietStdout);
    this.ensureDirs();
  }

  ensureDirs() {
    fs.mkdirSync(this.queueDir, { recursive: true });
    fs.mkdirSync(this.listenerDir, { recursive: true });
    fs.mkdirSync(this.outboxDir, { recursive: true });
  }

  writeDaemonState(stateObj) {
    this.ensureDirs();
    const tmp = `${this.daemonFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(stateObj) + '\n', 'utf8');
    fs.renameSync(tmp, this.daemonFile);
  }

  getDaemonStatus() {
    if (!fs.existsSync(this.daemonFile)) return { alive: false, pid: 0 };
    try {
      const st = JSON.parse(fs.readFileSync(this.daemonFile, 'utf8'));
      if (Number.isInteger(st.pid) && st.pid > 1) {
        process.kill(st.pid, 0);
        return { alive: true, pid: st.pid, started_at: st.started_at || 0 };
      }
    } catch {}
    return { alive: false, pid: 0 };
  }

  enqueueOutbox(job) {
    this.ensureDirs();
    const id = `out_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const dest = path.join(this.outboxDir, `${id}.json`);
    const tmp = `${dest}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ id, created_at: Date.now(), ...job }) + '\n', 'utf8');
    fs.renameSync(tmp, dest);
    return id;
  }

  recoverStaleOutboxJobs({ maxAgeMs = 15 * 60 * 1000, now = Date.now() } = {}) {
    this.ensureDirs();
    let recovered = 0;
    let expired = 0;
    for (const name of fs.readdirSync(this.outboxDir)) {
      const full = path.join(this.outboxDir, name);
      const procMatch = name.match(/^(.+\.json)\.processing\.(\d+)$/);
      if (procMatch) {
        const baseName = procMatch[1];
        const pid = Number(procMatch[2]);
        if (isPidAlive(pid)) continue;
        try {
          const stat = fs.statSync(full);
          let createdAt = stat.mtimeMs;
          try {
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            if (Number.isFinite(Number(parsed?.created_at))) {
              createdAt = Number(parsed.created_at);
            }
          } catch {}
          if (now - createdAt <= maxAgeMs) {
            fs.renameSync(full, path.join(this.outboxDir, baseName));
            recovered++;
          } else {
            fs.unlinkSync(full);
            expired++;
          }
        } catch {}
        continue;
      }
      const tmpMatch = name.match(/\.tmp\.(\d+)$/);
      if (tmpMatch) {
        const pid = Number(tmpMatch[1]);
        if (!isPidAlive(pid)) {
          try { fs.unlinkSync(full); } catch {}
        }
      }
    }
    return { recovered, expired };
  }

  claimOutboxJobs() {
    this.ensureDirs();
    this.recoverStaleOutboxJobs();
    const files = fs
      .readdirSync(this.outboxDir)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp.'))
      .sort();
    const claimed = [];
    for (const name of files) {
      const src = path.join(this.outboxDir, name);
      const dst = path.join(this.outboxDir, `${name}.processing.${process.pid}`);
      try {
        fs.renameSync(src, dst);
        const job = JSON.parse(fs.readFileSync(dst, 'utf8'));
        claimed.push({ file: dst, job });
      } catch {
        try { fs.unlinkSync(dst); } catch {}
      }
    }
    return claimed;
  }

  queuePath(agentId) {
    return path.join(this.queueDir, `${assertSafeAgentId(agentId)}.jsonl`);
  }

  listenerPath(agentId) {
    return path.join(this.listenerDir, `${assertSafeAgentId(agentId)}.json`);
  }

  enqueue(agentId, envelope) {
    this.ensureDirs();
    fs.appendFileSync(this.queuePath(agentId), JSON.stringify(envelope) + '\n', 'utf8');
  }

  peekCount(agentId) {
    const qPath = this.queuePath(agentId);
    if (!fs.existsSync(qPath)) return 0;
    return fs.readFileSync(qPath, 'utf8').split('\n').filter((l) => l.trim().length > 0).length;
  }

  drain(agentId) {
    const qPath = this.queuePath(agentId);
    if (!fs.existsSync(qPath)) return [];
    const drainingPath = `${qPath}.draining.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`;
    try {
      fs.renameSync(qPath, drainingPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    try {
      const raw = fs.readFileSync(drainingPath, 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);
      return lines.map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { content: line };
        }
      });
    } finally {
      try { fs.unlinkSync(drainingPath); } catch {}
    }
  }

  writeListenerState(agentId, stateObj) {
    this.ensureDirs();
    const sPath = this.listenerPath(agentId);
    const tmp = `${sPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(stateObj) + '\n', 'utf8');
    fs.renameSync(tmp, sPath);
  }

  readListenerState(agentId) {
    const sPath = this.listenerPath(agentId);
    if (!fs.existsSync(sPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(sPath, 'utf8'));
    } catch {
      return null;
    }
  }

  getListenerStatus(agentId) {
    const st = this.readListenerState(agentId);
    if (!st) return { alive: false, mode: 'offline' };
    if (Number.isInteger(st.pid) && st.pid > 1) {
      try {
        process.kill(st.pid, 0);
        return { alive: true, mode: 'listening', pid: st.pid, armed_at: st.armed_at };
      } catch {
        // stale pid
      }
    }
    if (typeof st.busy_until === 'number' && Date.now() < st.busy_until) {
      return { alive: true, mode: 'busy_grace', busy_until: st.busy_until };
    }
    return { alive: false, mode: 'offline' };
  }

  log(message) {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    try {
      this.ensureDirs();
      fs.appendFileSync(this.logFile, line, 'utf8');
      const st = fs.statSync(this.logFile);
      if (st.size > MAX_LOG_BYTES) {
        const buf = fs.readFileSync(this.logFile);
        let tail = buf.subarray(buf.length - KEEP_LOG_BYTES);
        const firstNl = tail.indexOf(0x0a);
        if (firstNl >= 0 && firstNl + 1 < tail.length) {
          tail = tail.subarray(firstNl + 1);
        }
        const tmp = `${this.logFile}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, tail);
        fs.renameSync(tmp, this.logFile);
      }
    } catch {}
    if (!this.quietStdout) {
      try {
        fs.writeSync(1, line);
      } catch {}
    }
  }

  pruneOldAttachments() {
    if (!this.attachmentDir || !fs.existsSync(this.attachmentDir)) return 0;
    const cutoff = Date.now() - this.attachmentRetentionMs;
    let deleted = 0;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && fs.statSync(full).mtimeMs < cutoff) {
            fs.unlinkSync(full);
            deleted++;
          }
        } catch {}
      }
      if (dir !== this.attachmentDir) {
        try {
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {}
      }
    };
    try {
      walk(this.attachmentDir);
    } catch {}
    return deleted;
  }
}
