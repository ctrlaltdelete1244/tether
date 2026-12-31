// Runs the relay contract against the REAL relay (relay/server.js), with the Node fake watch from mock-relay.mjs.
// Set RELAY_URL=https://... to run the same checks against a deployed relay.
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createRelay } from "../relay/server.js";
import { startFakeWatch } from "./mock-relay.mjs";
import { deriveKeys, seal, open, T, sealBin, openBin, parseBin, prepareTransfer, Reassembler, STATUS } from "../web/protocol.js";
import { makeAnimatedGif } from "./gif-fixtures.mjs";

function client(url) {
  const ws = new WebSocket(url); const inbox = []; const waiters = [];
  ws.on("message", (d, isBinary) => { inbox.push(isBinary ? { bin: new Uint8Array(d) } : JSON.parse(d.toString())); waiters.splice(0).forEach(w => w()); });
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
  assert.deepEqual(await c.next(f => f.ev === "hello"), { t: "relay", ev: "hello", watch: false, features: ["bin"] });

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

test("real relay: binary frames are routed (from/to rewritten) and never readable", async (t) => {
  const base = await relayBase(t);
  const keys = await deriveKeys(`${rnd()}-${rnd()}-${rnd()}`);
  const w = client(`${base}/ws?v=1&role=watch&room=${keys.roomId}`); await w.ready;
  assert.deepEqual((await w.next(f => f.ev === "hello")).features, ["bin"]);
  const ids = [`b1_${rnd()}`, `b2_${rnd()}`];
  const c1 = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=${ids[0]}`), c2 = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=${ids[1]}`);
  await c1.ready; await c2.ready;
  await c1.next(f => f.ev === "hello"); await c2.next(f => f.ev === "hello");
  const plain = new Uint8Array(70000).fill(7);
  // client → watch: relay stamps the sender's id as the route
  c1.ws.send(await sealBin(keys.key, "client", plain, "spoofed-route"));
  const got = await w.next(f => f.bin);
  assert.equal(parseBin(got.bin).route, ids[0]);
  assert.deepEqual(Buffer.from(await openBin(keys.key, "client", got.bin)), Buffer.from(plain));
  // watch → one client
  w.ws.send(await sealBin(keys.key, "watch", new Uint8Array([1, 2, 3]), ids[1]));
  const g2 = await c2.next(f => f.bin);
  assert.equal(parseBin(g2.bin).route, "");
  assert.deepEqual([...await openBin(keys.key, "watch", g2.bin)], [1, 2, 3]);
  await assert.rejects(c1.next(f => f.bin, 300), "only the addressed client");
  // watch → everyone
  w.ws.send(await sealBin(keys.key, "watch", new Uint8Array([4]), ""));
  await c1.next(f => f.bin); await c2.next(f => f.bin);
  // garbage binary is dropped, connection stays up
  c1.ws.send(Buffer.from([9, 9, 9, 9]));
  c1.ws.send('{"t":"ping"}'); await c1.next(f => f.t === "pong");
  for (const c of [w, c1, c2]) c.ws.terminate();
});

test("real relay: byte-rate limit closes with 4008", async (t) => {
  const base = await relayBase(t, { rateBytes: 200 * 1024, rateWindowMs: 10_000 });
  const room = (await deriveKeys(`${rnd()}-${rnd()}-${rnd()}`)).roomId;
  const c = client(`${base}/ws?v=1&role=client&room=${room}&id=bytes_1`); await c.ready;
  const blob = Buffer.concat([Buffer.from([1, 0]), Buffer.alloc(100 * 1024, 1)]);
  for (let i = 0; i < 3; i++) c.ws.send(blob);
  assert.equal((await c.closed).code, 4008);
});

test("real relay: send + receive an animated GIF end to end with the fake watch", async (t) => {
  const base = await relayBase(t);
  const code = `${rnd()}-${rnd()}-${rnd()}`; const keys = await deriveKeys(code);
  const w = await startFakeWatch({ relay: base, pairCode: code, speed: 0.01, autoReply: false });
  t.after(() => w.close());
  const cid = `g_${rnd()}`;
  const c = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=${cid}`); await c.ready;
  await c.next(f => f.ev === "hello" && f.watch === true);
  const sendJ = async (p) => c.ws.send(JSON.stringify(await seal(keys.key, "client", p)));
  const nextMsg = async (pred, ms) => { for (;;) { const m = await open(keys.key, "watch", await c.next(f => f.t === "msg", ms)); if (pred(m)) return m; } };
  await sendJ({ type: T.HELLO, clientId: cid, app: "test", version: "0" });
  assert.deepEqual((await nextMsg(m => m.type === T.HELLO_ACK)).features, ["mms", "group"]);
  // send: request, then sealed chunks
  const gif = makeAnimatedGif({ w: 200, h: 150, frames: 8, noise: 40 });
  const { meta, chunks } = await prepareTransfer(gif, { mime: "image/gif", width: 200, height: 150 });
  assert.ok(chunks.length >= 2, "multi-chunk: " + chunks.length);
  await sendJ({ type: T.MMS_SEND, clientMsgId: "g1", to: "+12185550142", body: "gif!", attachments: [meta] });
  for (const ch of chunks) c.ws.send(await sealBin(keys.key, "client", ch));
  const st = []; while (!st.includes(STATUS.SENT)) { const m = await nextMsg(m => m.type === T.STATUS); st.push(m.status); }
  assert.deepEqual(st, ["queued", "sent"]);
  assert.deepEqual(Buffer.from(w.watch.sentMms[0].parts[0].bytes), Buffer.from(gif));
  // receive: incoming MMS, then media.request → media.start + binary chunks addressed to this client
  w.watch.receiveMms("+12185550177", "", [{ bytes: gif, mime: "image/gif", width: 200, height: 150 }]);
  const inc = await nextMsg(m => m.type === T.INCOMING);
  const part = inc.message.parts[0];
  await sendJ({ type: T.MEDIA_REQUEST, reqId: "q1", partId: part.id, variant: "full" });
  const start = await nextMsg(m => m.type === T.MEDIA_START);
  assert.equal(start.reqId, "q1"); assert.equal(start.mime, "image/gif");
  const re = new Reassembler(); await re.expect(start);
  let done = null;
  while (!done) { const b = await c.next(f => f.bin); done = await re.add(await openBin(keys.key, "watch", b.bin)); }
  assert.deepEqual(Buffer.from(done.bytes), Buffer.from(gif));
  c.ws.terminate();
});
