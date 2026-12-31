// Exercises the relay contract with the mock relay: a Node fake watch + a raw client socket.
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { startRelay, startFakeWatch } from "./mock-relay.mjs";
import { deriveKeys, seal, open, T } from "../web/protocol.js";

function client(url) {
  const ws = new WebSocket(url); const inbox = []; const waiters = [];
  ws.on("message", (d) => { const f = JSON.parse(d.toString()); inbox.push(f); waiters.splice(0).forEach(w => w()); });
  const next = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    for (;;) {
      const i = inbox.findIndex(pred); if (i >= 0) return inbox.splice(i, 1)[0];
      if (Date.now() > end) throw new Error("timeout waiting for frame");
      await new Promise(r => { waiters.push(r); setTimeout(r, 50); });
    }
  };
  return { ws, next, ready: new Promise((r, j) => { ws.once("open", r); ws.once("error", j); }), closed: new Promise(r => ws.once("close", (c, why) => r({ code: c, why: String(why) }))) };
}

test("relay pairs client with watch, forwards sealed frames only, reports presence", async (t) => {
  const relay = await startRelay({ serveWeb: false });
  t.after(() => relay.close());
  const base = `ws://127.0.0.1:${relay.port}`;
  const code = "TEST-WXYZ-0001";
  const keys = await deriveKeys(code);

  const c = client(`${base}/ws?v=1&role=client&room=${keys.roomId}&id=c_test1`);
  await c.ready;
  assert.deepEqual(await c.next(f => f.ev === "hello"), { t: "relay", ev: "hello", watch: false, features: ["bin"] });

  const w = await startFakeWatch({ relay: base, pairCode: code, speed: 0.01 });
  t.after(() => w.close());
  await c.next(f => f.ev === "peer" && f.online === true);

  c.ws.send(JSON.stringify(await seal(keys.key, "client", { type: T.SYNC_REQUEST })));
  const sync = await open(keys.key, "watch", await c.next(f => f.t === "msg"));
  assert.equal(sync.type, T.SYNC);
  assert.ok(sync.threads.length > 3);

  c.ws.send(JSON.stringify(await seal(keys.key, "client", { type: T.SEND, clientMsgId: "m1", to: "+12185550142", body: "secret words here" })));
  const statuses = [];
  while (!statuses.includes("delivered")) statuses.push((await open(keys.key, "watch", await c.next(f => f.t === "msg"))).status);
  assert.deepEqual(statuses.filter(Boolean), ["queued", "sent", "delivered"]);
  assert.ok(relay.stats.seen.every(raw => !raw.includes("secret words")), "relay never sees plaintext");

  w.close();
  await c.next(f => f.ev === "peer" && f.online === false);
});

test("relay rejects bad pairing parameters and wrong keys can't read", async (t) => {
  const relay = await startRelay({ serveWeb: false });
  t.after(() => relay.close());
  const base = `ws://127.0.0.1:${relay.port}`;
  const bad = client(`${base}/ws?v=1&role=client&room=nothex&id=c_x1`);
  assert.equal((await bad.closed).code, 4001);

  const code = "TEST-WXYZ-0002";
  const right = await deriveKeys(code), wrong = await deriveKeys("TEST-WXYZ-0003");
  const w = await startFakeWatch({ relay: base, pairCode: code, speed: 0.01 });
  t.after(() => w.close());
  const c = client(`${base}/ws?v=1&role=client&room=${right.roomId}&id=c_test2`);
  await c.ready; await c.next(f => f.ev === "hello" && f.watch === true);
  // a client using the wrong key in the right room: the watch ignores it (no reply)
  c.ws.send(JSON.stringify(await seal(wrong.key, "client", { type: T.SYNC_REQUEST })));
  await assert.rejects(c.next(f => f.t === "msg", 500));
  c.ws.send('{"t":"ping"}');
  assert.deepEqual(await c.next(f => f.t === "pong"), { t: "pong" });
});
