// Transports: RelayTransport talks to the real relay over WebSocket; DemoTransport talks to an in-page fake watch.
// Both expose the same tiny interface:
//   t.onstate = (state, info) => {}   state: "waking" | "connecting" | "waiting" | "connected" | "offline" | "demo"
//   t.onmessage = (payload) => {}     decrypted app message from the watch
//   t.onwatch = (online) => {}        watch came online / went away
//   t.onbinary = (chunkPlain) => {}   decrypted binary chunk from the watch (pictures, PROTOCOL.md §5)
//   t.start(); t.stop(); await t.send(payload); await t.sendBinary(chunkPlain)
//   t.binOk                          whether the relay forwards binary frames (relay hello features includes "bin")
import { seal, open, sealBin, openBin, isRelayFrame, PROTOCOL_VERSION } from "./protocol.js";

export function relayUrls(base) {
  let u = String(base || "").trim().replace(/\/+$/, "");
  if (!/^[a-z]+:\/\//i.test(u)) u = "https://" + u;
  const http = u.replace(/^ws(s?):/i, "http$1:");
  const ws = http.replace(/^http(s?):/i, "ws$1:");
  return { http, ws };
}

export class RelayTransport {
  constructor({ relayUrl, roomId, key, clientId }) {
    Object.assign(this, { relayUrl, roomId, key, clientId });
    this.ws = null; this.stopped = true; this.attempt = 0; this.timer = null; this.pingTimer = null;
    this.watchOnline = false; this.state = "offline";
    this.onstate = () => {}; this.onmessage = () => {}; this.onwatch = () => {}; this.onbinary = () => {};
    this.binOk = false;
    this._vis = () => { if (document.visibilityState === "visible" && !this.stopped && (!this.ws || this.ws.readyState > 1)) this._connectSoon(0); };
    this._online = () => { if (!this.stopped) this._connectSoon(0); };
  }
  _set(state, info = {}) { this.state = state; this.onstate(state, info); }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener("visibilitychange", this._vis);
    window.addEventListener("online", this._online);
    this._run();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer); clearInterval(this.pingTimer);
    document.removeEventListener("visibilitychange", this._vis);
    window.removeEventListener("online", this._online);
    if (this.ws) { try { this.ws.close(1000, "bye"); } catch {} this.ws = null; }
  }
  _connectSoon(ms) { clearTimeout(this.timer); this.timer = setTimeout(() => this._run(), ms); }

  async _wake() {
    // Render's free tier sleeps after ~15 min idle; the first request wakes it (~30–60 s).
    const { http } = relayUrls(this.relayUrl);
    const started = Date.now();
    let firstFail = true;
    while (!this.stopped) {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 8000);
      try {
        const r = await fetch(http + "/health", { cache: "no-store", signal: ctl.signal });
        clearTimeout(to);
        if (r.ok) return true;
      } catch { clearTimeout(to); }
      if (firstFail) { firstFail = false; this._set("waking", { since: started }); }
      if (Date.now() - started > 90000) return false;
      await new Promise(r => setTimeout(r, 2500));
    }
    return false;
  }

  async _run() {
    if (this.stopped) return;
    if (!navigator.onLine) { this._scheduleRetry("You're offline"); return; }
    this._set("connecting");
    const awake = await this._wake();
    if (this.stopped) return;
    if (!awake) { this._scheduleRetry("Relay didn't answer"); return; }
    const { ws } = relayUrls(this.relayUrl);
    const url = `${ws}/ws?v=${PROTOCOL_VERSION}&role=client&room=${encodeURIComponent(this.roomId)}&id=${encodeURIComponent(this.clientId)}`;
    let sock;
    try { sock = new WebSocket(url); } catch (e) { this._scheduleRetry(String(e.message || e)); return; }
    this.ws = sock;
    sock.binaryType = "arraybuffer";
    sock.onopen = () => {
      this.attempt = 0;
      this._set("waiting");
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => { if (sock.readyState === 1) sock.send('{"t":"ping"}'); }, 25000);
    };
    sock.onmessage = async (ev) => {
      if (typeof ev.data !== "string") {
        try { this.onbinary(await openBin(this.key, "watch", new Uint8Array(ev.data))); } catch { /* not ours */ }
        return;
      }
      let f; try { f = JSON.parse(ev.data); } catch { return; }
      if (isRelayFrame(f)) return this._relayFrame(f);
      if (f.t === "msg") {
        try { this.onmessage(await open(this.key, "watch", f)); }
        catch { this.onstate(this.state, { warning: "A message couldn't be decrypted (wrong pairing code?)" }); }
      }
    };
    sock.onclose = (ev) => {
      clearInterval(this.pingTimer);
      if (this.ws === sock) this.ws = null;
      if (this.watchOnline) { this.watchOnline = false; this.onwatch(false); }
      if (ev.code === 4001) { this.stopped = true; this._set("offline", { fatal: "The relay rejected this pairing. Pair again from the watch." }); return; }
      this._scheduleRetry(ev.reason || "Connection closed");
    };
    sock.onerror = () => {};
  }
  _relayFrame(f) {
    if (f.ev === "hello") this.binOk = Array.isArray(f.features) && f.features.includes("bin");
    if (f.ev === "hello" || f.ev === "peer") {
      const on = f.ev === "hello" ? !!f.watch : (f.role === "watch" ? !!f.online : this.watchOnline);
      if (on !== this.watchOnline) { this.watchOnline = on; this.onwatch(on); }
      this._set(on ? "connected" : "waiting");
    } else if (f.ev === "error") {
      this.onstate(this.state, { warning: f.message || f.code });
    }
  }
  _scheduleRetry(reason) {
    if (this.stopped) return;
    const delay = Math.min(30000, 1000 * 2 ** this.attempt++) + Math.random() * 500;
    this._set("offline", { reason, retryAt: Date.now() + delay });
    this._connectSoon(delay);
  }
  async send(payload) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error("Not connected");
    this.ws.send(JSON.stringify(await seal(this.key, "client", payload)));
  }
  async sendBinary(plain) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error("Not connected");
    const sock = this.ws;
    // Simple flow control: don't pile megabytes into the socket buffer.
    while (sock.bufferedAmount > 512 * 1024) { await new Promise(r => setTimeout(r, 40)); if (sock.readyState !== 1) throw new Error("Not connected"); }
    sock.send(await sealBin(this.key, "client", plain));
  }
}

/** Runs the fake watch in-page but still goes through seal/open, so the crypto path is exercised too. */
export class DemoTransport {
  constructor({ watch, key }) {
    this.watch = watch; this.key = key;
    this.onstate = () => {}; this.onmessage = () => {}; this.onwatch = () => {}; this.onbinary = () => {};
    this.running = false; this.binOk = true;
  }
  start() {
    this.running = true;
    this.watch.emit = async (payload) => {
      if (!this.running) return;
      const frame = JSON.parse(JSON.stringify(await seal(this.key, "watch", payload)));
      this.onmessage(await open(this.key, "watch", frame));
    };
    this.watch.emitBinary = async (plain) => {
      if (!this.running) return;
      this.onbinary(await openBin(this.key, "watch", await sealBin(this.key, "watch", plain)));
    };
    this.onstate("demo");
    setTimeout(() => this.running && this.onwatch(true), 250);
  }
  stop() { this.running = false; }
  async send(payload) {
    if (!this.running) throw new Error("Demo stopped");
    const frame = JSON.parse(JSON.stringify(await seal(this.key, "client", payload)));
    const inner = await open(this.key, "client", frame);
    setTimeout(() => this.watch.handle(inner), 120 + Math.random() * 180); // a little network latency
  }
  async sendBinary(plain) {
    if (!this.running) throw new Error("Demo stopped");
    const inner = await openBin(this.key, "client", await sealBin(this.key, "client", plain));
    await new Promise(r => setTimeout(r, 30));
    this.watch.handleBinary(inner);
  }
}
