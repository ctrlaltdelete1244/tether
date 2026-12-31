// Picture prep for MMS: shrink photos to JPEG and keep GIFs animated, all in the browser (no uploads anywhere).
// The GIF part is pure JS (runs in Node tests too); the photo part needs a browser canvas.
import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.esm.js";
import { GifReader } from "./vendor/omggif.js";

const tick = () => new Promise(r => setTimeout(r, 0));
export const PDU_OVERHEAD = 3 * 1024; // MMS headers, SMIL, part headers (the watch adds these)

/** Per-attachment byte budget for an MMS with `count` pictures and a caption. */
export function attachmentBudget(maxBytes, count, caption = "") {
  const text = new TextEncoder().encode(caption || "").length;
  return Math.max(16 * 1024, Math.floor((maxBytes - PDU_OVERHEAD - text - 600 * count) / Math.max(1, count)));
}

export function sniffMime(bytes, fallback = "") {
  const b = bytes;
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  return fallback;
}

// ---------- GIF ----------
/**
 * Make a GIF loop forever. Carriers often strip the NETSCAPE2.0 loop block from MMS GIFs,
 * and browsers then play them once. Sets an existing loop count to 0 (forever) or inserts one.
 * Returns the input unchanged if it isn't a GIF or can't be parsed.
 */
export function forceGifLoop(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    if (b.length < 13 || b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46) return bytes;
    let p = 13;
    if (b[10] & 0x80) p += 3 * (1 << ((b[10] & 7) + 1));
    const afterGct = p;
    const skipSub = (q) => { while (q < b.length && b[q] !== 0) q += b[q] + 1; return q + 1; };
    let found = false;
    while (p < b.length) {
      const t = b[p];
      if (t === 0x3b) break;
      if (t === 0x21) {
        const label = b[p + 1];
        if (label === 0xff && b[p + 2] === 11) {
          const id = String.fromCharCode(...b.subarray(p + 3, p + 14));
          if ((id === "NETSCAPE2.0" || id === "ANIMEXTS1.0") && b[p + 14] === 3 && b[p + 15] === 1) {
            if (b[p + 16] !== 0 || b[p + 17] !== 0) { const out = b.slice(); out[p + 16] = 0; out[p + 17] = 0; return out; }
            found = true;
          }
        }
        p = skipSub(p + 2);
      } else if (t === 0x2c) {
        let q = p + 10;
        if (b[p + 9] & 0x80) q += 3 * (1 << ((b[p + 9] & 7) + 1));
        p = skipSub(q + 1);
      } else return bytes;
    }
    if (found) return bytes;
    const ext = new Uint8Array([0x21, 0xff, 0x0b, ...new TextEncoder().encode("NETSCAPE2.0"), 0x03, 0x01, 0x00, 0x00, 0x00]);
    const out = new Uint8Array(b.length + ext.length);
    out.set(b.subarray(0, afterGct), 0); out.set(ext, afterGct); out.set(b.subarray(afterGct), afterGct + ext.length);
    return out;
  } catch { return bytes; }
}

/** Box-filter resize of RGBA pixels (area average, alpha-weighted). */
export function resizeRGBA(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8ClampedArray(dw * dh * 4);
  const xr = sw / dw, yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * yr), y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * yr)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * xr), x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * xr)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) { const al = src[i + 3]; r += src[i] * al; g += src[i + 1] * al; b += src[i + 2] * al; a += al; n++; }
      }
      const o = (y * dw + x) * 4;
      if (a) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
      out[o + 3] = a / n;
    }
  }
  return out;
}

function flattenWhite(px) {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    const k = a / 255;
    px[i] = px[i] * k + 255 * (1 - k); px[i + 1] = px[i + 1] * k + 255 * (1 - k); px[i + 2] = px[i + 2] * k + 255 * (1 - k); px[i + 3] = 255;
  }
  return px;
}

/**
 * Decode an animated GIF into full composited frames (disposal handled), flattened on white.
 * Big GIFs are shrunk while decoding (maxSide) and frames are skipped (merging delays) so memory stays bounded.
 */
export async function decodeGif(bytes, { maxSide = 480, maxTotalPixels = 24e6 } = {}) {
  const rd = new GifReader(bytes);
  const W = rd.width, H = rd.height, n = rd.numFrames();
  if (!n) throw new Error("GIF has no frames");
  const s = Math.min(1, maxSide / Math.max(W, H));
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const step = Math.max(1, Math.ceil((n * w * h) / maxTotalPixels));
  const canvas = new Uint8ClampedArray(W * H * 4);
  const frames = [];
  for (let i = 0; i < n; i++) {
    const info = rd.frameInfo(i);
    const prev = info.disposal === 3 ? canvas.slice() : null;
    rd.decodeAndBlitFrameRGBA(i, canvas);
    const delay = (info.delay || 10) * 10; // hundredths → ms; 0 means "as fast as possible", browsers use ~100 ms
    if (i % step === 0) frames.push({ rgba: flattenWhite(resizeRGBA(canvas, W, H, w, h).slice()), delay });
    else frames[frames.length - 1].delay += delay;
    if (info.disposal === 2) {
      for (let y = info.y; y < Math.min(H, info.y + info.height); y++) canvas.fill(0, (y * W + info.x) * 4, (y * W + Math.min(W, info.x + info.width)) * 4);
    } else if (prev) canvas.set(prev);
    if (i % 4 === 3) await tick();
  }
  return { width: w, height: h, origWidth: W, origHeight: H, origFrames: n, frames, loop: rd.loopCount() };
}

/** Encode frames as a GIF at a scale, keeping every `step`-th frame, with a global palette of `colors`. */
export async function encodeGif(dec, { side, step = 1, colors = 256 }) {
  const s = Math.min(1, side / Math.max(dec.width, dec.height));
  const w = Math.max(1, Math.round(dec.width * s)), h = Math.max(1, Math.round(dec.height * s));
  const picked = [];
  for (let i = 0; i < dec.frames.length; i += step) {
    let delay = 0;
    for (let j = i; j < Math.min(dec.frames.length, i + step); j++) delay += dec.frames[j].delay;
    picked.push({ px: resizeRGBA(dec.frames[i].rgba, dec.width, dec.height, w, h), delay: Math.max(20, delay) });
  }
  // One palette from a sample of frames (smaller file than a palette per frame, and no flicker).
  const sampleN = Math.min(picked.length, 8);
  const sample = new Uint8ClampedArray(sampleN * w * h * 4);
  for (let k = 0; k < sampleN; k++) sample.set(picked[Math.floor(k * picked.length / sampleN)].px, k * w * h * 4);
  const palette = quantize(sample, Math.max(2, colors - 1), { format: "rgb565" });
  const tIdx = palette.length; // extra slot = "unchanged since last frame" (transparent)
  const fullPal = [...palette, [255, 0, 255]];
  const enc = GIFEncoder();
  let prev = null;
  for (let k = 0; k < picked.length; k++) {
    const idx = applyPalette(picked[k].px, palette, "rgb565");
    let out = idx;
    if (prev) {
      out = new Uint8Array(idx.length);
      for (let j = 0; j < idx.length; j++) out[j] = idx[j] === prev[j] ? tIdx : idx[j];
    }
    enc.writeFrame(out, w, h, { palette: k === 0 ? fullPal : undefined, delay: picked[k].delay, transparent: k > 0, transparentIndex: tIdx, dispose: 1, repeat: 0 });
    prev = idx;
    if (k % 3 === 2) await tick();
  }
  enc.finish();
  return { bytes: enc.bytes(), width: w, height: h, frames: picked.length };
}

/**
 * Shrink an animated GIF until it fits `budget` bytes while staying animated: smaller size → fewer colors →
 * drop frames. Returns {bytes, width, height, frames, note} or {still:true, note} when it can't fit.
 */
export async function compressGif(bytes, budget, { maxSide = 480, onProgress } = {}) {
  const dec = await decodeGif(bytes, { maxSide });
  const origSide = Math.max(dec.width, dec.height);
  // Already small enough? Send the original untouched.
  if (bytes.length <= budget && Math.max(dec.origWidth, dec.origHeight) <= maxSide) {
    return { bytes, width: dec.origWidth, height: dec.origHeight, frames: dec.origFrames, untouched: true, note: null };
  }
  let side = Math.min(origSide, 400), step = 1, colors = 256;
  const maxStep = Math.max(1, Math.min(4, Math.floor(dec.frames.length / 3)));
  for (let attempt = 0; attempt < 16; attempt++) {
    onProgress && onProgress(attempt);
    const r = await encodeGif(dec, { side, step, colors });
    if (r.bytes.length <= budget) {
      const notes = [];
      if (r.frames < dec.origFrames) notes.push(`${r.frames} of ${dec.origFrames} frames`);
      if (colors < 128) notes.push(`${colors} colors`);
      return { ...r, note: notes.length ? "Shrunk to fit: " + notes.join(", ") : null };
    }
    const ratio = budget / r.bytes.length;
    if (colors > 128 && ratio > 0.75) colors = 128;
    else if (side > 140) side = Math.max(140, Math.floor(side * Math.max(0.55, Math.sqrt(ratio) * 0.93)));
    else if (step < maxStep) step++;
    else if (colors > 32) colors = Math.max(32, colors / 2);
    else if (side > 72) side = Math.max(72, Math.floor(side * 0.8));
    else break;
  }
  return { still: true, note: "This GIF is too big to stay animated in a picture message, so a still frame will be sent." };
}

// ---------- photos (browser) ----------
function canvasFor(w, h) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas"); c.width = w; c.height = h; return c;
}
async function toJpeg(c, q) {
  if (c.convertToBlob) return c.convertToBlob({ type: "image/jpeg", quality: q });
  return new Promise(r => c.toBlob(r, "image/jpeg", q));
}
/** Draw a decoded image (ImageBitmap / RGBA frame) into a JPEG that fits `budget`. */
export async function compressPhoto(source, budget, { maxW = 1600, maxH = 1600 } = {}) {
  const bmp = source.rgba ? await rgbaToBitmap(source) : source;
  const sw = bmp.width, sh = bmp.height;
  let fit = Math.min(1, maxW / Math.max(sw, sh), maxH / Math.max(sw, sh)), q = 0.85, last = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    const w = Math.max(1, Math.round(sw * fit)), h = Math.max(1, Math.round(sh * fit));
    const c = canvasFor(w, h); const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, w, h);
    const blob = await toJpeg(c, q);
    last = { blob, width: w, height: h };
    if (blob.size <= budget) break;
    if (q > 0.62) q = Math.max(0.55, q - 0.12);
    else { fit *= Math.max(0.5, Math.min(0.9, Math.sqrt(budget / blob.size))); q = 0.78; }
  }
  return { bytes: new Uint8Array(await last.blob.arrayBuffer()), width: last.width, height: last.height, mime: "image/jpeg" };
}
async function rgbaToBitmap(f) {
  const c = canvasFor(f.width, f.height);
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(f.rgba), f.width, f.height), 0, 0);
  return c;
}

/**
 * Turn a picked/pasted/dropped file into an MMS-ready attachment.
 * Returns {bytes, mime, width, height, name, note, animated}. Throws Error(message) for files we can't use.
 */
export async function prepareAttachment(file, budget, limits = {}) {
  const raw = new Uint8Array(await file.arrayBuffer());
  const mime = sniffMime(raw, file.type || "");
  if (!/^image\//.test(mime)) throw new Error(`“${file.name || "That file"}” isn't a picture. You can send photos and GIFs.`);
  if (raw.length > 40 * 1024 * 1024) throw new Error("That picture is over 40 MB — too big to shrink in the browser.");
  const name = (file.name || "picture").replace(/\.[^.]+$/, "");
  if (mime === "image/gif") {
    let gif;
    try { gif = await compressGif(raw, budget, { maxSide: Math.min(480, limits.maxW || 480, limits.maxH || 480) }); }
    catch { gif = { still: true, note: "This GIF couldn't be read, so it will be sent as a still picture if possible." }; }
    if (!gif.still) return { bytes: forceGifLoop(gif.bytes), mime: "image/gif", width: gif.width, height: gif.height, name: name + ".gif", note: gif.note, animated: gif.frames > 1 };
    const bmp = await createImageBitmap(new Blob([raw], { type: "image/gif" }));
    const p = await compressPhoto(bmp, budget, limits);
    return { ...p, name: name + ".jpg", note: gif.note, animated: false };
  }
  let bmp;
  try { bmp = await createImageBitmap(new Blob([raw], { type: mime })); }
  catch { throw new Error(`This browser can't open “${file.name || "that picture"}” (${mime.replace("image/", "").toUpperCase()}). Try a JPEG or PNG.`); }
  const p = await compressPhoto(bmp, budget, limits);
  return { ...p, name: name + ".jpg", note: null, animated: false };
}
