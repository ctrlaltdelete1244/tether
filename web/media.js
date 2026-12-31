// Fetches pictures from the watch (media.request → media.start + binary chunks) and keeps them as object URLs.
// Nothing is written to disk; the cache lives as long as the tab.
import { T, Reassembler } from "./protocol.js";
import { forceGifLoop, sniffMime } from "./imaging.js";

export class Media {
  constructor({ send, canSend, maxActive = 2, timeoutMs = 45000, makeUrl } = {}) {
    this.send = send; this.canSend = canSend; this.maxActive = maxActive; this.timeoutMs = timeoutMs;
    this.makeUrl = makeUrl || ((bytes, mime) => {
      if (mime === "image/gif" || sniffMime(bytes) === "image/gif") bytes = forceGifLoop(bytes);
      return URL.createObjectURL(new Blob([bytes], { type: mime }));
    });
    this.cache = new Map();    // key -> {url, mime, size}
    this.jobs = new Map();     // key -> {partId, variant, promise, resolve, reject, reqId, timer, started}
    this.byReq = new Map();    // reqId -> key
    this.queue = [];
    this.active = 0;
    this.re = new Reassembler();
    this.seq = 0;
    this.listeners = new Set();
  }
  static key(partId, variant) { return partId + "|" + variant; }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(key, entry, err) { for (const fn of this.listeners) fn(key, entry, err); }
  cached(partId, variant) { return this.cache.get(Media.key(partId, variant)) || null; }
  best(partId) { return this.cached(partId, "full") || this.cached(partId, "thumb"); }

  /** Remember bytes we already have (pictures this browser sent). */
  putLocal(partId, bytes, mime) {
    const e = { url: this.makeUrl(bytes, mime), mime, size: bytes.length };
    this.cache.set(Media.key(partId, "full"), e);
    return e;
  }

  /** Ask the watch for a picture. Resolves {url, mime, size}. */
  get(partId, variant = "thumb") {
    const key = Media.key(partId, variant);
    if (this.cache.has(key)) return Promise.resolve(this.cache.get(key));
    const existing = this.jobs.get(key);
    if (existing) return existing.promise;
    const job = { partId, variant, key };
    job.promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    job.promise.catch(() => {});
    this.jobs.set(key, job);
    this.queue.push(job);
    this._pump();
    return job.promise;
  }
  _pump() {
    while (this.active < this.maxActive && this.queue.length && this.canSend()) {
      const job = this.queue.shift();
      if (!this.jobs.has(job.key)) continue;
      this.active++;
      job.reqId = "r" + (++this.seq) + "_" + Math.random().toString(36).slice(2, 7);
      this.byReq.set(job.reqId, job.key);
      job.timer = setTimeout(() => this._fail(job, "The watch didn't send this picture in time."), this.timeoutMs);
      this.send({ type: T.MEDIA_REQUEST, reqId: job.reqId, partId: job.partId, variant: job.variant }).catch(e => this._fail(job, e.message));
    }
  }
  _finish(job) {
    clearTimeout(job.timer);
    if (job.reqId) this.byReq.delete(job.reqId);
    this.jobs.delete(job.key);
    this.active = Math.max(0, this.active - 1);
    this._pump();
  }
  _fail(job, message) {
    if (!this.jobs.has(job.key)) return;
    this._finish(job);
    job.reject(new Error(message));
    this._emit(job.key, null, message);
  }
  /** Call when the connection comes back: re-send what was waiting. */
  resume() {
    for (const job of this.jobs.values()) if (job.reqId && !this.queue.includes(job)) { clearTimeout(job.timer); this.byReq.delete(job.reqId); job.reqId = null; this.active = Math.max(0, this.active - 1); this.queue.push(job); }
    this._pump();
  }
  /** Feed app messages; returns true if it was a media message. */
  async onMessage(msg) {
    if (msg.type === T.MEDIA_ERROR) {
      const key = this.byReq.get(msg.reqId); const job = key && this.jobs.get(key);
      if (job) this._fail(job, msg.message || "The watch couldn't load this picture.");
      return true;
    }
    if (msg.type !== T.MEDIA_START) return false;
    const key = this.byReq.get(msg.reqId); const job = key && this.jobs.get(key);
    if (!job) return true;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this._fail(job, "The picture stopped arriving."), this.timeoutMs);
    try { const done = await this.re.expect({ ...msg }); if (done) this._complete(done); }
    catch (e) { this._fail(job, "The picture was too big."); }
    return true;
  }
  async onBinary(plain) {
    try { const done = await this.re.add(plain); if (done) this._complete(done); } catch { /* malformed */ }
  }
  _complete({ meta, bytes }) {
    const key = this.byReq.get(meta.reqId); const job = key && this.jobs.get(key);
    if (!job) return;
    const e = { url: this.makeUrl(bytes, meta.mime || "image/jpeg"), mime: meta.mime, size: bytes.length, width: meta.width, height: meta.height };
    this.cache.set(key, e);
    this._finish(job);
    job.resolve(e);
    this._emit(key, e, null);
  }
}
