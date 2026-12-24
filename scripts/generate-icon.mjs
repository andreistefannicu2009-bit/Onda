import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', 'build');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function roundedRectSdf(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function renderIcon(size) {
  const ss = 2; // 2x supersampling
  const w = size * ss;
  const h = size * ss;
  const hi = new Float32Array(w * h * 4);

  // Bar layout matching Onda's hardware wave mark
  const bars = [
    { x: 0.305, h: 0.25 },
    { x: 0.435, h: 0.50 },
    { x: 0.565, h: 0.36 },
    { x: 0.695, h: 0.21 },
  ];

  for (let y = 0; y < h; y++) {
    const ny = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const nx = (x + 0.5) / w;
      const idx = (y * w + x) * 4;

      // Outer squircle body
      const dOuter = roundedRectSdf(nx, ny, 0.5, 0.5, 0.47, 0.47, 0.22);
      const outerAlpha = clamp01(0.5 - dOuter * w * 0.7);
      if (outerAlpha <= 0) continue;

      // Obsidian chassis background with subtle vertical sheen
      let r = lerp(22, 11, ny);
      let g = lerp(26, 14, ny);
      let b = lerp(34, 20, ny);

      // Soft cobalt radial glow behind the waveform bars
      const distGlow = Math.hypot((nx - 0.5) * 1.15, (ny - 0.52) * 1.15);
      const glow = clamp01(1 - distGlow / 0.42);
      const glowAmt = glow * glow * 0.26;
      r = lerp(r, 43, glowAmt);
      g = lerp(g, 94, glowAmt);
      b = lerp(b, 255, glowAmt);

      // Machined gunmetal rim
      const rimBand = Math.exp(-Math.pow((dOuter + 0.015) / 0.012, 2));
      const rimShade = lerp(0.85, 0.35, ny);
      r = lerp(r, 70 * rimShade + 22, rimBand * 0.72);
      g = lerp(g, 80 * rimShade + 26, rimBand * 0.72);
      b = lerp(b, 98 * rimShade + 34, rimBand * 0.72);

      // Subtle inner top specular hairline
      const topLine =
        Math.exp(-Math.pow((ny - 0.068) / 0.008, 2)) *
        clamp01(1 - Math.abs(nx - 0.5) / 0.34);
      r += topLine * 28;
      g += topLine * 32;
      b += topLine * 42;

      // Four rounded waveform bars in electric cobalt gradient (#2b5eff -> #749bff)
      for (const bar of bars) {
        const dBar = roundedRectSdf(nx, ny, bar.x, 0.50, 0.043, bar.h * 0.5, 0.043);
        const barA = clamp01(0.5 - dBar * w * 0.8);
        if (barA > 0) {
          const gt = clamp01((ny - (0.5 - bar.h * 0.5)) / Math.max(0.01, bar.h));
          const br = lerp(116, 43, gt);
          const bg = lerp(155, 94, gt);
          const bb = lerp(255, 255, gt);
          r = lerp(r, br, barA);
          g = lerp(g, bg, barA);
          b = lerp(b, bb, barA);
        }
      }

      // Small lossless green LED indicator at top-right inside deck face
      const dLed = Math.hypot(nx - 0.755, ny - 0.245) - 0.036;
      const ledGlow = clamp01(1 - Math.max(0, dLed) / 0.08);
      if (ledGlow > 0) {
        r = lerp(r, 56, ledGlow * 0.22);
        g = lerp(g, 201, ledGlow * 0.22);
        b = lerp(b, 133, ledGlow * 0.22);
      }
      const ledA = clamp01(0.5 - dLed * w * 0.85);
      if (ledA > 0) {
        r = lerp(r, 56, ledA);
        g = lerp(g, 212, ledA);
        b = lerp(b, 140, ledA);
      }

      hi[idx] = clamp01(r / 255) * outerAlpha;
      hi[idx + 1] = clamp01(g / 255) * outerAlpha;
      hi[idx + 2] = clamp01(b / 255) * outerAlpha;
      hi[idx + 3] = outerAlpha;
    }
  }

  // Downsample box filter 2x2
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const i = ((y * ss + sy) * w + (x * ss + sx)) * 4;
          pr += hi[i];
          pg += hi[i + 1];
          pb += hi[i + 2];
          pa += hi[i + 3];
        }
      }
      const n = ss * ss;
      pa /= n;
      const oi = (y * size + x) * 4;
      if (pa > 0) {
        out[oi] = Math.round(clamp01(pr / n / pa) * 255);
        out[oi + 1] = Math.round(clamp01(pg / n / pa) * 255);
        out[oi + 2] = Math.round(clamp01(pb / n / pa) * 255);
        out[oi + 3] = Math.round(clamp01(pa) * 255);
      }
    }
  }
  return encodePng(size, size, out);
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  for (let i = 0; i < entries.length; i++) {
    const { size, png } = entries[i];
    const p = i * 16;
    dir[p] = size >= 256 ? 0 : size;
    dir[p + 1] = size >= 256 ? 0 : size;
    dir[p + 2] = 0;
    dir[p + 3] = 0;
    dir.writeUInt16LE(1, p + 4); // planes
    dir.writeUInt16LE(32, p + 6); // bpp
    dir.writeUInt32LE(png.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += png.length;
  }

  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const sizes = [16, 24, 32, 48, 64, 128, 256];
const entries = sizes.map((size) => ({ size, png: renderIcon(size) }));
const icon256 = entries[entries.length - 1].png;
const ico = buildIco(entries);

fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), icon256);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), ico);
console.log(`Generated build/icon.png (${icon256.length} bytes) and build/icon.ico (${ico.length} bytes)`);
