// Run: node --test test/   (Node 18+; no dependencies)
import test from "node:test";
import assert from "node:assert/strict";
import { normalizePairCode, formatPairCode, generatePairCode, deriveKeys, seal, open, smsSegments, phoneKey, T, STATUS } from "../web/protocol.js";
import { Store } from "../web/store.js";
import { FakeWatch } from "../web/demo.js";
import { relayUrls } from "../web/transport.js";

test("pair codes normalise and format", () => {
  assert.equal(normalizePairCode("7k2m-9qxa-4tpd"), "7K2M9QXA4TPD");
  assert.equal(normalizePairCode(" 7K2M 9QXA 4TPO "), "7K2M9QXA4TP0"); // O -> 0
  assert.equal(normalizePairCode("IL00-0000-0000"), "110000000000");
  assert.equal(normalizePairCode("short"), null);
  assert.equal(normalizePairCode("7K2M-9QXA-4TP!"), null);
  assert.equal(formatPairCode("7K2M9QXA4TPD"), "7K2M-9QXA-4TPD");
  for (let i = 0; i < 50; i++) assert.ok(normalizePairCode(generatePairCode()));
});

test("key derivation is deterministic and separates rooms", async () => {
  const a = await deriveKeys("7K2M-9QXA-4TPD");
  const b = await deriveKeys("7k2m9qxa4tpd");
  const c = await deriveKeys("7K2M-9QXA-4TPE");
  assert.equal(a.roomId, b.roomId);
  assert.equal(a.keyB64, b.keyB64);
  assert.notEqual(a.roomId, c.roomId);
  assert.match(a.roomId, /^[0-9a-f]{32}$/);
  assert.ok(!a.roomId.includes(a.keyB64));
});

test("seal/open round-trips and rejects wrong key, wrong role, tampering", async () => {
  const k = await deriveKeys("AAAA-BBBB-CCCC");
  const other = await deriveKeys("AAAA-BBBB-CCCD");
  const f = await seal(k.key, "client", { type: T.SEND, body: "héllo 👋" });
  assert.equal(f.t, "msg");
  assert.ok(!JSON.stringify(f).includes("llo"));
  assert.deepEqual(await open(k.key, "client", f), { type: T.SEND, body: "héllo 👋" });
  await assert.rejects(open(other.key, "client", f));
  await assert.rejects(open(k.key, "watch", f)); // reflection blocked by AAD
  const bad = { ...f, ct: f.ct.slice(0, -4) + (f.ct.endsWith("AAAA") ? "BBBB" : "AAAA") };
  await assert.rejects(open(k.key, "client", bad));
});

test("SMS segment counting", () => {
  assert.deepEqual(smsSegments("").segments, 0);
  assert.equal(smsSegments("a".repeat(160)).segments, 1);
  assert.equal(smsSegments("a".repeat(161)).segments, 2);
  assert.equal(smsSegments("a".repeat(306)).segments, 2);
  assert.equal(smsSegments("a".repeat(307)).segments, 3);
  assert.equal(smsSegments("hi 👋").encoding, "UCS-2");
  assert.equal(smsSegments("x".repeat(71) + "é€").encoding, "GSM-7"); // é and € are GSM-7 (€ is extension)
  assert.equal(smsSegments("ł".repeat(71)).segments, 2);
  assert.equal(smsSegments("[]".repeat(80)).units, 320);
});

test("phone keys match across formats", () => {
  assert.equal(phoneKey("+1 (218) 555-0142"), phoneKey("2185550142"));
  assert.equal(phoneKey("72975"), "72975");
  assert.deepEqual(relayUrls("tether-relay.onrender.com/"), { http: "https://tether-relay.onrender.com", ws: "wss://tether-relay.onrender.com" });
  assert.deepEqual(relayUrls("http://localhost:8080"), { http: "http://localhost:8080", ws: "ws://localhost:8080" });
});

// ---- end to end: Store <-> encrypted frames <-> FakeWatch, with a fake clock ----
function harness() {
  let now = Date.UTC(2026, 11, 30, 18, 0, 0);
  const queue = [];
  const timers = { setTimeout: (fn, ms) => queue.push({ at: now + ms, fn }) };
  const watch = new FakeWatch({ now: () => now, timers, autoReply: true });
  const store = new Store({ now: () => now });
  let keyP = deriveKeys("DEMO-TEST-1234");
  const pending = [];
  watch.emit = (p) => pending.push((async () => { const k = (await keyP).key; store.apply(await open(k, "watch", await seal(k, "watch", p))); })());
  const send = async (p) => { const k = (await keyP).key; watch.handle(await open(k, "client", JSON.parse(JSON.stringify(await seal(k, "client", p))))); await Promise.all(pending); };
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (!next || next.at > end) break;
      queue.shift(); now = next.at; next.fn(); await Promise.all(pending);
    }
    now = end;
  };
  return { watch, store, send, advance, get now() { return now; } };
}

test("sync, contacts, thread fetch", async () => {
  const { store, send } = harness();
  await send({ type: T.HELLO, clientId: "t" });
  await send({ type: T.SYNC_REQUEST, limit: 50 });
  await send({ type: T.CONTACTS_REQUEST });
  assert.equal(store.watch.perms.send, true);
  assert.ok(store.synced);
  const threads = store.sortedThreads();
  assert.ok(threads.length >= 5);
  assert.equal(store.nameFor(threads[0].address), "Mom"); // newest first
  assert.equal(threads[0].unread, 1);
  assert.ok(store.contacts.length >= 7);
  await send({ type: T.THREAD_REQUEST, threadId: threads[0].id, limit: 2 });
  assert.equal(store.messages.get(threads[0].id).length, 2);
  assert.equal(store.hasMore.get(threads[0].id), true);
  const before = store.messages.get(threads[0].id)[0].date;
  await send({ type: T.THREAD_REQUEST, threadId: threads[0].id, before, limit: 50 });
  assert.equal(store.messages.get(threads[0].id).length, 4);
  assert.equal(store.hasMore.get(threads[0].id), false);
});

test("send to existing thread: queued -> sent -> delivered, then auto reply arrives", async () => {
  const h = harness();
  const { store, send, advance } = h;
  await send({ type: T.SYNC_REQUEST }); await send({ type: T.CONTACTS_REQUEST });
  const mom = store.sortedThreads().find(t => store.nameFor(t.address) === "Mom");
  const incoming = [];
  store.on((k, d) => k === "incoming" && incoming.push(d));
  const { threadId, payload } = store.addOutgoing(mom.address, "Yes I'll get milk");
  assert.equal(threadId, mom.id);
  const local = store.messages.get(mom.id).at(-1);
  assert.equal(local.status, "sending");
  await send(payload);
  assert.equal(local.status, STATUS.QUEUED);
  assert.ok(local.id);
  await advance(800);
  assert.equal(local.status, STATUS.SENT);
  await advance(1500);
  assert.equal(local.status, STATUS.DELIVERED);
  assert.equal(store.threads.get(mom.id).lastStatus, STATUS.DELIVERED);
  await advance(7000);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].thread.id, mom.id);
  assert.equal(store.threads.get(mom.id).lastDir, "in");
});

test("send to a new number creates a provisional thread that is re-keyed to the watch's thread id", async () => {
  const { store, send, advance } = harness();
  await send({ type: T.SYNC_REQUEST });
  const rekeys = [];
  store.on((k, d) => k === "rekey" && rekeys.push(d));
  const { threadId, payload } = store.addOutgoing("(701) 555-0199", "hey it's Daniel");
  assert.ok(threadId.startsWith("new:"));
  await send(payload);
  assert.equal(rekeys.length, 1);
  assert.equal(rekeys[0].from, threadId);
  const real = rekeys[0].to;
  assert.ok(!store.threads.has(threadId));
  assert.equal(store.messages.get(real).length, 1);
  await advance(3000);
  assert.equal(store.messages.get(real)[0].status, STATUS.DELIVERED);
  // a later send to the same number reuses the real thread
  assert.equal(store.addOutgoing("+17015550199", "again").threadId, real);
});

test("failed send surfaces the watch's error and never downgrades", async () => {
  const { store, send, advance } = harness();
  await send({ type: T.SYNC_REQUEST });
  const { payload } = store.addOutgoing("+1 555 555 0000", "this fails");
  await send(payload);
  await advance(1000);
  const tid = [...store.threads.values()].find(t => phoneKey(t.address).endsWith("0000")).id;
  const m = store.messages.get(tid).at(-1);
  assert.equal(m.status, STATUS.FAILED);
  assert.equal(m.error.code, "generic_failure");
  assert.match(m.error.message, /Samsung/);
  // a late "sent" for the same id must not resurrect it
  store.apply({ type: T.STATUS, clientMsgId: payload.clientMsgId, status: STATUS.SENT });
  assert.equal(m.status, STATUS.FAILED);
});

test("incoming from an unknown number creates a thread; mark read clears unread", async () => {
  const { store, send, watch } = harness();
  await send({ type: T.SYNC_REQUEST });
  const n = store.threads.size;
  watch.receive("+1 612 555 0111", "Hi, is this Daniel?");
  await new Promise(r => setTimeout(r, 30));
  assert.equal(store.threads.size, n + 1);
  const t = store.threadByAddress("6125550111");
  assert.equal(t.unread, 1);
  assert.ok(store.markRead(t.id));
  assert.equal(store.threads.get(t.id).unread, 0);
  assert.equal(store.totalUnread() >= 0, true);
});

test("local failure when the transport can't send", async () => {
  const store = new Store();
  const { payload, threadId } = store.addOutgoing("2185550142", "x");
  store.failLocal(payload.clientMsgId, "Couldn't reach the watch");
  assert.equal(store.messages.get(threadId)[0].status, STATUS.FAILED);
  assert.equal(store.threads.get(threadId).lastStatus, STATUS.FAILED);
});
