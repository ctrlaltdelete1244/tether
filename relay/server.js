// Tether relay (PROTOCOL.md v1 + binary frames). Pure pass-through: rooms of one watch + up to 8 clients, keyed by roomId.
// It never logs or stores frame contents; it can't read them (frames are AES-GCM sealed with a key it never sees).
// Binary frames (pictures/GIFs, PROTOCOL.md §5) carry a small routing header the relay rewrites; the rest is sealed.
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";

export const LIMITS = {
  maxClients: 8, maxPayload: 256 * 1024, rateFrames: 240, rateBytes: 16 * 1024 * 1024, rateWindowMs: 10_000,
  idleMs: 70_000, heartbeatMs: 25_000,
};
export const FEATURES = ["bin"];
const BIN_MAGIC = 0x01;

/** Binary frame: [0x01][n][n bytes route id][sealed body]. Returns {route, body} or null. */
export function parseBin(buf) {
  if (!buf || buf.length < 2 || buf[0] !== BIN_MAGIC) return null;
  const n = buf[1];
  if (n > 64 || buf.length < 2 + n + 12 + 16) return null;
  return { route: buf.subarray(2, 2 + n).toString("latin1"), body: buf.subarray(2 + n) };
}
export function makeBin(route, body) {
  const r = Buffer.from(route || "", "latin1");
  const out = Buffer.allocUnsafe(2 + r.length + body.length);
  out[0] = BIN_MAGIC; out[1] = r.length; r.copy(out, 2); body.copy ? body.copy(out, 2 + r.length) : out.set(body, 2 + r.length);
  return out;
}

export function createRelay({ limits = LIMITS, log = console.log } = {}) {
  const L = { ...LIMITS, ...limits };
  const rooms = new Map(); // roomId -> {watch, clients: Map<id, ws>}
  const counters = { connections: 0, forwarded: 0 };
  const started = Date.now();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "cache-control": "no-store" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (u.pathname === "/health") {
      res.writeHead(200, { ...cors, "content-type": "application/json" });
      return res.end('{"ok":true}');
    }
    if (u.pathname === "/") {
      res.writeHead(200, { ...cors, "content-type": "text/plain" });
      return res.end(`Tether relay v1 (+bin) — up ${Math.round((Date.now() - started) / 1000)} s, ${rooms.size} rooms. See PROTOCOL.md.\n`);
    }
    res.writeHead(404, cors); res.end("not found");
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: L.maxPayload });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname !== "/ws") { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const room = (id) => { if (!rooms.has(id)) rooms.set(id, { watch: null, clients: new Map() }); return rooms.get(id); };
  const sendJ = (ws, o) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
  const sendB = (ws, buf) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(buf, { binary: true }); };

  wss.on("connection", (ws, req) => {
    counters.connections++;
    const u = new URL(req.url, "http://x");
    const role = u.searchParams.get("role"), roomId = u.searchParams.get("room") || "", id = u.searchParams.get("id") || "";
    if (u.searchParams.get("v") !== "1" || !/^[0-9a-f]{32}$/.test(roomId) || !["watch", "client"].includes(role)
        || (role === "client" && !/^[A-Za-z0-9_-]{4,64}$/.test(id))) {
      sendJ(ws, { t: "relay", ev: "error", code: "bad_request", message: "Bad pairing parameters" });
      return ws.close(4001, "bad_request");
    }
    const r = room(roomId);
    ws.isAlive = true; ws.lastSeen = Date.now();
    ws.on("pong", () => { ws.isAlive = true; ws.lastSeen = Date.now(); });

    if (role === "watch") {
      if (r.watch) r.watch.close(4002, "replaced");
      r.watch = ws;
      sendJ(ws, { t: "relay", ev: "hello", clients: r.clients.size, features: FEATURES });
      for (const c of r.clients.values()) sendJ(c, { t: "relay", ev: "peer", role: "watch", online: true });
    } else {
      if (r.clients.size >= L.maxClients && !r.clients.has(id)) {
        sendJ(ws, { t: "relay", ev: "error", code: "room_full", message: "Too many devices are connected to this watch (8 max)" });
        if (!r.watch && !r.clients.size) rooms.delete(roomId);
        return ws.close(4003, "room_full");
      }
      const old = r.clients.get(id); if (old) old.close(4002, "replaced");
      r.clients.set(id, ws);
      sendJ(ws, { t: "relay", ev: "hello", watch: !!r.watch, features: FEATURES });
      sendJ(r.watch, { t: "relay", ev: "peer", role: "client", id, online: true, clients: r.clients.size });
    }

    let windowStart = Date.now(), frames = 0, bytes = 0;
    ws.on("message", (data, isBinary) => {
      ws.lastSeen = Date.now(); ws.isAlive = true;
      if (Date.now() - windowStart > L.rateWindowMs) { windowStart = Date.now(); frames = 0; bytes = 0; }
      bytes += data.length || 0;
      if (++frames > L.rateFrames || bytes > L.rateBytes) { sendJ(ws, { t: "relay", ev: "error", code: "rate_limited", message: "Too many messages, slow down" }); return ws.close(4008, "rate_limited"); }
      if (isBinary) {
        const b = parseBin(Buffer.isBuffer(data) ? data : Buffer.concat(data));
        if (!b) return;
        counters.forwarded++;
        if (role === "client") sendB(r.watch, makeBin(id, b.body));
        else if (b.route) sendB(r.clients.get(b.route), makeBin("", b.body));
        else { const out = makeBin("", b.body); for (const c of r.clients.values()) sendB(c, out); }
        return;
      }
      let f; try { f = JSON.parse(data.toString()); } catch { return; }
      if (!f || typeof f !== "object") return;
      if (f.t === "ping") return sendJ(ws, { t: "pong" });
      if (f.t !== "msg" || typeof f.iv !== "string" || typeof f.ct !== "string") return;
      counters.forwarded++;
      if (role === "client") sendJ(r.watch, { t: "msg", from: id, iv: f.iv, ct: f.ct });
      else if (typeof f.to === "string") sendJ(r.clients.get(f.to), { t: "msg", iv: f.iv, ct: f.ct });
      else for (const c of r.clients.values()) sendJ(c, { t: "msg", iv: f.iv, ct: f.ct });
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      if (role === "watch" && r.watch === ws) {
        r.watch = null;
        for (const c of r.clients.values()) sendJ(c, { t: "relay", ev: "peer", role: "watch", online: false });
      }
      if (role === "client" && r.clients.get(id) === ws) {
        r.clients.delete(id);
        sendJ(r.watch, { t: "relay", ev: "peer", role: "client", id, online: false, clients: r.clients.size });
      }
      if (!r.watch && !r.clients.size && rooms.get(roomId) === r) rooms.delete(roomId);
    });
  });

  // WS-level heartbeat: ping everyone; drop sockets silent for longer than idleMs.
  const hb = setInterval(() => {
    const now = Date.now();
    for (const ws of wss.clients) {
      if (now - ws.lastSeen > L.idleMs) { ws.terminate(); continue; }
      try { ws.ping(); } catch {}
    }
  }, L.heartbeatMs);
  hb.unref?.();

  return {
    server, wss, rooms, counters,
    listen(port = 0, host) {
      return new Promise((res) => server.listen(port, host, () => res(server.address().port)));
    },
    close() { clearInterval(hb); for (const c of wss.clients) c.terminate(); server.close(); },
  };
}

if (process.argv[1] && process.argv[1].endsWith("server.js")) {
  const relay = createRelay();
  const port = Number(process.env.PORT || 10000);
  relay.listen(port, "0.0.0.0").then((p) => console.log(`tether relay listening on :${p}`));
  const stop = () => { relay.close(); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}
