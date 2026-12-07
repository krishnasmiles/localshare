const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Transform, pipeline } = require('stream');
const { Discovery } = require('./discovery');
const { safeSegment, safeRelPath, reserveFile, expandPaths } = require('./util');

const FINAL = new Set(['done', 'declined', 'failed', 'cancelled']);
const PROMPT_TIMEOUT_MS = 60000;
const SESSION_IDLE_MS = 5 * 60000;

// One running LocalShare: it announces itself on the network, lists everyone nearby,
// asks before accepting files, and streams files straight to/from other computers.
class LocalShareNode extends EventEmitter {
  constructor({ id, getName, platform, getSaveDir, getAutoAccept = () => false, discoveryPort, httpPort = 53319 }) {
    super();
    this.id = id;
    this.getName = getName;
    this.platform = platform;
    this.getSaveDir = getSaveDir;
    this.getAutoAccept = getAutoAccept;
    this.httpPort = httpPort;
    this.port = 0;
    this.transfers = new Map(); // id -> internal transfer
    this.sessions = new Map(); // upload token -> receiving session
    this.pending = new Map(); // request id -> { resolve }
    this.discovery = new Discovery({
      id,
      port: discoveryPort,
      getInfo: () => ({ name: this.getName(), platform: this.platform, port: this.port }),
    });
    this.discovery.on('change', () => this.emit('peers', this.peers()));
  }

  peers() { return this.discovery.peers(); }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._route(req, res).catch((err) => this._fail(res, 500, err.message)));
      // Big files take minutes: never time out a transfer that is making progress.
      this.server.requestTimeout = 0;
      this.server.timeout = 0;
      const listen = (port) => {
        this.server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && port !== 0) listen(0);
          else reject(err);
        });
        this.server.listen(port, '0.0.0.0', () => {
          this.port = this.server.address().port;
          this.discovery.start();
          this.sweeper = setInterval(() => this._sweepSessions(), 15000);
          resolve(this.port);
        });
      };
      listen(this.httpPort);
    });
  }

  stop() {
    clearInterval(this.sweeper);
    this.discovery.stop();
    for (const t of this.transfers.values()) if (!FINAL.has(t.status)) this.cancel(t.id);
    try { this.server.close(); this.server.closeAllConnections?.(); } catch { /* not running */ }
  }

  announceNow() { this.discovery.announceNow(); }

  // ---------------------------------------------------------------- snapshots
  _snapshot(t) {
    return {
      id: t.id, kind: t.kind || 'files', direction: t.direction, peerId: t.peerId, peerName: t.peerName,
      count: t.count, totalSize: t.totalSize, doneBytes: t.doneBytes, status: t.status,
      verified: t.verified, error: t.error, names: t.names, savedDir: t.savedDir,
      firstPath: t.firstPath, startedAt: t.startedAt, endedAt: t.endedAt,
    };
  }

  _update(t, { force = false } = {}) {
    const now = Date.now();
    const isFinal = FINAL.has(t.status);
    if (isFinal && !t.endedAt) t.endedAt = now;
    if (!force && !isFinal && t._lastEmit && now - t._lastEmit < 100) return;
    t._lastEmit = now;
    const snap = this._snapshot(t);
    this.emit('transfer', snap);
    if (isFinal && !t._announcedFinal) {
      t._announcedFinal = true;
      this.emit('finished', snap);
    }
  }

  _newTransfer(fields) {
    const t = {
      id: crypto.randomBytes(8).toString('hex'), doneBytes: 0, verified: null, error: null,
      savedDir: null, firstPath: null, startedAt: Date.now(), endedAt: null, ...fields,
    };
    this.transfers.set(t.id, t);
    return t;
  }

  // ---------------------------------------------------------------- http routing
  _fail(res, code, message) {
    if (res.headersSent || res.writableEnded) { try { res.destroy(); } catch { /* gone */ } return; }
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: message }));
  }

  async _route(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean); // ['ls', ...]
    if (parts[0] !== 'ls') return this._fail(res, 404, 'not found');
    if (req.method === 'GET' && parts[1] === 'ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ app: 'localshare', id: this.id }));
    }
    if (req.method === 'POST' && parts[1] === 'request') return this._handleRequest(req, res);
    if (req.method === 'PUT' && parts[1] === 'upload') return this._handleUpload(req, res, parts[2], Number(parts[3]));
    if (req.method === 'POST' && parts[1] === 'text') return this._handleText(req, res);
    if (req.method === 'POST' && parts[1] === 'cancel') return this._handleRemoteCancel(req, res, parts[2]);
    return this._fail(res, 404, 'not found');
  }

  _readJson(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
      req.on('error', reject);
    });
  }

  // ---------------------------------------------------------------- receiving
  async _handleRequest(req, res) {
    let body;
    try { body = await this._readJson(req, 8 * 1024 * 1024); } catch (e) { return this._fail(res, 400, e.message); }
    const list = Array.isArray(body.files) ? body.files : [];
    if (!list.length || list.length > 20000) return this._fail(res, 400, 'bad file list');

    const files = [];
    let total = 0;
    for (const f of list) {
      const parts = safeRelPath(f && f.rel);
      if (!parts || !Number.isFinite(f.size) || f.size < 0 || !Number.isInteger(f.size)) return this._fail(res, 400, 'bad file entry');
      files.push({ parts, rel: parts.join('/'), size: f.size, state: 'pending' });
      total += f.size;
    }

    const ip = req.socket.remoteAddress;
    const waiting = [...this.pending.values()].filter((p) => p.ip === ip).length;
    if (waiting >= 3) return this._fail(res, 429, 'too many requests');

    const fromName = String(body.fromName ?? '').trim().slice(0, 40) || 'Unknown';
    const t = this._newTransfer({
      direction: 'recv', peerId: String(body.fromId ?? ''), peerName: fromName, count: files.length,
      totalSize: total, status: 'prompt', names: files.slice(0, 5).map((f) => f.rel),
    });

    const accepted = this.getAutoAccept() ? true : await new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), PROMPT_TIMEOUT_MS);
      const finish = (answer) => {
        clearTimeout(timer);
        if (this.pending.delete(t.id)) resolve(answer);
      };
      this.pending.set(t.id, { ip, resolve: finish });
      res.on('close', () => { if (!res.writableEnded && this.pending.has(t.id)) { finish(false); this.emit('incoming-cancelled', t.id); } });
      this.emit('incoming', { requestId: t.id, fromName, count: files.length, totalSize: total, names: t.names, address: ip });
    });

    if (!accepted) {
      t.status = 'declined';
      this._update(t, { force: true });
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: false }));
      }
      return;
    }

    const token = crypto.randomBytes(16).toString('hex');
    const baseDir = path.join(this.getSaveDir(), safeSegment(fromName, 'Unknown'));
    t.status = 'receiving';
    t.savedDir = baseDir;
    this.sessions.set(token, { token, t, files, baseDir, done: 0, doneBytes: 0, activeReq: null, last: Date.now() });
    this._update(t, { force: true });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: true, token }));
  }

  // Clipboard text from another person. Always asks first, even with auto-accept on,
  // so a stranger can never silently overwrite what you have copied.
  async _handleText(req, res) {
    let body;
    try { body = await this._readJson(req, 1.2 * 1024 * 1024); } catch (e) { return this._fail(res, 400, e.message); }
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text || text.length > 1000000) return this._fail(res, 400, 'bad text');
    const ip = req.socket.remoteAddress;
    if ([...this.pending.values()].filter((p) => p.ip === ip).length >= 3) return this._fail(res, 429, 'too many requests');
    const fromName = String(body.fromName ?? '').trim().slice(0, 40) || 'Unknown';
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 200);
    const t = this._newTransfer({
      direction: 'recv', kind: 'text', peerId: String(body.fromId ?? ''), peerName: fromName, count: 1,
      totalSize: Buffer.byteLength(text), status: 'prompt', names: [preview.slice(0, 60)],
    });
    const accepted = await new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), PROMPT_TIMEOUT_MS);
      const finish = (answer) => { clearTimeout(timer); if (this.pending.delete(t.id)) resolve(answer); };
      this.pending.set(t.id, { ip, resolve: finish });
      res.on('close', () => { if (!res.writableEnded && this.pending.has(t.id)) { finish(false); this.emit('incoming-cancelled', t.id); } });
      this.emit('incoming', { requestId: t.id, kind: 'text', fromName, count: 1, totalSize: t.totalSize, names: [preview], address: ip });
    });
    t.status = accepted ? 'done' : 'declined';
    t.doneBytes = accepted ? t.totalSize : 0;
    if (accepted) this.emit('text-received', { fromName, text });
    this._update(t, { force: true });
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted }));
    }
  }

  async sendText(peerId, text) {
    const peer = this.discovery.peerMap.get(peerId);
    if (!peer) throw new Error('That person is no longer nearby.');
    if (Buffer.byteLength(text) > 1000000) throw new Error('That text is too long to send as a clipboard. Save it as a file instead.');
    const t = this._newTransfer({
      direction: 'send', kind: 'text', peerId, peerName: peer.name, count: 1, totalSize: Buffer.byteLength(text),
      status: 'waiting', names: [text.replace(/\s+/g, ' ').trim().slice(0, 60)],
    });
    this._update(t, { force: true });
    this._post(peer, '/ls/text', { fromId: this.id, fromName: this.getName(), text }, t).then((r) => {
      if (t.cancelled) return;
      t.status = r.status === 200 && r.body.accepted ? 'done' : 'declined';
      t.doneBytes = t.status === 'done' ? t.totalSize : 0;
      this._update(t, { force: true });
    }).catch((err) => {
      if (FINAL.has(t.status)) return;
      t.status = 'failed'; t.error = err.message; this._update(t, { force: true });
    });
    return t.id;
  }

  respond(requestId, accept) {
    const p = this.pending.get(requestId);
    if (p) p.resolve(Boolean(accept));
  }

  async _handleUpload(req, res, token, index) {
    const s = this.sessions.get(token);
    if (!s) return this._fail(res, 404, 'unknown transfer');
    const f = s.files[index];
    if (!f || f.state !== 'pending') return this._fail(res, 409, 'file not expected');
    f.state = 'active';
    s.activeReq = req;
    s.last = Date.now();

    const dir = path.join(s.baseDir, ...f.parts.slice(0, -1));
    const name = f.parts[f.parts.length - 1];
    let target;
    try { target = await reserveFile(dir, name); } catch (e) { f.state = 'pending'; return this._fail(res, 500, e.message); }
    const temp = `${target}.part`;
    const cleanup = () => { fs.promises.unlink(temp).catch(() => {}); fs.promises.unlink(target).catch(() => {}); };

    const hash = crypto.createHash('sha256');
    let received = 0;
    const meter = new Transform({
      transform: (chunk, enc, cb) => {
        hash.update(chunk);
        received += chunk.length;
        s.t.doneBytes = s.doneBytes + received;
        s.last = Date.now();
        this._update(s.t);
        cb(null, chunk);
      },
    });

    pipeline(req, meter, fs.createWriteStream(temp), async (err) => {
      s.activeReq = null;
      if (err || !req.complete) {
        cleanup();
        f.state = 'failed';
        if (!s.cancelled && !FINAL.has(s.t.status)) { s.t.status = 'failed'; s.t.error = 'The connection dropped before the file finished.'; this._update(s.t, { force: true }); }
        this.sessions.delete(token);
        return this._fail(res, 500, 'interrupted');
      }
      const digest = hash.digest('hex');
      const claimed = String(req.trailers['x-sha256'] || '');
      if (received !== f.size || (claimed && claimed !== digest)) {
        cleanup();
        f.state = 'failed';
        s.t.status = 'failed';
        s.t.error = 'A file arrived damaged and was discarded. Try sending it again.';
        this._update(s.t, { force: true });
        this.sessions.delete(token);
        return this._fail(res, 422, 'damaged');
      }
      try { await fs.promises.rename(temp, target); } catch (e) { cleanup(); return this._fail(res, 500, e.message); }
      f.state = 'done';
      f.verified = Boolean(claimed);
      s.done += 1;
      s.doneBytes += f.size;
      if (!s.t.firstPath) s.t.firstPath = target;
      if (s.done === s.files.length) {
        s.t.status = 'done';
        s.t.doneBytes = s.t.totalSize;
        s.t.verified = s.files.every((x) => x.verified);
        this.sessions.delete(token);
      }
      this._update(s.t, { force: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bytes: received, sha256: digest }));
    });
  }

  async _handleRemoteCancel(req, res, token) {
    const s = this.sessions.get(token);
    if (s) this._cancelSession(s, 'The sender cancelled.');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  }

  _cancelSession(s, reason) {
    s.cancelled = true;
    this.sessions.delete(s.token);
    if (s.activeReq) { try { s.activeReq.destroy(); } catch { /* gone */ } }
    s.t.status = 'cancelled';
    s.t.error = reason;
    this._update(s.t, { force: true });
  }

  _sweepSessions() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (now - s.last > SESSION_IDLE_MS) this._cancelSession(s, 'Timed out waiting for the sender.');
    }
  }

  // ---------------------------------------------------------------- sending
  async sendFiles(peerId, paths) {
    const peer = this.discovery.peerMap.get(peerId);
    if (!peer) throw new Error('That person is no longer nearby.');
    const entries = await expandPaths(paths);
    if (!entries.length) throw new Error('There was nothing to send (empty folder?).');
    const t = this._newTransfer({
      direction: 'send', peerId, peerName: peer.name, count: entries.length,
      totalSize: entries.reduce((n, e) => n + e.size, 0), status: 'waiting',
      names: entries.slice(0, 5).map((e) => e.rel),
    });
    this._update(t, { force: true });
    this._runSend(t, { ...peer }, entries).catch((err) => {
      if (!FINAL.has(t.status)) { t.status = 'failed'; t.error = err.message; this._update(t, { force: true }); }
    });
    return t.id;
  }

  _post(peer, pathName, payload, t) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload));
      const req = http.request({
        host: peer.address, port: peer.port, method: 'POST', path: pathName, agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }); }
          catch { reject(new Error('Unexpected reply from the other computer.')); }
        });
      });
      if (t) t.activeReq = req;
      req.setTimeout(PROMPT_TIMEOUT_MS + 15000, () => req.destroy(new Error('The other person did not answer in time.')));
      req.on('error', reject);
      req.end(data);
    });
  }

  async _runSend(t, peer, entries) {
    const asked = await this._post(peer, '/ls/request', {
      fromId: this.id,
      fromName: this.getName(),
      files: entries.map((e) => ({ rel: e.rel, size: e.size })),
    }, t).catch((err) => {
      if (t.cancelled) return null;
      throw new Error(err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ETIMEDOUT'
        ? `Could not reach ${peer.name}. Check you are on the same Wi-Fi.` : err.message);
    });
    if (t.cancelled || !asked) return;
    if (asked.status !== 200 || !asked.body.accepted) {
      t.status = 'declined';
      return this._update(t, { force: true });
    }
    t.token = asked.body.token;
    t.status = 'sending';
    this._update(t, { force: true });

    let base = 0;
    let allVerified = true;
    for (let i = 0; i < entries.length; i++) {
      if (t.cancelled) return;
      const reply = await this._uploadOne(t, peer, entries[i], i, base);
      if (t.cancelled) return;
      allVerified = allVerified && reply.sha256Ok;
      base += entries[i].size;
    }
    t.status = 'done';
    t.doneBytes = t.totalSize;
    t.verified = allVerified;
    this._update(t, { force: true });
  }

  _uploadOne(t, peer, entry, index, base) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const req = http.request({
        host: peer.address, port: peer.port, method: 'PUT', path: `/ls/upload/${t.token}/${index}`, agent: false,
        headers: { 'Transfer-Encoding': 'chunked', Trailer: 'X-Sha256', 'Content-Type': 'application/octet-stream' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* keep {} */ }
          if (res.statusCode === 200 && body.ok) return resolve({ sha256Ok: body.sha256 === hash.digest('hex') && body.bytes === entry.size });
          reject(new Error(res.statusCode === 422 ? `${entry.rel} arrived damaged. Please try again.` : `${peer.name} could not receive ${entry.rel}.`));
        });
      });
      t.activeReq = req;
      req.on('error', (err) => reject(new Error(t.cancelled ? 'cancelled' : `Lost the connection to ${peer.name}.`)));

      const rs = fs.createReadStream(entry.abs);
      let sent = 0;
      rs.on('data', (chunk) => {
        hash.update(chunk);
        sent += chunk.length;
        t.doneBytes = base + sent;
        this._update(t);
        if (!req.write(chunk)) { rs.pause(); req.once('drain', () => rs.resume()); }
      });
      rs.on('end', () => {
        // Send a fingerprint of the file after the last byte so the receiver can prove the copy is exact.
        const copy = hash.copy();
        req.addTrailers({ 'X-Sha256': copy.digest('hex') });
        req.end();
      });
      rs.on('error', (err) => req.destroy(err));
    }).catch((err) => {
      if (!t.cancelled && !FINAL.has(t.status)) {
        t.status = 'failed';
        t.error = err.message;
        this._update(t, { force: true });
      }
      throw err;
    });
  }

  // ---------------------------------------------------------------- cancel
  cancel(transferId) {
    const t = this.transfers.get(transferId);
    if (!t || FINAL.has(t.status)) return;
    if (t.direction === 'send') {
      t.cancelled = true;
      const peer = this.discovery.peerMap.get(t.peerId);
      if (t.token && peer) this._post(peer, `/ls/cancel/${t.token}`, {}).catch(() => {});
      if (t.activeReq) { try { t.activeReq.destroy(); } catch { /* gone */ } }
      t.status = 'cancelled';
      this._update(t, { force: true });
    } else {
      const s = [...this.sessions.values()].find((x) => x.t === t);
      if (s) this._cancelSession(s, 'You cancelled.');
    }
  }
}

module.exports = { LocalShareNode };
