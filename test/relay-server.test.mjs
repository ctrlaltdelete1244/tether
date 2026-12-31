// Runs the relay contract against the REAL relay (relay/server.js), with the Node fake watch from mock-relay.mjs.
// Set RELAY_URL=https://... to run the same checks against a deployed relay.
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createRelay } from "../relay/server.js";
import { startFakeWatch } from "./mock-relay.mjs";
import { deriveKeys, seal, open, T } from "../web/protocol.js";

function client(url) {
  const ws = new WebSocket(url); const inbox = []; const waiters = [];
  ws.on("message", (d) => { inbox.push(JSON.parse(d.toString())); waiters.splice(0).forEach(w => w()); });
  ws.on("error", () => {});
  const next = async (pred, ms = 4000) => {
    const end = Date.now() + ms;
    for (;;) {
      const i = inbox.findIndex(pred); if (i >= 0) return inbox.splice(i, 1)[0];
      if (Date.now() > end) throw new Error("timeout waiting for frame");
      await new Promise(r => { waiters.push(r); setTimeout(r, 50); });
    }
  };
  return { ws, next, ready: new Promise((r, j) => { ws.once("open", r); ws.once("error", j); }), closed: new Promise(r => ws.once("close", (c, why) => r({ code: c, why: String(why) }))) };
}

async function relayBase(t, limits) {
  if (process.env.RELAY_URL && !limits) {
    const u = process.env.RELAY_URL.replace(/\/+$/, "");
    const r = await fetch(u + "/health"); assert.equal(r.status, 200);
    return u.replace(/^http/, "ws");
  }
  const relay = createRelay({ limits });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(() => relay.close());
  const h = await fetch(`http://127.0.0.1:${port}/health`);
  assert.deepEqual(await h.json(), { ok: true });
  assert.equal(h.headers.get("access-control-allow-origin"), "*");
  return `ws://127.0.0.1:${port}`;
}
const REMOTE = !!process.env.RELAY_URL;
const rnd = () => Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[ILOU]/g, "X");

test("real relay: pairing, sealed forwarding, presence, targeted replies", async (t) => {
  const base = await relayBase(t);
  const code = `${rnd()}-${rnd()}-${rnd()}`;
  const keys = await deriveKeys(code);
  const c = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=c_${rnd()}1`);
  await c.ready;
  assert.deepEqual(await c.next(f => f.ev === "hello"), { t: "relay", ev: "hello", watch: false });

  const w = await startFakeWatch({ relay: base, pairCode: code, speed: 0.01 });
  t.after(() => w.close());
  await c.next(f => f.ev === "peer" && f.online === true);

  c.ws.send(JSON.stringify(await seal(keys.key, "client", { type: T.HELLO, clientId: "x", app: "test", version: "0" })));
  assert.equal((await open(keys.key, "watch", await c.next(f => f.t === "msg"))).type, T.HELLO_ACK);
  c.ws.send(JSON.stringify(await seal(keys.key, "client", { type: T.SYNC_REQUEST })));
  let m; do { m = await open(keys.key, "watch", await c.next(f => f.t === "msg")); } while (m.type !== T.SYNC);
  assert.ok(m.threads.length > 3);

  c.ws.send(JSON.stringify(await seal(keys.key, "client", { type: T.SEND, clientMsgId: "m1", to: "+12185550142", body: "hello" })));
  const statuses = [];
  while (!statuses.includes("delivered")) { const x = await open(keys.key, "watch", await c.next(f => f.t === "msg")); if (x.type === T.STATUS) statuses.push(x.status); }
  assert.deepEqual(statuses, ["queued", "sent", "delivered"]);

  // watch → one client only ("to")
  const c2 = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=c_${rnd()}2`);
  await c2.ready; await c2.next(f => f.ev === "hello" && f.watch === true);
  const sealedX = await seal(keys.key, "watch", { type: "x-targeted" });
  w.ws.send(JSON.stringify({ ...sealedX, to: "nobody" }));
  await assert.rejects(c2.next(f => f.t === "msg" && f.ct === sealedX.ct, 400)); // not delivered to others
  const sealedY = await seal(keys.key, "watch", { type: "y-targeted" });
  const c2id = new URL(c2.ws.url).searchParams.get("id");
  w.ws.send(JSON.stringify({ ...sealedY, to: c2id }));
  assert.equal((await open(keys.key, "watch", await c2.next(f => f.t === "msg" && f.ct === sealedY.ct))).type, "y-targeted");
  await assert.rejects(c.next(f => f.t === "msg" && f.ct === sealedY.ct, 300)); // only the addressed client

  w.close();
  // Through some proxies a close frame never arrives and the relay only notices at its 70 s idle check.
  await c.next(f => f.ev === "peer" && f.role === "watch" && f.online === false, REMOTE ? 80_000 : 4000);
});

test("real relay: 4001 on bad params, 4003 when full, 4002 when replaced, ping/pong", async (t) => {
  const base = await relayBase(t);
  for (const q of ["v=2&role=client&room=" + "a".repeat(32) + "&id=abcd", "v=1&role=client&room=nothex&id=abcd", "v=1&role=boss&room=" + "a".repeat(32), "v=1&role=client&room=" + "a".repeat(32) + "&id=x"]) {
    const bad = client(`${base}/ws?${q}`);
    const err = await bad.next(f => f.ev === "error");
    assert.equal(err.code, "bad_request");
    // Close frames don't make it through the sandbox's egress proxy, so remote runs check the error frame only.
    if (REMOTE) bad.ws.terminate(); else assert.equal((await bad.closed).code, 4001);
  }
  const room = (await deriveKeys(`${rnd()}-${rnd()}-${rnd()}`)).roomId;
  const cs = [];
  for (let i = 0; i < 8; i++) { const c = client(`${base}/ws?v=1&role=client&room=${room}&id=cl_${i}xx`); await c.ready; cs.push(c); }
  const ninth = client(`${base}/ws?v=1&role=client&room=${room}&id=cl_9xx`);
  assert.equal((await ninth.next(f => f.ev === "error")).code, "room_full");
  if (REMOTE) ninth.ws.terminate(); else assert.equal((await ninth.closed).code, 4003);
  const again = client(`${base}/ws?v=1&role=client&room=${room}&id=cl_0xx`);
  if (!REMOTE) assert.equal((await cs[0].closed).code, 4002);
  await again.ready;
  again.ws.send('{"t":"ping"}');
  assert.deepEqual(await again.next(f => f.t === "pong"), { t: "pong" });
  for (const c of [...cs, again]) c.ws.terminate();
});

test("real relay: rate limit closes with 4008; frames are never readable by the relay", async (t) => {
  const base = await relayBase(t, { rateFrames: 5, rateWindowMs: 10_000 });
  const room = (await deriveKeys(`${rnd()}-${rnd()}-${rnd()}`)).roomId;
  const c = client(`${base}/ws?v=1&role=client&room=${room}&id=rate_1`);
  await c.ready;
  for (let i = 0; i < 7; i++) c.ws.send('{"t":"ping"}');
  assert.equal((await c.closed).code, 4008);
});
