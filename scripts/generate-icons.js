// scripts/generate-icons.js — generates icons/icon-192.png and icon-512.png
// Pure Node (no native deps). Run: npm run icons
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePNG(width, height, pixelFn) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    raw[pos++] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y);
      raw[pos++] = r;
      raw[pos++] = g;
      raw[pos++] = b;
      raw[pos++] = a;
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function insideRoundedRect(x0, y0, w, h, r, px, py) {
  if (px < x0 || px > x0 + w || py < y0 || py > y0 + h) return false;
  const cx = px < x0 + r ? x0 + r : px > x0 + w - r ? x0 + w - r : px;
  const cy = py < y0 + r ? y0 + r : py > y0 + h - r ? y0 + h - r : py;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

function makeIcon(size) {
  const s = size;
  const corner = s * 0.22;

  // Cloud made of circles + base rect
  const cx = s * 0.5;
  const cy = s * 0.65;
  const clouds = [
    { x: cx - s * 0.18, y: cy, r: s * 0.11 },
    { x: cx - s * 0.05, y: cy - s * 0.07, r: s * 0.14 },
    { x: cx + s * 0.11, y: cy - s * 0.02, r: s * 0.12 },
    { x: cx + s * 0.20, y: cy + s * 0.05, r: s * 0.08 },
  ];
  const cloudBase = { x0: cx - s * 0.18, x1: cx + s * 0.20, y0: cy, y1: cy + s * 0.11 };

  // 4-point sparkle
  const sx = s * 0.72;
  const sy = s * 0.30;
  const sr = s * 0.11;

  return makePNG(s, s, (x, y) => {
    if (!insideRoundedRect(0, 0, s, s, corner, x, y)) return [0, 0, 0, 0];

    // Sparkle (concave star)
    const dx = Math.abs(x - sx);
    const dy = Math.abs(y - sy);
    if (Math.pow(dx, 0.5) + Math.pow(dy, 0.5) <= Math.pow(sr, 0.5)) {
      return [255, 215, 107, 255];
    }

    // Cloud
    const inCloud =
      clouds.some((c) => (x - c.x) ** 2 + (y - c.y) ** 2 <= c.r ** 2) ||
      (x >= cloudBase.x0 && x <= cloudBase.x1 && y >= cloudBase.y0 && y <= cloudBase.y1);
    if (inCloud) return [255, 255, 255, 240];

    // Gradient background
    const t = (x + y) / (s * 2);
    const cr = Math.round(92 + (142 - 92) * t);
    const cg = Math.round(176 + (211 - 176) * t);
    const cb = Math.round(247 + (255 - 247) * t);
    return [cr, cg, cb, 255];
  });
}

const outDir = path.join(process.cwd(), "icons");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "icon-192.png"), makeIcon(192));
fs.writeFileSync(path.join(outDir, "icon-512.png"), makeIcon(512));
console.log("Wrote icons/icon-192.png and icons/icon-512.png");
