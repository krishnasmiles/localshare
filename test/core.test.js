const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { LocalShareNode } = require('../src/core/node');
const { safeRelPath, safeSegment } = require('../src/core/util');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-test-'));
const dPort = 54000 + Math.floor(Math.random() * 1000);

function makeNode(name, { auto = true } = {}) {
  const saveDir = path.join(tmp, name, 'inbox');
  const node = new LocalShareNode({
    id: crypto.randomBytes(8).toString('hex'), getName: () => name, platform: 'test',
    getSaveDir: () => saveDir, getAutoAccept: () => auto, discoveryPort: dPort, httpPort: 0,
  });
  node.saveDir = saveDir;
  return node;
}

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};
const waitFinal = (node, id) => until(() => {
  const t = node.transfers.get(id);
  return t && ['done', 'declined', 'failed', 'cancelled'].includes(t.status) ? t : null;
}, 30000);
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('path safety', () => {
  assert.equal(safeRelPath('../x'), null);
  assert.equal(safeRelPath('a/../../x'), null);
  assert.deepEqual(safeRelPath('a\\b/c.txt'), ['a', 'b', 'c.txt']);
  assert.equal(safeSegment('con'), '_con');
  assert.equal(safeSegment('a:b?.txt'), 'a_b_.txt');
});

test('discovery, transfer with hash check, folders, decline, cancel', async (t) => {
  const a = makeNode('Alice');
  const b = makeNode('Bob', { auto: false });
  await a.start(); await b.start();
  t.after(() => { a.stop(); b.stop(); });

  const bobSeen = await until(() => a.peers().find((p) => p.name === 'Bob'));
  assert.ok(bobSeen);
  await until(() => b.peers().find((p) => p.name === 'Alice'));

  // files + folder
  const src = path.join(tmp, 'src');
  fs.mkdirSync(path.join(src, 'folder', 'sub'), { recursive: true });
  const big = path.join(src, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(40 * 1024 * 1024));
  fs.writeFileSync(path.join(src, 'folder', 'a.txt'), 'hello');
  fs.writeFileSync(path.join(src, 'folder', 'sub', 'b.txt'), 'world');
  fs.writeFileSync(path.join(src, 'empty.txt'), '');

  b.on('incoming', (r) => b.respond(r.requestId, true));
  const id = await a.sendFiles(bobSeen.id, [big, path.join(src, 'folder'), path.join(src, 'empty.txt')]);
  const done = await waitFinal(a, id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.verified, true);
  const out = path.join(b.saveDir, 'Alice');
  assert.equal(sha(path.join(out, 'big.bin')), sha(big));
  assert.equal(fs.readFileSync(path.join(out, 'folder', 'sub', 'b.txt'), 'utf8'), 'world');
  assert.equal(fs.statSync(path.join(out, 'empty.txt')).size, 0);
  assert.equal(fs.readdirSync(out).some((n) => n.endsWith('.part')), false);

  // same name again -> no overwrite
  const id2 = await a.sendFiles(bobSeen.id, [path.join(src, 'empty.txt')]);
  assert.equal((await waitFinal(a, id2)).status, 'done');
  assert.ok(fs.existsSync(path.join(out, 'empty (1).txt')));

  // decline
  b.removeAllListeners('incoming');
  b.on('incoming', (r) => b.respond(r.requestId, false));
  const id3 = await a.sendFiles(bobSeen.id, [path.join(src, 'folder', 'a.txt')]);
  assert.equal((await waitFinal(a, id3)).status, 'declined');

  // cancel mid-transfer
  b.removeAllListeners('incoming');
  b.on('incoming', (r) => b.respond(r.requestId, true));
  const before = fs.readdirSync(out).length;
  const id4 = await a.sendFiles(bobSeen.id, [big]);
  await until(() => (a.transfers.get(id4).doneBytes > 1024 * 1024));
  a.cancel(id4);
  assert.equal((await waitFinal(a, id4)).status, 'cancelled');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fs.readdirSync(out).filter((n) => n.startsWith('big')).length, 1, 'partial file cleaned up');
  assert.equal(fs.readdirSync(out).length, before);
});

test('malicious file names cannot escape the save folder', async (t) => {
  const b = makeNode('Bob2');
  await b.start();
  t.after(() => b.stop());
  const http = require('http');
  const body = JSON.stringify({ fromId: 'x', fromName: 'Evil', files: [{ rel: '../../evil.txt', size: 1 }] });
  b.on('incoming', (r) => b.respond(r.requestId, true));
  const status = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: b.port, method: 'POST', path: '/ls/request', headers: { 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end(body);
  });
  assert.equal(status, 400);
});

test('chat messages arrive exactly, need no prompt, and are rate limited', async (t) => {
  const a = makeNode('Ann');
  const b = makeNode('Ben', { auto: false });
  await a.start(); await b.start();
  t.after(() => { a.stop(); b.stop(); });
  const ben = await until(() => a.peers().find((p) => p.name === 'Ben'));
  const got = [];
  b.on('message', (m) => got.push(m));
  b.on('incoming', () => assert.fail('a chat message must not trigger an accept prompt'));
  const text = 'héllo\nwörld 😀 ' + 'x'.repeat(3000);
  await a.sendMessage(ben.id, text);
  await until(() => got.length === 1);
  assert.equal(got[0].text, text);
  assert.equal(got[0].fromName, 'Ann');
  assert.equal(got[0].peerId, a.id);
  await assert.rejects(() => a.sendMessage(ben.id, '   '));
  await assert.rejects(() => a.sendMessage(ben.id, 'y'.repeat(4001)));
  await assert.rejects(() => a.sendMessage('nobody', 'hi'), /no longer nearby/);
  let blocked = 0;
  for (let i = 0; i < 70; i++) { try { await a.sendMessage(ben.id, 'spam ' + i); } catch { blocked++; } }
  assert.ok(blocked >= 9, 'rate limit should kick in');
});
