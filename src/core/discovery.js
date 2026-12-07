const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');

const GROUP = '239.255.42.99';
const DISCOVERY_PORT = 53318;

// Finds other LocalShare apps on the same Wi-Fi/LAN with no setup: every app shouts a tiny
// "I'm here" note a few seconds apart (multicast + subnet broadcast) and listens for the
// same from everyone else. A person who stops shouting drops off the list.
class Discovery extends EventEmitter {
  constructor({ id, getInfo, port = DISCOVERY_PORT, announceMs = 3000, expireMs = 10000 }) {
    super();
    this.id = id;
    this.getInfo = getInfo;
    this.port = port;
    this.announceMs = announceMs;
    this.expireMs = expireMs;
    this.peerMap = new Map();
    this.senders = new Map(); // interface address -> { socket, broadcast }
    this.joined = new Set();
    this.timers = [];
    this.recv = null;
  }

  start() {
    this.recv = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.recv.on('error', () => {});
    this.recv.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    this.recv.bind(this.port, '0.0.0.0', () => {
      this._refreshInterfaces();
      this.announceNow();
    });
    this.timers.push(setInterval(() => this.announceNow(), this.announceMs));
    this.timers.push(setInterval(() => this._refreshInterfaces(), 15000));
    this.timers.push(setInterval(() => this._sweep(), 2000));
  }

  stop() {
    this._send({ bye: true });
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    setTimeout(() => {
      for (const { socket } of this.senders.values()) { try { socket.close(); } catch { /* already closed */ } }
      this.senders.clear();
      try { this.recv && this.recv.close(); } catch { /* already closed */ }
    }, 100);
  }

  peers() {
    return [...this.peerMap.values()].map(({ id, name, platform, port, address }) => ({ id, name, platform, port, address }));
  }

  announceNow() {
    this._send({});
  }

  _send(extra) {
    const info = this.getInfo();
    const buf = Buffer.from(JSON.stringify({ app: 'localshare', v: 1, id: this.id, name: info.name, platform: info.platform, port: info.port, ...extra }));
    for (const { socket, broadcast } of this.senders.values()) {
      socket.send(buf, this.port, GROUP, () => {});
      socket.send(buf, this.port, broadcast, () => {});
    }
  }

  _interfaces() {
    const list = [];
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || a.address.startsWith('169.254.')) continue;
        const ip = a.address.split('.').map(Number);
        const mask = a.netmask.split('.').map(Number);
        const broadcast = ip.map((b, i) => (b | (~mask[i] & 255))).join('.');
        list.push({ address: a.address, broadcast });
      }
    }
    return list;
  }

  _refreshInterfaces() {
    const current = this._interfaces();
    const seen = new Set(current.map((i) => i.address));
    for (const [address, { socket }] of this.senders) {
      if (!seen.has(address)) {
        try { socket.close(); } catch { /* already closed */ }
        this.senders.delete(address);
        this.joined.delete(address);
      }
    }
    for (const { address, broadcast } of current) {
      if (!this.joined.has(address)) {
        try { this.recv.addMembership(GROUP, address); } catch { /* may already be a member */ }
        this.joined.add(address);
      }
      if (!this.senders.has(address)) {
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        socket.on('error', () => {});
        const entry = { socket, broadcast };
        this.senders.set(address, entry);
        socket.bind(0, address, () => {
          try {
            socket.setBroadcast(true);
            socket.setMulticastInterface(address);
            socket.setMulticastTTL(1);
          } catch { /* interface vanished */ }
        });
      }
    }
  }

  _onMessage(buf, rinfo) {
    if (buf.length > 2048) return;
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!msg || msg.app !== 'localshare' || msg.v !== 1 || typeof msg.id !== 'string' || msg.id === this.id) return;
    if (msg.bye) {
      if (this.peerMap.delete(msg.id)) this.emit('change');
      return;
    }
    if (!Number.isInteger(msg.port) || msg.port < 1 || msg.port > 65535) return;
    const peer = {
      id: msg.id,
      name: String(msg.name ?? '').slice(0, 40) || 'Unknown',
      platform: String(msg.platform ?? '').slice(0, 20),
      port: msg.port,
      address: rinfo.address,
      lastSeen: Date.now(),
    };
    const old = this.peerMap.get(msg.id);
    this.peerMap.set(msg.id, peer);
    if (!old || old.name !== peer.name || old.port !== peer.port || old.address !== peer.address) this.emit('change');
  }

  _sweep() {
    const now = Date.now();
    let changed = false;
    for (const [id, p] of this.peerMap) {
      if (now - p.lastSeen > this.expireMs) { this.peerMap.delete(id); changed = true; }
    }
    if (changed) this.emit('change');
  }
}

module.exports = { Discovery, DISCOVERY_PORT };
