/**
 * Deterministic 96x96 monochrome white-on-transparent PNG badge for Android /
 * Chromium Web Push notifications. Android masks notification badges to their
 * alpha channel only, so passing a full-bleed square icon turns into a solid
 * white square; a transparent alpha-masked emblem renders crisply in the status
 * bar with zero external image dependencies.
 * @module dsh-pwa-push/badge
 */

import { deflateSync } from "node:zlib";

const SIZE = 96;

let cachedBadgePng: Buffer | undefined;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) {
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Signed distance to a clean four-point star / spark silhouette centered at
 * `(cx, cy)` with outer radius `r`, using an astroid curve `|x|^p + |y|^p <= r^p`.
 */
function sparkAlpha(x: number, y: number): number {
  const cx = (SIZE - 1) / 2;
  const cy = (SIZE - 1) / 2;
  const dx = Math.abs(x - cx);
  const dy = Math.abs(y - cy);
  const r = 38;
  const p = 0.62;
  const metric = Math.pow(dx / r, p) + Math.pow(dy / r, p);
  // Outer soft anti-aliased edge
  const outer = clamp01((1.0 - metric) * 14 + 0.5);
  // Subtle hollow center ring for crisp status-bar legibility at 24dp
  const distCenter = Math.hypot(dx, dy);
  const innerCut = clamp01((distCenter - 7.5) * 0.9);
  return outer * innerCut;
}

/**
 * Build (and cache) the 96x96 monochrome white-on-transparent PNG badge.
 * @returns PNG bytes ready for HTTP `image/png` responses.
 */
export function renderMonochromeBadgePng(): Buffer {
  if (cachedBadgePng !== undefined) return cachedBadgePng;

  const stride = SIZE * 4;
  const raw = Buffer.alloc(SIZE * (1 + stride));
  for (let y = 0; y < SIZE; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0; // filter None
    for (let x = 0; x < SIZE; x += 1) {
      const a = Math.round(sparkAlpha(x, y) * 255);
      const px = row + 1 + x * 4;
      raw[px] = 255;
      raw[px + 1] = 255;
      raw[px + 2] = 255;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 9 });
  cachedBadgePng = Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return cachedBadgePng;
}
