import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Pure Node PNG encoder (no native canvas dependency) to produce a clean offline ICO icon.
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const W = 256, H = 256;
const rgba = Buffer.alloc(W * H * 4);
const setPx = (x, y, r, g, b, a = 255) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
};
const inRoundRect = (x, y, x0, y0, x1, y1, rad) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + rad, Math.min(x, x1 - rad));
  const cy = Math.max(y0 + rad, Math.min(y, y1 - rad));
  return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad;
};

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (inRoundRect(x, y, 10, 10, 245, 245, 42)) {
      const t = y / H;
      setPx(x, y, Math.round(18 + t * 6), Math.round(74 + t * 40), Math.round(118 + t * 46));
    }
  }
}
// White open book left & right pages
for (let y = 64; y < 192; y++) {
  for (let x = 44; x < 212; x++) {
    const mid = 128;
    const isLeft = x < mid && x >= 44;
    const isRight = x >= mid && x <= 212;
    if (!isLeft && !isRight) continue;
    const dx = isLeft ? mid - x : x - mid;
    const topY = 64 + Math.round(dx * 0.22);
    const botY = 184 + Math.round(dx * 0.14);
    if (y >= topY && y <= botY && !(x >= 124 && x <= 132)) setPx(x, y, 255, 255, 255);
  }
}
// Ascending growth bars in blue on pages
for (const [bx, bh] of [[66, 34], [92, 56], [154, 72], [180, 94]]) {
  for (let y = 160 - bh; y < 160; y++) for (let x = bx; x < bx + 14; x++) setPx(x, y, 24, 120, 165);
}

fs.mkdirSync('resources', { recursive: true });
const png = encodePng(W, H, rgba);
fs.writeFileSync(path.join('resources', 'icon.png'), png);

const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0); icoHeader.writeUInt16LE(1, 2); icoHeader.writeUInt16LE(1, 4);
const dirEntry = Buffer.alloc(16);
dirEntry[0] = 0; dirEntry[1] = 0; dirEntry[2] = 0; dirEntry[3] = 0;
dirEntry.writeUInt16LE(1, 4); dirEntry.writeUInt16LE(32, 6);
dirEntry.writeUInt32LE(png.length, 8); dirEntry.writeUInt32LE(22, 12);
fs.writeFileSync(path.join('resources', 'icon.ico'), Buffer.concat([icoHeader, dirEntry, png]));
console.log('Generated resources/icon.png and resources/icon.ico:', png.length, 'bytes PNG');
