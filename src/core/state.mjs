import { expandPath } from './config.mjs';
import { normalizeBindings, normalizeClone } from './clones.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './proc.mjs';
import { recordDailyMetric } from './metrics.mjs';

const MAX_LOG_BYTES = 200 * 1024;
const KEEP_LOG_BYTES = 100 * 1024;

function readQueue(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map(line => {
    try { return JSON.parse(line); } catch { return { content: line }; }
  });
}

function assertSafeAgentId(agentId) {
  const id = String(agentId || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new Error(`unsafe agent_id: ${id}`);
  }
  return id;
}

export class RelayStateStore {
  constructor({ stateDir, attachmentDir, attachmentRetentionDays = 7, quietStdout = false, readOnly = false }) {
    this.stateDir = stateDir;
    this.queueDir = path.join(stateDir, 'queues');
    this.listenerDir = path.join(stateDir, 'listeners');
    this.outboxDir = path.join(stateDir, 'outbox');
    this.daemonFile = path.join(stateDir, 'daemon.json');
    this.dynamicBindingsFile = path.join(stateDir, 'discord-dynamic-bindings.json');
    this.switchDraftsFile = path.join(stateDir, 'switch-drafts.json');
    this.createThreadDraftsFile = path.join(stateDir, 'create-thread-drafts.json');
    this._dynamicBindingsCache = null;
    this.peerFlowFile = path.join(stateDir, 'peer-flow.jsonl');
    this.logFile = path.join(stateDir, 'relay.log');
    this.attachmentDir = attachmentDir;
    this.attachmentRetentionMs = attachmentRetentionDays * 24 * 60 * 60 * 1000;
    this.quietStdout = Boolean(quietStdout);
    this.pendingThreadTurnsFile = path.join(stateDir, 'pending-thread-turns.json');
    this.threadRoutesFile = path.join(stateDir, 'thread-routes.json');
    if (!readOnly) this.ensureDirs();
  }

  ensureDirs() {
    fs.mkdirSync(this.queueDir, { recursive: true });
    fs.mkdirSync(this.listenerDir, { recursive: true });
    fs.mkdirSync(this.outboxDir, { recursive: true });
  }

  _peerFlowRows() {
    let text;
    try { text = fs.readFileSync(this.peerFlowFile, 'utf8'); }
    catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (['ts', 'from', 'to', 'kind', 'thread_id', 'delivered', 'summary']
          .every(key => typeof row?.[key] === 'string') && Number.isFinite(Date.parse(row.ts))) rows.push(row);
      } catch { /* Ignore partial or corrupt records. */ }
    }
    return rows;
  }

  recordPeerFlow({ from = '', to = '', kind = '', thread_id = '', delivered = '', summary = '' }) {
    const chars = Array.from(String(summary).trim().replace(/\s+/g, ' '));
    const row = {
      ts: new Date().toISOString(), from, to, kind, thread_id, delivered,
      summary: chars.length > 120 ? chars.slice(0, 119).join('') + '…' : chars.join(''),
    };
    const file = this.peerFlowFile;
    this._withStateLock(file, () => {
      fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
      const rows = this._peerFlowRows();
      if (rows.length <= 300) return;
      const tmp = file + '.tmp.' + crypto.randomUUID();
      try {
        fs.writeFileSync(tmp, rows.slice(-200).map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    });
  }

  readPeerFlow({ agent, limit = 15, all = false } = {}) {
    const filter = String(agent ?? '').trim().toLowerCase();
    const count = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(25, Math.trunc(limit))) : 15;
    const rows = this._peerFlowRows().filter(row => !filter ||
      row.from.toLowerCase().includes(filter) || row.to.toLowerCase().includes(filter));
    return all ? rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)) : rows.slice(-count);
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

  claimOutboxJobs(limit = Infinity) {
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
        if (claimed.length >= limit) break;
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
    try {
      return fs.readFileSync(qPath, 'utf8').split('\n').filter(l => l.trim()).length;
    } catch (err) {
      if (err.code === 'ENOENT') return 0;
      throw err;
    }
  }

  drain(agentId) {
    return this._claimQueue(this.queuePath(agentId), [], items => items);
  }

  drainBatch(agentId, { busyKeys = new Set(), getThreadKey, getBatchKey, preferHuman = true } = {}) {
    const qPath = this.queuePath(agentId);
    const empty = { items: [], threadKey: '', batchKey: '' };
    const available = item => !busyKeys.has(getThreadKey(item));
    // Renaming a busy-only queue would wake its own fs.watch listener indefinitely.
    try {
      if (!readQueue(qPath).some(available)) return empty;
    } catch (err) {
      if (err.code === 'ENOENT') return empty;
      throw err;
    }

    return this._claimQueue(qPath, empty, items => {
      const target = (preferHuman && items.find(it => it.source_type === 'human' && available(it)))
        || items.find(available);
      const batchKey = target ? getBatchKey(target) : '';
      const claimed = [];
      const remaining = [];
      for (const item of items) {
        (target && getBatchKey(item) === batchKey ? claimed : remaining).push(item);
      }
      // Writers may already have recreated qPath during the split.
      if (remaining.length) {
        fs.appendFileSync(qPath, remaining.map(it => JSON.stringify(it) + '\n').join(''), 'utf8');
      }
      return target ? { items: claimed, threadKey: getThreadKey(target), batchKey } : empty;
    });
  }

  _claimQueue(qPath, empty, claim) {
    const drainingPath = `${qPath}.draining.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`;
    try {
      fs.renameSync(qPath, drainingPath);
    } catch (err) {
      if (err.code === 'ENOENT') return empty;
      throw err;
    }
    let completed = false;
    try {
      const result = claim(readQueue(drainingPath));
      completed = true;
      return result;
    } finally {
      // Keep the snapshot for recovery if reading or re-appending failed.
      if (completed) fs.unlinkSync(drainingPath);
    }
  }

  updateListenerState(agentId, updaterFn) {
    this.ensureDirs();
    return this._withStateLock(this.listenerPath(agentId), () => {
      const next = updaterFn(this.readListenerState(agentId) || {});
      this.writeListenerState(agentId, next);
      return next;
    });
  }

  readSlaRequests() {
    // Atomic rename makes snapshots safe for concurrent readers.
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.stateDir, 'sla-requests.json'), 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.requests)) throw new Error('invalid SLA state');
      return data.requests;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  updateSlaRequests(mutatorFn) {
    const file = path.join(this.stateDir, 'sla-requests.json');
    return this._withStateLock(file, () => {
      const entries = this.readSlaRequests();
      const requests = mutatorFn(entries) ?? entries;
      if (!Array.isArray(requests)) throw new Error('expected SLA request array');
      const tmp = file + '.tmp.' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, requests }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
      return requests;
    });
  }

  recordSlaRequest(entry) {
    const cutoff = Date.now() - 7 * 86400000;
    return this.updateSlaRequests(entries => {
      const previous = entries.find(e => e.id === entry.id);
      const next = previous?.alerted_at ? { ...entry, alerted_at: previous.alerted_at } : entry;
      return entries.filter(e =>
        (e.resolved_at || e.alerted_at || e.expires_at) >= cutoff && e.id !== entry.id &&
        (e.unreported || e.thread_id !== entry.thread_id ||
          e.from_actor !== entry.from_actor || e.to_actor !== entry.to_actor)
      ).concat(next);
    });
  }

  resolveSlaByThread(threadId, now = Date.now()) {
    return this.resolveSla({ threadId, kind: 'reply', now });
  }

  resolveSla({ reqId = '', threadId = '', fromActor = '', toActor = '', kind = '', now = Date.now() }) {
    const targetReqId = String(reqId || '').trim();
    const targetThread = String(threadId || '').trim();
    const matchesEntryThread = entry => !targetThread || entry.thread_id === targetThread ||
      (Boolean(entry.origin_channel_id) && targetThread === 'discord:thread:' + entry.origin_channel_id);
    return this.updateSlaRequests(entries => {
      if (!targetReqId && kind === 'notify') return entries;
      let matchedId = '';
      if (targetReqId) {
        const hit = entries.find(e => e.id === targetReqId && matchesEntryThread(e) &&
          (!fromActor || !toActor || (e.to_actor === fromActor && e.from_actor === toActor)));
        matchedId = hit?.id || '';
      } else if (kind === 'request') {
        if (targetThread && !/^discord:thread:/.test(targetThread)) {
          const exact = entries.filter(e => !e.resolved_at && e.thread_id === targetThread &&
            (!fromActor || !toActor || (e.to_actor === fromActor && e.from_actor === toActor)));
          if (exact.length === 1) matchedId = exact[0].id;
        }
      } else if (targetThread) {
        const exact = entries.filter(e => !e.resolved_at && e.thread_id === targetThread &&
          (fromActor && toActor ? (e.to_actor === fromActor && e.from_actor === toActor) : kind === 'reply'));
        if (exact.length === 1) {
          matchedId = exact[0].id;
        } else if (exact.length === 0 && fromActor && toActor) {
          const sameOrigin = entries.filter(e => !e.resolved_at && e.to_actor === fromActor && e.from_actor === toActor &&
            (!e.created_at || now >= e.created_at) && e.origin_channel_id &&
            targetThread === 'discord:thread:' + e.origin_channel_id);
          if (sameOrigin.length === 1) matchedId = sameOrigin[0].id;
        }
      } else if (fromActor && toActor) {
        const rev = entries.filter(e => !e.resolved_at && e.to_actor === fromActor && e.from_actor === toActor &&
          (!e.created_at || now >= e.created_at));
        if (rev.length === 1) matchedId = rev[0].id;
      }
      if (!matchedId) return entries;
      return entries.filter(e => {
        if (e.id !== matchedId) return true;
        if (!e.unreported || !e.origin_channel_id) return false;
        e.resolved_at ||= now;
        return true;
      });
    });
  }

  claimSlaSurface({ reqId = '', threadId = '', fromActor = '', toActor = '', kind = '', now = Date.now() }) {
    if (kind === 'notify') return null;
    const targetReqId = String(reqId || '').trim();
    const targetThread = String(threadId || '').trim();
    const matchesEntryThread = entry => !targetThread || entry.thread_id === targetThread ||
      (Boolean(entry.origin_channel_id) && targetThread === 'discord:thread:' + entry.origin_channel_id);
    let surface = null;
    this.updateSlaRequests(entries => {
      const matches = entries.filter(e => e.unreported && e.origin_channel_id && !e.surface_claimed_at &&
        e.to_actor === fromActor && e.from_actor === toActor && (!e.created_at || now >= e.created_at));
      let entry = null;
      if (targetReqId) {
        entry = matches.find(e => e.id === targetReqId && matchesEntryThread(e)) || null;
      } else if (kind !== 'reply') {
        if (targetThread && !/^discord:thread:/.test(targetThread)) {
          const exact = matches.filter(e => e.thread_id === targetThread);
          if (exact.length === 1) entry = exact[0];
        }
      } else if (targetThread) {
        const exact = matches.filter(e => e.thread_id === targetThread);
        if (exact.length === 1) {
          entry = exact[0];
        } else if (exact.length === 0) {
          const sameOrigin = matches.filter(e => targetThread === 'discord:thread:' + e.origin_channel_id);
          if (sameOrigin.length === 1) entry = sameOrigin[0];
        }
      } else if (matches.length === 1) {
        entry = matches[0];
      }
      if (!entry) return;
      entry.resolved_at ||= now;
      entry.surface_claimed_at = now;
      surface = { channel_id: entry.origin_channel_id, bot_agent: entry.origin_bot_agent, req_id: entry.id };
    });
    return surface;
  }

  hasSlaUnreported(reqId) {
    return this.readSlaRequests().some(e => e.id === reqId && e.unreported);
  }

  clearSlaUnreported(reqId) {
    return this.updateSlaRequests(entries => entries.filter(e => e.id !== reqId || !e.unreported));
  }

  _withStateLock(file, fn) {
    const lock = file + '.lock';
    const deadline = Date.now() + 5000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let fd;
    while (fd === undefined) {
      try {
        fd = fs.openSync(lock, 'wx', 0o600);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          const stat = fs.statSync(lock);
          const pid = Number.parseInt(fs.readFileSync(lock, 'utf8'), 10);
          if (pid > 1 ? !isPidAlive(pid) : Date.now() - stat.mtimeMs > 1000) {
            if (fs.statSync(lock).ino === stat.ino) fs.unlinkSync(lock);
            continue;
          }
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          throw e;
        }
        if (Date.now() >= deadline) throw new Error('timed out waiting for state lock: ' + lock);
        Atomics.wait(wait, 0, 0, 5);
      }
    }
    try {
      fs.writeFileSync(fd, String(process.pid));
      return fn();
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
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

  removeListenerState(agentId) {
    const sPath = this.listenerPath(agentId);
    if (!fs.existsSync(sPath)) return false;
    try {
      fs.unlinkSync(sPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
  }

  removeQueue(agentId, { force = false } = {}) {
    const qPath = this.queuePath(agentId);
    if (!fs.existsSync(qPath)) return { removed: false, existed: false, pending: 0 };
    const pending = this.peekCount(agentId);
    if (pending > 0 && !force) {
      return { removed: false, existed: true, pending };
    }
    try {
      fs.unlinkSync(qPath);
      return { removed: true, existed: true, pending };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { removed: false, existed: false, pending: 0 };
      throw err;
    }
  }

  recordMetric(key, delta = 1, opts = {}) {
    return recordDailyMetric(this.stateDir, key, delta, opts);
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

  /**
   * Read dynamic Discord Thread bindings from `stateDir/discord-dynamic-bindings.json`
   * using an (inode, mtimeMs, size) cache so running daemons hot-reload changes immediately.
   */
  readDynamicBindings() {
    return this.readClones().filter(b => b.channel_id);
  }

  readClones({ includeArchived = false } = {}) {
    return this._readBindings().filter(c => includeArchived || c.status !== 'archived');
  }

  findCloneByThread(threadId, { runtimeAgent = '' } = {}) {
    return this.readClones().find(c => (!runtimeAgent || c.runtime_agent === runtimeAgent) &&
      (c.thread_id === threadId || (c.channel_id && c.channel_id === threadId))) || null;
  }

  _readBindings() {
    let stat;
    try {
      stat = fs.statSync(this.dynamicBindingsFile);
    } catch {
      this._dynamicBindingsCache = null;
      return [];
    }
    const c = this._dynamicBindingsCache;
    if (c && c.ino === stat.ino && c.mtimeMs === stat.mtimeMs && c.size === stat.size) {
      return c.bindings;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dynamicBindingsFile, 'utf8'));
      const list = Array.isArray(parsed?.bindings)
        ? normalizeBindings(parsed.bindings)
        : [];
      this._dynamicBindingsCache = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, bindings: list };
      return list;
    } catch {
      return c ? c.bindings : [];
    }
  }

  async _updateDynamicBindings(mutator, { timeoutMs = 5000, staleMs = 10_000 } = {}) {
    this.ensureDirs();
    const lockPath = `${this.dynamicBindingsFile}.lock`;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        fs.closeSync(fd);
        fd = null;
        break;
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
          throw new Error(`timed out waiting for dynamic bindings lock: ${lockPath}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }

    try {
      let cur = { version: 1, bindings: [] };
      if (fs.existsSync(this.dynamicBindingsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.dynamicBindingsFile, 'utf8'));
        if (!Array.isArray(parsed?.bindings)) throw new Error('invalid_dynamic_bindings');
        cur.bindings = normalizeBindings(parsed.bindings);
      }
      const result = await mutator(cur);
      if (result === null) return null;
      const archived = cur.bindings.filter(c => c.status === 'archived');
      if (archived.length > 200) {
        const expired = new Set(archived.sort((a, b) => b.updated_at - a.updated_at).slice(200));
        cur.bindings = cur.bindings.filter(c => !expired.has(c));
      }
      const tmp = `${this.dynamicBindingsFile}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.dynamicBindingsFile);
      this._dynamicBindingsCache = null;
      return result;
    } finally {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }

  async upsertDynamicBinding(entry) {
    if (!entry || !entry.channel_id || !entry.agent) {
      throw new Error('dynamic binding requires channel_id and agent');
    }
    return this.upsertClone({ enabled: true, ...entry }, { byChannel: true });
  }

  async upsertClone(record, { byChannel = false, createOnly = false, updateId = '' } = {}) {
    return this._updateDynamicBindings(({ bindings }) => {
      const draft = updateId ? null : normalizeClone(record, bindings);
      const old = bindings.find(c => byChannel
        ? c.channel_id === draft.channel_id && c.status !== 'archived'
        : c.clone_id === (updateId || draft.clone_id));
      if (updateId && !old) throw new Error('unknown_clone:' + updateId);
      if (old && createOnly) throw new Error('clone_exists:' + old.clone_id);
      const next = old ? normalizeClone({
        ...old, ...record,
        runtime_agent: record.runtime_agent || record.agent || old?.runtime_agent,
        updated_at: Date.now(),
      }, bindings) : draft;
      if (updateId && next.clone_id !== updateId) throw new Error('immutable_clone_id');
      const conflict = bindings.some(c => {
        if (c === old) return false;
        if (c.clone_id === next.clone_id) return true;
        if (c.status === 'archived' || next.status === 'archived') return false;
        return (next.channel_id && c.channel_id === next.channel_id) ||
          (c.agent === next.agent && c.thread_id === next.thread_id);
      });
      if (conflict) {
        throw new Error('clone_binding_conflict:' + next.clone_id);
      }
      if (old && (next.status === 'archived' || old.agent !== next.agent || old.thread_id !== next.thread_id)) {
        this._pruneClone(old);
      }
      if (old) bindings[bindings.indexOf(old)] = next;
      else bindings.push(next);
      return next;
    });
  }

  async transitionCloneStatus({ cloneId = '', threadId = '', runtimeAgent = '' }, mutatorFn) {
    const matches = c => c.status !== 'archived' && (!runtimeAgent || runtimeAgent === c.runtime_agent) &&
      (cloneId ? c.clone_id === cloneId : threadId && (c.thread_id === threadId || c.channel_id === threadId));
    if (!this.readClones().some(matches)) return null;
    return this._updateDynamicBindings(({ bindings }) => {
      const index = bindings.findIndex(matches);
      if (index < 0) return null;
      const cur = bindings[index];
      const patch = mutatorFn(cur);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
      const next = normalizeClone({ ...cur, ...patch, updated_at: Date.now() });
      bindings[index] = next;
      return next;
    });
  }

  queueClone(threadId, runtimeAgent) {
    return this.transitionCloneStatus({ threadId, runtimeAgent }, cur =>
      cur.status === 'running' || cur.status === 'queued' ? null : { status: 'queued' });
  }

  async switchCloneRuntime(cloneId, {
    toRuntime,
    mode = 'summary',
    handoffPath = '',
    model = undefined,
    reasoningEffort = undefined,
    orchestratorPlanner = undefined,
    managedHandoff = false,
    preserveSourceSession = false,
  }) {
    if (!['summary', 'fresh'].includes(mode)) throw new Error('invalid_switch_mode:' + mode);
    if (!toRuntime?.trim()) throw new Error('missing_runtime_agent');
    return this._updateDynamicBindings(({ bindings }) => {
      const old = bindings.find(c => c.clone_id === cloneId);
      if (!old) throw new Error('unknown_clone:' + cloneId);
      if (old.status === 'archived') throw new Error('clone_archived:' + cloneId);
      if (old.status === 'running') throw new Error('clone_busy:' + cloneId);
      if (bindings.some(c => c !== old && c.status !== 'archived' &&
          c.agent === toRuntime && c.thread_id === old.thread_id)) {
        throw new Error('clone_binding_conflict:' + cloneId);
      }
      let handoff = '';
      if (mode === 'summary') {
        if (handoffPath.trim()) handoff = path.resolve(expandPath(handoffPath.trim()));
        else if (old.cwd) {
          const candidate = path.resolve(expandPath(old.cwd), 'handoff.md');
          if (fs.existsSync(candidate)) handoff = candidate;
        }
      }
      if (old.handoff_managed && old.handoff_path && old.handoff_path !== handoff) {
        this.cleanupManagedHandoff(old.handoff_path);
      }
      const next = normalizeClone({
        ...old,
        runtime_agent: toRuntime,
        agent: toRuntime,
        model: model !== undefined ? String(model).trim() : '',
        reasoning_effort: reasoningEffort !== undefined ? String(reasoningEffort).trim() : '',
        orchestrator_planner: orchestratorPlanner !== undefined ? String(orchestratorPlanner).trim() : '',
        handoff_path: handoff,
        pending_handoff: Boolean(handoff),
        handoff_managed: Boolean(managedHandoff && handoff),
        handoff_source_runtime: preserveSourceSession ? old.runtime_agent : '',
        handoff_source_model: preserveSourceSession ? (old.model || '') : '',
        handoff_source_effort: preserveSourceSession ? (old.reasoning_effort || '') : '',
        handoff_source_orchestrator_planner: preserveSourceSession ? (old.orchestrator_planner || '') : '',
        pending_switch: null,
        last_error: '',
        status: old.status === 'failed' ? 'waiting' : old.status,
        updated_at: Date.now(),
      });
      if (!preserveSourceSession) this._pruneClone(old);
      this._pruneClone(next);
      bindings[bindings.indexOf(old)] = next;
      return { ...next, previous_runtime: old.runtime_agent, switch_mode: mode };
    });
  }

  managedHandoffsDir() {
    return path.join(this.stateDir, 'handoffs');
  }

  isManagedHandoffPath(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return false;
    const canon = (p) => {
      const resolved = path.resolve(expandPath(p));
      try { return fs.realpathSync(resolved); } catch {}
      try { return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved)); } catch {}
      return resolved;
    };
    const dir = canon(this.managedHandoffsDir());
    const target = canon(raw);
    return target.startsWith(dir + path.sep);
  }

  cleanupManagedHandoff(filePath) {
    if (!this.isManagedHandoffPath(filePath)) return false;
    try {
      fs.unlinkSync(path.resolve(expandPath(String(filePath).trim())));
      return true;
    } catch {
      return false;
    }
  }

  async updateClonePreferences(cloneId, { model, reasoning_effort, orchestrator_planner, clearPending = true } = {}) {
    if (!cloneId) throw new Error('missing_clone_id');
    return this._updateDynamicBindings(({ bindings }) => {
      const old = bindings.find(c => c.clone_id === cloneId);
      if (!old) throw new Error('unknown_clone:' + cloneId);
      if (old.status === 'archived') throw new Error('clone_archived:' + cloneId);
      const next = normalizeClone({
        ...old,
        ...(model !== undefined ? { model: String(model).trim() } : {}),
        ...(reasoning_effort !== undefined ? { reasoning_effort: String(reasoning_effort).trim() } : {}),
        ...(orchestrator_planner !== undefined ? { orchestrator_planner: String(orchestrator_planner).trim() } : {}),
        ...(clearPending ? { pending_switch: null } : {}),
        updated_at: Date.now(),
      });
      bindings[bindings.indexOf(old)] = next;
      return next;
    });
  }

  async setPendingCloneSwitch(cloneId, pendingSwitch) {
    if (!cloneId) throw new Error('missing_clone_id');
    return this._updateDynamicBindings(({ bindings }) => {
      const old = bindings.find(c => c.clone_id === cloneId);
      if (!old) throw new Error('unknown_clone:' + cloneId);
      if (old.status === 'archived') throw new Error('clone_archived:' + cloneId);
      const next = normalizeClone({
        ...old,
        pending_switch: pendingSwitch && typeof pendingSwitch === 'object' ? { ...pendingSwitch } : null,
        updated_at: Date.now(),
      });
      bindings[bindings.indexOf(old)] = next;
      return next;
    });
  }

  async restoreCloneFromFailedHandoff(cloneId) {
    if (!cloneId) throw new Error('missing_clone_id');
    return this._updateDynamicBindings(({ bindings }) => {
      const old = bindings.find(c => c.clone_id === cloneId);
      if (!old) throw new Error('unknown_clone:' + cloneId);
      if (old.status === 'archived') throw new Error('clone_archived:' + cloneId);
      if (old.status === 'running') throw new Error('clone_busy:' + cloneId);
      if (!old.handoff_source_runtime) throw new Error('no_recoverable_handoff:' + cloneId);
      if (old.handoff_managed && old.handoff_path) {
        this.cleanupManagedHandoff(old.handoff_path);
      }
      this._pruneClone(old);
      const next = normalizeClone({
        ...old,
        runtime_agent: old.handoff_source_runtime,
        agent: old.handoff_source_runtime,
        model: old.handoff_source_model || '',
        reasoning_effort: old.handoff_source_effort || '',
        orchestrator_planner: old.handoff_source_orchestrator_planner || '',
        handoff_path: '',
        pending_handoff: false,
        handoff_managed: false,
        handoff_source_runtime: '',
        handoff_source_model: '',
        handoff_source_effort: '',
        handoff_source_orchestrator_planner: '',
        pending_switch: null,
        last_error: '',
        status: 'waiting',
        updated_at: Date.now(),
      });
      bindings[bindings.indexOf(old)] = next;
      return next;
    });
  }

  moveQueuedThreadItems(fromAgent, toAgent, threadId, channelId = '') {
    if (!fromAgent || !toAgent || fromAgent === toAgent) return 0;
    const tid = String(threadId || '').trim();
    const cid = String(channelId || '').trim();
    if (!tid && !cid) return 0;
    const qPath = this.queuePath(fromAgent);
    return this._claimQueue(qPath, 0, (items) => {
      const moved = [];
      const remaining = [];
      for (const item of items) {
        const matches = (tid && item?.thread_id === tid) || (cid && item?.meta?.discord_channel_id === cid);
        (matches ? moved : remaining).push(item);
      }
      if (remaining.length) {
        fs.appendFileSync(qPath, remaining.map((it) => JSON.stringify(it) + '\n').join(''), 'utf8');
      }
      for (const item of moved) {
        this.enqueue(toAgent, item);
      }
      return moved.length;
    });
  }

  updateClone(cloneId, patch) {
    if (!cloneId) throw new Error('missing_clone_id');
    return this.upsertClone(patch, { updateId: cloneId });
  }

  _readDrafts(file, { now = Date.now(), ttlMs = 15 * 60 * 1000 } = {}) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !parsed.drafts || typeof parsed.drafts !== 'object' || Array.isArray(parsed.drafts)) {
        return {};
      }
      const cutoff = now - ttlMs;
      const out = {};
      for (const [id, d] of Object.entries(parsed.drafts)) {
        if (!d || typeof d !== 'object') continue;
        const ts = Number(d.updatedAt || d.createdAt || 0);
        if (ts >= cutoff) out[id] = { ...d };
      }
      return out;
    } catch {
      return {};
    }
  }

  _updateDrafts(file, mutatorFn, { now = Date.now(), ttlMs = 15 * 60 * 1000, maxDrafts = 200 } = {}) {
    this.ensureDirs();
    return this._withStateLock(file, () => {
      let drafts = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed?.version === 1 && parsed.drafts && typeof parsed.drafts === 'object' && !Array.isArray(parsed.drafts)) {
          drafts = { ...parsed.drafts };
        }
      } catch {}
      const cutoff = now - ttlMs;
      for (const [id, d] of Object.entries(drafts)) {
        if (!d || typeof d !== 'object' || Number(d.updatedAt || d.createdAt || 0) < cutoff) {
          delete drafts[id];
        }
      }
      const result = mutatorFn(drafts);
      const entries = Object.entries(drafts).filter(([, d]) => d && typeof d === 'object');
      if (entries.length > maxDrafts) {
        entries.sort((a, b) => Number(a[1].updatedAt || a[1].createdAt || 0) - Number(b[1].updatedAt || b[1].createdAt || 0));
        for (const [oldId] of entries.slice(0, entries.length - maxDrafts)) {
          delete drafts[oldId];
        }
      }
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, drafts }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
      return result;
    });
  }

  readSwitchDrafts(opts = {}) {
    return this._readDrafts(this.switchDraftsFile, opts);
  }

  updateSwitchDrafts(mutatorFn, opts = {}) {
    return this._updateDrafts(this.switchDraftsFile, mutatorFn, opts);
  }

  readCreateThreadDrafts(opts = {}) {
    return this._readDrafts(this.createThreadDraftsFile, opts);
  }

  updateCreateThreadDrafts(mutatorFn, opts = {}) {
    return this._updateDrafts(this.createThreadDraftsFile, mutatorFn, opts);
  }

  _threadRecords(file) {
    try {
      const routes = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!routes || typeof routes !== 'object' || Array.isArray(routes)) throw new Error('invalid_thread_routes');
      return routes;
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }

  readThreadRoute(threadId) {
    const routes = this._threadRecords(this.threadRoutesFile);
    const key = String(threadId).replace(/^discord:thread:/, '');
    return Object.hasOwn(routes, key) ? routes[key] : null;
  }

  clearThreadRoute(threadId) {
    return this._updateThreadRoute(threadId, null);
  }

  claimThreadRoute(threadId, buildRouteFn) {
    if (typeof buildRouteFn !== 'function') throw new Error('missing_thread_route_builder');
    return this._updateThreadRoute(threadId, buildRouteFn);
  }

  readPendingThreadTurn(threadId) {
    const records = this._threadRecords(this.pendingThreadTurnsFile);
    const key = String(threadId).replace(/^discord:thread:/, '');
    return Object.hasOwn(records, key) ? records[key] : null;
  }

  savePendingThreadTurn(threadId, entry) {
    return this._updateThreadRecord(this.pendingThreadTurnsFile, threadId, current => {
      if (!current) return entry;
      if (current.ownerId !== entry.ownerId) throw new Error('pending_thread_owner_changed');
      if ([current, ...(current.more || [])].some(item => item.msgId === entry.msgId)) return current;
      return { ...current, more: [...(current.more || []), entry] };
    });
  }

  takePendingThreadTurn(threadId) {
    return this._updateThreadRecord(this.pendingThreadTurnsFile, threadId, () => null, true);
  }

  clearPendingThreadTurn(threadId) {
    this.takePendingThreadTurn(threadId);
  }

  _updateThreadRoute(threadId, buildRouteFn) {
    return this._updateThreadRecord(this.threadRoutesFile, threadId,
      current => buildRouteFn ? current || buildRouteFn() : null);
  }

  _updateThreadRecord(file, threadId, update, returnPrevious = false) {
    const key = String(threadId || '').replace(/^discord:thread:/, '');
    if (!key) throw new Error('missing_thread_id');
    return this._withStateLock(file, () => {
      const records = this._threadRecords(file);
      const previous = Object.hasOwn(records, key) ? records[key] : null;
      const next = update(previous);
      if (next?.then) throw new Error('thread_route_builder_must_be_synchronous');
      if (next === previous || next?.ok === false) return next;
      if (next) Object.defineProperty(records, key, { value: next, enumerable: true });
      else delete records[key];
      const tmp = file + '.tmp.' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(records) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
      return returnPrevious ? previous : next;
    });
  }

  setThreadDormancy({ threadId, archived = false, locked = false }) {
    return this.transitionCloneStatus({ threadId }, cur => {
      const patch = { dormant: Boolean(archived || locked), thread_archived: Boolean(archived), thread_locked: Boolean(locked) };
      return Object.keys(patch).some(k => cur[k] !== patch[k]) ? patch : null;
    });
  }

  async archiveClone(cloneId) {
    const existing = this.readClones({ includeArchived: true }).find((c) => c.clone_id === cloneId);
    if (existing?.handoff_managed && existing.handoff_path) {
      this.cleanupManagedHandoff(existing.handoff_path);
    }
    if (existing?.channel_id) this.clearThreadRoute(existing.channel_id);
    return this.updateClone(cloneId, { status: 'archived', pending_handoff: false, handoff_path: '', handoff_managed: false, pending_switch: null });
  }

  _pruneClone(c) {
    return [c.thread_id, c.channel_id].filter(Boolean).flatMap(threadId =>
      this.pruneThreadSessions({ threadId, agentIds: [c.agent] }));
  }

  async removeDynamicBindings({ channelId = '', agent = '' } = {}) {
    const cid = String(channelId || '').trim();
    const aid = String(agent || '').trim();
    if (!cid && !aid) return { removed: [], remaining: this.readDynamicBindings() };
    return this._updateDynamicBindings(({ bindings }) => {
      const live = bindings.filter(c => c.channel_id && c.status !== 'archived');
      const removed = live.filter(c => c.channel_id === cid || c.agent === aid);
      const prunedSessions = [...new Set(removed.flatMap(c => this._pruneClone(c)))];
      for (const c of removed) Object.assign(c, { status: 'archived', updated_at: Date.now() });
      return { removed, remaining: live.filter(c => c.status !== 'archived'), prunedSessions };
    });
  }

  /**
   * Remove cached push-runtime `thread_sessions` entries (`discord:thread:<id>` and raw `<id>`)
   * from listener state files when a Discord Thread is archived or deleted.
   */
  pruneThreadSessions({ threadId, agentIds = [] } = {}) {
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const candidateKeys = [`discord:thread:${tid}`, tid];
    const prunedAgents = [];

    let targetAgents = Array.isArray(agentIds) && agentIds.length > 0 ? [...new Set(agentIds.map(String))] : [];
    if (targetAgents.length === 0) {
      try {
        if (fs.existsSync(this.listenerDir)) {
          targetAgents = fs
            .readdirSync(this.listenerDir)
            .filter((f) => f.endsWith('.json') && !f.includes('.tmp.'))
            .map((f) => f.slice(0, -5));
        }
      } catch {}
    }

    for (const agentId of targetAgents) {
      const st = this.readListenerState(agentId);
      if (!st || !st.thread_sessions || typeof st.thread_sessions !== 'object') continue;
      let changed = false;
      const nextThreadSessions = { ...st.thread_sessions };
      for (const key of candidateKeys) {
        if (Object.prototype.hasOwnProperty.call(nextThreadSessions, key)) {
          delete nextThreadSessions[key];
          changed = true;
        }
      }
      if (changed) {
        const next = { ...st, updated_at: Date.now() };
        if (Object.keys(nextThreadSessions).length > 0) {
          next.thread_sessions = nextThreadSessions;
        } else {
          delete next.thread_sessions;
        }
        this.writeListenerState(agentId, next);
        prunedAgents.push(agentId);
      }
    }
    return prunedAgents;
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
