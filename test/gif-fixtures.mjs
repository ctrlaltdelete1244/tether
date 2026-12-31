// Test fixtures: synthetic animated GIFs (made with the vendored encoder) so tests need no binary files.
import { GIFEncoder, quantize, applyPalette } from "../web/vendor/gifenc.esm.js";

/** A noisy animated GIF: a moving bright disc over a colourful noise field. Noise makes it compress badly (= big). */
export function makeAnimatedGif({ w = 320, h = 240, frames = 24, noise = 60, seed = 7 } = {}) {
  let s = seed; const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
  const enc = GIFEncoder(); let pal = null;
  for (let f = 0; f < frames; f++) {
    const px = new Uint8ClampedArray(w * h * 4);
    const cx = (w / 2) + Math.cos(f / frames * Math.PI * 2) * w / 4, cy = (h / 2) + Math.sin(f / frames * Math.PI * 2) * h / 4;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, d = Math.hypot(x - cx, y - cy);
      const n = (rnd() - 0.5) * noise;
      px[i] = d < 40 ? 250 : (x * 255 / w) + n; px[i + 1] = d < 40 ? 220 : (y * 255 / h) + n; px[i + 2] = d < 40 ? 40 : 128 + n; px[i + 3] = 255;
    }
    if (!pal) pal = quantize(px, 256);
    enc.writeFrame(applyPalette(px, pal), w, h, { palette: f === 0 ? pal : undefined, delay: 80 });
  }
  enc.finish();
  return enc.bytes();
}

/** A big, noisy RGB PNG (like a phone photo that compresses badly), written with zlib only. */
export async function makePhotoPng({ w = 1600, h = 1200, seed = 3 } = {}) {
  const { deflateSync, crc32 } = await import("node:zlib");
  let s = seed; const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3, n = (rnd() - 0.5) * 70;
      raw[o] = Math.max(0, Math.min(255, 120 + 100 * Math.sin(x / 90) + n));
      raw[o + 1] = Math.max(0, Math.min(255, 110 + 90 * Math.cos(y / 70) + n));
      raw[o + 2] = Math.max(0, Math.min(255, 140 + 60 * Math.sin((x + y) / 50) + n));
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}
