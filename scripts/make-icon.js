// Draws build/icon.png (512x512): indigo rounded square with broadcast arcs. No dependencies.
const fs = require('fs');
const zlib = require('zlib');
const N = 512;
const px = Buffer.alloc(N * N * 4);
const cx = N / 2, cy = N * 0.56;
function cover(x, y) { // rounded square coverage
  const r = 112, m = 0;
  const dx = Math.max(Math.abs(x - N / 2) - (N / 2 - m - r), 0), dy = Math.max(Math.abs(y - N / 2) - (N / 2 - m - r), 0);
  return Math.max(0, Math.min(1, r + 0.5 - Math.hypot(dx, dy)));
}
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  const a = cover(x, y);
  const t = y / N;
  let r = 91 + 30 * t, g = 91 + 20 * t, b = 240 + 8 * t; // indigo gradient
  const d = Math.hypot(x - cx, y - cy);
  const ang = Math.atan2(cy - y, x - cx); // upward arcs
  let w = 0;
  if (d < 34) w = Math.max(w, Math.min(1, 34.5 - d));
  if (ang > Math.PI * 0.2 && ang < Math.PI * 0.8) {
    for (const R of [110, 175, 240]) w = Math.max(w, Math.min(1, 17 + 0.5 - Math.abs(d - R)));
  }
  r = r + (255 - r) * w; g = g + (255 - g) * w; b = b + (255 - b) * w;
  const i = (y * N + x) * 4;
  px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = Math.round(a * 255);
}
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) { raw[y * (N * 4 + 1)] = 0; px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4); }
const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc = (buf) => { let c = -1; for (const b of buf) c = crcT[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
fs.mkdirSync('build', { recursive: true });
fs.writeFileSync('build/icon.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
console.log('build/icon.png written');
