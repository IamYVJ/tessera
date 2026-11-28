// Generates PNG icons from scratch (no deps) using Node's built-in zlib.
// Draws the Tessera mark: a 2x2 grid of rounded tiles (Clay and Saffron over
// Jade and Bone) on the page-coloured backdrop with a soft glow, each tile
// carrying its glyph, plus a short lilac hairline for the Lamp accent.
// Mirrors icons/icon.svg; CHANGE ONE, CHANGE BOTH. Run:
//   npm run icons
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

// Straight from css/styles.css: --bg, --bg-glow, --c0..--c4, --i0..--i4, --accent.
const BG = [0x0F, 0x10, 0x13];
const GLOW = [0x1B, 0x1B, 0x22];
const ACCENT = [0xB9, 0xA4, 0xF5];
const TILES = [
  { cx: 186, cy: 186, fill: [0xD9, 0x65, 0x4A], ink: [0xFF, 0xF3, 0xEC], glyph: 'triangle' },
  { cx: 326, cy: 186, fill: [0xE8, 0xB4, 0x3C], ink: [0x2A, 0x1D, 0x02], glyph: 'circle' },
  { cx: 186, cy: 326, fill: [0x1F, 0x7A, 0x5E], ink: [0xEF, 0xFF, 0xF8], glyph: 'diamond' },
  { cx: 326, cy: 326, fill: [0xEC, 0xE5, 0xD6], ink: [0x2B, 0x26, 0x20], glyph: 'ring' },
];
const TILE_HALF = 62;   // tiles are 124 design units square
const TILE_R = 28;
const GLYPH_SCALE = 6.2; // glyph space is 20x20, mapped onto the 124-unit tile

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Coverage in [0,1] for a distance crossing an edge, anti-aliased over +-aa. */
function edgeCoverage(dist, edge, aa) { return 1 - smoothstep(edge - aa, edge + aa, dist); }

/** Blend `src` over the running colour by `cov`, in place on a 3-tuple. */
function over(rgb, src, cov) {
  if (cov <= 0) return;
  rgb[0] = rgb[0] * (1 - cov) + src[0] * cov;
  rgb[1] = rgb[1] * (1 - cov) + src[1] * cov;
  rgb[2] = rgb[2] * (1 - cov) + src[2] * cov;
}

/** Signed distance to a rounded rectangle centred on (cx, cy), half-size h, corner radius r. */
function roundedRectDist(px, py, cx, cy, h, r) {
  const qx = Math.max(Math.abs(px - cx) - (h - r), 0);
  const qy = Math.max(Math.abs(py - cy) - (h - r), 0);
  return Math.hypot(qx, qy) - r;
}

// Signed distances in the 20x20 glyph space (negative inside). They match the
// SVG shapes in icons/icon.svg and in js/tiles.js.
function glyphDist(kind, gx, gy) {
  const dx = gx - 10, dy = gy - 10;
  switch (kind) {
    case 'circle': return Math.hypot(dx, dy) - 4.5;
    case 'diamond': return (Math.abs(dx) + Math.abs(dy) - 6.5) / Math.SQRT2;
    case 'ring': return Math.abs(Math.max(Math.abs(dx), Math.abs(dy)) - 4.5) - 1.1;
    case 'triangle': {
      // M10 4 L16 15 H4 Z, as the max of three half-plane distances.
      const pts = [[10, 4], [16, 15], [4, 15]];
      let d = -Infinity;
      for (let i = 0; i < 3; i++) {
        const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % 3];
        const ex = x2 - x1, ey = y2 - y1;
        const len = Math.hypot(ex, ey);
        // Outward normal for a clockwise (in y-down space) polygon.
        d = Math.max(d, ((gx - x1) * ey - (gy - y1) * ex) / len);
      }
      return d;
    }
    default: return 1;
  }
}

function drawIcon(size, scale = 1) {
  const u = size / 512;              // design units -> pixels
  const aa = u * 1.4;
  const cx = size / 2, cy = size / 2;
  const buf = Buffer.alloc(size * size * 4);

  // Everything is laid out on the 512 design grid, then scaled about the
  // centre (scale < 1 shrinks the content into a maskable safe area while the
  // backdrop stays full bleed).
  const k = u * scale;
  const at = (v) => cx + (v - 256) * k;
  const half = TILE_HALF * k;
  const r = TILE_R * k;
  const gs = GLYPH_SCALE * k;        // pixels per glyph unit

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;

      // Backdrop: a soft glow from the top edge fading into the page colour.
      const glow = 1 - smoothstep(0, size * 0.75, Math.hypot(px - cx, py) * 0.9);
      const rgb = [
        BG[0] * (1 - glow) + GLOW[0] * glow,
        BG[1] * (1 - glow) + GLOW[1] * glow,
        BG[2] * (1 - glow) + GLOW[2] * glow,
      ];

      for (const t of TILES) {
        const tx = at(t.cx), ty = at(t.cy);
        const d = roundedRectDist(px, py, tx, ty, half, r);
        if (d > aa) continue;
        over(rgb, t.fill, edgeCoverage(d, 0, aa));
        // Glyph, in glyph space (20 units across the tile).
        const gx = (px - tx) / gs + 10, gy = (py - ty) / gs + 10;
        const gd = glyphDist(t.glyph, gx, gy);
        over(rgb, t.ink, edgeCoverage(gd * gs, 0, aa));
      }

      // The Lamp-accent hairline: x 196..316, y 414..420, fully rounded.
      const hx = Math.max(Math.abs(px - at(256)) - (60 - 3) * k, 0);
      const hy = Math.abs(py - at(417));
      over(rgb, ACCENT, edgeCoverage(Math.hypot(hx, hy) - 3 * k, 0, aa));

      const i = (y * size + x) * 4;
      buf[i] = Math.round(rgb[0]);
      buf[i + 1] = Math.round(rgb[1]);
      buf[i + 2] = Math.round(rgb[2]);
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(rgba, size) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type RGBA
  // rest 0 (compression, filter, interlace)

  // Filter each scanline with filter type 0.
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });
const targets = [
  { name: 'icon-192.png', size: 192, scale: 1 },
  { name: 'icon-512.png', size: 512, scale: 1 },
  { name: 'icon-maskable.png', size: 512, scale: 0.7 }, // shrink for safe area
];
for (const t of targets) {
  const png = encodePNG(drawIcon(t.size, t.scale), t.size);
  fs.writeFileSync(path.join(outDir, t.name), png);
  console.log('wrote', t.name, png.length, 'bytes');
}
