// Dev-only mock of the Tether relay + a fake watch, for testing the web client before the real relay/watch exist.
// It follows the relay contract in PROTOCOL.md (pass-through, rooms by roomId, plaintext control frames only).
//   node mock-relay.mjs [port] [pairCode]      -> serves ../web at http://localhost:PORT and a relay at ws://localhost:PORT/ws
// With a pair code, a fake watch (demo data) joins that room so the web client can pair with it.
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { deriveKeys, seal, open, sealBin, openBin, parseBin } from "../web/protocol.js";
import { FakeWatch } from "../web/demo.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "..", "web");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".gif": "image/gif", ".jpg": "image/jpeg" };

export function startRelay({ port = 0, serveWeb = true } = {}) {
  const rooms = new Map(); // roomId -> {watch: ws|null, clients: Map<id, ws>}
  const stats = { forwarded: 0, seen: [] }; // seen: raw frames (tests check nothing readable passes through)
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/health") { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); return res.end('{"ok":true}'); }
    if (!serveWeb) { res.writeHead(404); return res.end(); }
    const p = path.normalize(path.join(WEB, u.pathname === "/" ? "index.html" : u.pathname));
    if (!p.startsWith(WEB)) { res.writeHead(403); return res.end(); }
    try { const body = await readFile(p); res.writeHead(200, { "content-type": TYPES[path.extname(p)] || "application/octet-stream" }); res.end(body); }
    catch { res.writeHead(404); res.end("not found"); }
  });
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 256 * 1024 });
  const room = (id) => { if (!rooms.has(id)) rooms.set(id, { watch: null, clients: new Map() }); return rooms.get(id); };
  const sendJ = (ws, o) => ws && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(o));
  wss.on("connection", (ws, req) => {
    const u = new URL(req.url, "http://x");
    const role = u.searchParams.get("role"), roomId = u.searchParams.get("room") || "", id = u.searchParams.get("id") || "";
    if (u.searchParams.get("v") !== "1" || !/^[0-9a-f]{32}$/.test(roomId) || !["watch", "client"].includes(role) || (role === "client" && !/^[\w-]{4,64}$/.test(id))) {
      sendJ(ws, { t: "relay", ev: "error", code: "bad_request", message: "Bad pairing parameters" }); return ws.close(4001, "bad_request");
    }
    const r = room(roomId);
    if (role === "watch") {
      if (r.watch) r.watch.close(4002, "replaced");
      r.watch = ws;
      sendJ(ws, { t: "relay", ev: "hello", clients: r.clients.size, features: ["bin"] });
      for (const c of r.clients.values()) sendJ(c, { t: "relay", ev: "peer", role: "watch", online: true });
    } else {
      if (r.clients.size >= 8 && !r.clients.has(id)) { sendJ(ws, { t: "relay", ev: "error", code: "room_full" }); return ws.close(4003, "room_full"); }
      const old = r.clients.get(id); if (old) old.close(4002, "replaced");
      r.clients.set(id, ws);
      sendJ(ws, { t: "relay", ev: "hello", watch: !!r.watch, features: ["bin"] });
      sendJ(r.watch, { t: "relay", ev: "peer", role: "client", id, online: true, clients: r.clients.size });
    }
    const sendB = (to, buf) => to && to.readyState === WebSocket.OPEN && to.send(buf, { binary: true });
    const mkBin = (route, body) => { const r = Buffer.from(route); return Buffer.concat([Buffer.from([1, r.length]), r, Buffer.from(body)]); };
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        stats.seen.push(data.toString("latin1")); stats.binary = (stats.binary || 0) + 1;
        const b = parseBin(new Uint8Array(data)); if (!b) return;
        stats.forwarded++;
        if (role === "client") sendB(r.watch, mkBin(id, b.body));
        else if (b.route) sendB(r.clients.get(b.route), mkBin("", b.body));
        else for (const c of r.clients.values()) sendB(c, mkBin("", b.body));
        return;
      }
      const raw = data.toString(); stats.seen.push(raw);
      let f; try { f = JSON.parse(raw); } catch { return; }
      if (f.t === "ping") return sendJ(ws, { t: "pong" });
      if (f.t !== "msg" || typeof f.iv !== "string" || typeof f.ct !== "string") return;
      stats.forwarded++;
      if (role === "client") sendJ(r.watch, { t: "msg", from: id, iv: f.iv, ct: f.ct });
      else if (f.to) sendJ(r.clients.get(f.to), { t: "msg", iv: f.iv, ct: f.ct });
      else for (const c of r.clients.values()) sendJ(c, { t: "msg", iv: f.iv, ct: f.ct });
    });
    ws.on("close", () => {
      if (role === "watch" && r.watch === ws) { r.watch = null; for (const c of r.clients.values()) sendJ(c, { t: "relay", ev: "peer", role: "watch", online: false }); }
      if (role === "client" && r.clients.get(id) === ws) { r.clients.delete(id); sendJ(r.watch, { t: "relay", ev: "peer", role: "client", id, online: false, clients: r.clients.size }); }
      if (!r.watch && !r.clients.size) rooms.delete(roomId);
    });
  });
  return new Promise((res) => server.listen(port, "127.0.0.1", () => res({ server, wss, stats, port: server.address().port, close: () => { wss.clients.forEach(c => c.terminate()); server.close(); } })));
}

/** A Node "watch" that joins the relay and answers with FakeWatch data. */
export async function startFakeWatch({ relay, pairCode, speed = 1, ...opts }) {
  const keys = await deriveKeys(pairCode);
  const watch = new FakeWatch({ speed, ...opts });
  const ws = new WebSocket(`${relay}/ws?v=1&role=watch&room=${keys.roomId}`);
  watch.emit = async (p, to) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...(await seal(keys.key, "watch", p)), ...(to ? { to } : {}) })); };
  watch.emitBinary = async (plain, to) => { if (ws.readyState === WebSocket.OPEN) ws.send(await sealBin(keys.key, "watch", plain, to || "")); };
  ws.on("message", async (data, isBinary) => {
    if (isBinary) {
      try { await watch.handleBinary(await openBin(keys.key, "client", new Uint8Array(data))); } catch { /* not ours */ }
      return;
    }
    const f = JSON.parse(data.toString());
    if (f.t !== "msg") return;
    try { watch.handle(await open(keys.key, "client", f), f.from); } catch { /* not for us / wrong key: ignore */ }
  });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  return { watch, ws, keys, close: () => ws.close() };
}

if (process.argv[1] && process.argv[1].endsWith("mock-relay.mjs")) {
  const port = Number(process.argv[2] || 8787), code = process.argv[3];
  const r = await startRelay({ port });
  console.log(`mock relay + web on http://localhost:${r.port}`);
  if (code) { await startFakeWatch({ relay: `ws://127.0.0.1:${r.port}`, pairCode: code }); console.log(`fake watch joined with code ${code}`); }
}
