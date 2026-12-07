// Draws build/icon.png (512x512): coral-to-amber rounded square with two crossing arrows. No dependencies.
const fs = require('fs');
const zlib = require('zlib');
const N = 512;
const px = Buffer.alloc(N * N * 4);
const seg=(x,y,x1,y1,x2,y2)=>{const dx=x2-x1,dy=y2-y1;let t=((x-x1)*dx+(y-y1)*dy)/(dx*dx+dy*dy);t=Math.max(0,Math.min(1,t));return Math.hypot(x-(x1+t*dx),y-(y1+t*dy));};
function cover(x, y) {
  const r = 112;
  const dx = Math.max(Math.abs(x - N / 2) - (N / 2 - r), 0), dy = Math.max(Math.abs(y - N / 2) - (N / 2 - r), 0);
  return Math.max(0, Math.min(1, r + 0.5 - Math.hypot(dx, dy)));
}
// Two arrows passing each other: send and receive.
const W = 21;
const parts = [
  [120,194,392,194],[392,194,330,132],[392,194,330,256],
  [392,318,120,318],[120,318,182,256],[120,318,182,380],
];
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  const a = cover(x, y);
  const t = (x + y) / (2 * N);
  let r = 255 - 10 * t, g = 94 + 110 * t, b = 98 - 40 * t; // coral to amber
  let w = 0;
  for (const p of parts) w = Math.max(w, Math.min(1, W + 0.5 - seg(x, y, ...p)));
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
