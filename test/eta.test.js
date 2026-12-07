const test = require('node:test');
const assert = require('node:assert/strict');
const Eta = require('../src/renderer/eta');

test('ETA follows real speed', () => {
  const MB = 1048576;
  assert.equal(Eta.describe('a', 0, 100 * MB, 0), 'Calculating time left…');
  const s = Eta.describe('a', 10 * MB, 100 * MB, 1000); // 10 MB/s, 90 MB left
  assert.equal(s, '10.0 MB/s · 9s left');
  assert.equal(Eta.describe('a', 20 * MB, 100 * MB, 2000), '10.0 MB/s · 8s left');
});
test('duration formats', () => {
  assert.equal(Eta.fmtDuration(59.2), '1m 00s');
  assert.equal(Eta.fmtDuration(80), '1m 20s');
  assert.equal(Eta.fmtDuration(3700), '1h 01m');
});
