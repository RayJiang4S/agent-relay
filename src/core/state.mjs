import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 200 * 1024;
const KEEP_LOG_BYTES = 100 * 1024;

export class RelayStateStore {
  constructor({ stateDir, attachmentDir, attachmentRetentionDays = 7 }) {
    this.stateDir = stateDir;
    this.queueDir = path.join(stateDir, 'queues');
    this.listenerDir = path.join(stateDir, 'listeners');
    this.logFile = path.join(stateDir, 'relay.log');
    this.attachmentDir = attachmentDir;
    this.attachmentRetentionMs = attachmentRetentionDays * 24 * 60 * 60 * 1000;
    this.ensureDirs();
  }

  ensureDirs() {
    fs.mkdirSync(this.queueDir, { recursive: true });
    fs.mkdirSync(this.listenerDir, { recursive: true });
  }

  queuePath(agentId) {
    return path.join(this.queueDir, `${agentId}.jsonl`);
  }

  listenerPath(agentId) {
    return path.join(this.listenerDir, `${agentId}.json`);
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
    const raw = fs.readFileSync(qPath, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length === 0) return [];
    const tmp = `${qPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, '', 'utf8');
    fs.renameSync(tmp, qPath);
    return lines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { content: line };
      }
    });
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
        fs.writeFileSync(this.logFile, buf.subarray(buf.length - KEEP_LOG_BYTES));
      }
    } catch {}
    try {
      fs.writeSync(1, line);
    } catch {}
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
    };
    try {
      walk(this.attachmentDir);
    } catch {}
    return deleted;
  }
}
