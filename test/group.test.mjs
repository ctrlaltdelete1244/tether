// Group conversations (PROTOCOL.md §6): store grouping, protocol helpers, demo watch end to end.
import test from "node:test";
import assert from "node:assert/strict";
import { deriveKeys, seal, open, T, STATUS, memberKey, uniqueRecipients, splitRecipients, groupTitle } from "../web/protocol.js";
import { Store, isGroup } from "../web/store.js";
import { FakeWatch } from "../web/demo.js";

const KYLE = "+1 218 555 0142", MICAH = "(701) 555-0119", AVA = "2185550105";

test("protocol: member keys, recipients, titles", () => {
  assert.equal(memberKey([MICAH, KYLE]), "2185550142.7015550119");
  assert.equal(memberKey([KYLE, MICAH]), memberKey(["17015550119", "+12185550142"])); // order and formatting don't matter
  assert.equal(memberKey([KYLE, "+12185550142"]), "2185550142");                      // duplicates collapse
  assert.deepEqual(uniqueRecipients([KYLE, "", "218-555-0142", MICAH]), [KYLE, MICAH]);
  assert.deepEqual(splitRecipients("2185550142, 7015550119;\n2185550105 "), ["2185550142", "7015550119", "2185550105"]);
  assert.equal(groupTitle(["Kyle Voeller", "Micah Bennett"]), "Kyle, Micah");
  assert.equal(groupTitle(["Kyle", "Micah", "Ava"]), "Kyle, Micah, Ava");
  assert.equal(groupTitle(["Kyle", "Micah", "Ava", "+1 (701) 555-0188"]), "Kyle, Micah +2");
});

function groupThread(id = "77", extra = {}) {
  return { id, address: KYLE, name: "Kyle, Micah, Ava", isGroup: true, addresses: [KYLE, MICAH, AVA], names: ["Kyle Voeller", null, null],
    snippet: "lol", date: 2000, unread: 1, lastDir: "in", lastStatus: null, lastFrom: { address: KYLE, name: "Kyle Voeller" }, ...extra };
}

test("store: one group thread, 1:1 lookups never land in it", () => {
  const s = new Store();
  s.apply({ type: T.CONTACTS, contacts: [{ name: "Kyle Voeller", numbers: [KYLE] }, { name: "Micah Bennett", numbers: ["+17015550119"] }] });
  s.apply({ type: T.SYNC, threads: [groupThread(), { id: "5", address: KYLE, name: "Kyle Voeller", snippet: "hey", date: 1000, unread: 0, lastDir: "in" }] });
  const g = s.threads.get("77");
  assert.ok(isGroup(g));
  assert.equal(s.threadByAddress(KYLE).id, "5");                       // Kyle's own thread, not the group
  assert.equal(s.threadByMembers([AVA, "17015550119", KYLE]).id, "77"); // any order/format finds the group
  assert.equal(s.threadByMembers([KYLE, MICAH]), null);                 // a different group
  assert.equal(s.titleFor(g), "Kyle, Micah, 2185550105");
  assert.equal(s.senderName(g.lastFrom), "Kyle Voeller");
});

test("store: incoming group messages from different senders stay in one thread with a sender", () => {
  const s = new Store();
  s.apply({ type: T.SYNC, threads: [groupThread()] });
  s.apply({ type: T.INCOMING, message: { id: "mms:1", threadId: "77", address: KYLE, body: "who's in", date: 3000, dir: "in", group: true, from: { address: KYLE, name: "Kyle" } }, thread: groupThread("77", { date: 3000 }) });
  s.apply({ type: T.INCOMING, message: { id: "mms:2", threadId: "77", address: MICAH, body: "me", date: 4000, dir: "in", group: true, from: { address: MICAH, name: null } }, thread: groupThread("77", { date: 4000 }) });
  assert.equal(s.threads.size, 1);
  const list = s.messages.get("77");
  assert.deepEqual(list.map(m => m.from.address), [KYLE, MICAH]);
  assert.equal(s.threads.get("77").lastFrom.address, MICAH);
  assert.equal(s.threads.get("77").snippet, "me");
});

test("store: replying in a group sends one mms.send to every member", () => {
  const s = new Store({ uid: () => "c1" });
  s.apply({ type: T.SYNC, threads: [groupThread()] });
  const { threadId, payload } = s.addOutgoing([KYLE, MICAH, AVA], "omw");
  assert.equal(threadId, "77");
  assert.deepEqual(payload, { type: T.MMS_SEND, clientMsgId: "c1", to: [KYLE, MICAH, AVA], body: "omw", attachments: [] });
  // one person is still a plain sms.send
  assert.equal(s.addOutgoing(KYLE, "hi").payload.type, T.SEND);
  // picture to a group
  const r = s.addOutgoingMms([KYLE, MICAH, AVA], "", [{ meta: { xfer: "x", size: 1 }, url: "blob:x", mime: "image/jpeg" }]);
  assert.deepEqual(r.payload.to, [KYLE, MICAH, AVA]);
  assert.equal(r.threadId, "77");
});

test("store: new group gets a provisional thread, then moves to the watch's id; a virtual id folds into the real one", () => {
  const s = new Store({ uid: () => "c2" });
  const { threadId, payload } = s.addOutgoing([KYLE, MICAH], "group test");
  assert.equal(threadId, "new:g:2185550142.7015550119");
  assert.ok(isGroup(s.threads.get(threadId)));
  s.apply({ type: T.STATUS, clientMsgId: payload.clientMsgId, threadId: "g:2185550142.7015550119", msgId: "pending:c2", status: STATUS.QUEUED,
    thread: { id: "g:2185550142.7015550119", address: KYLE, isGroup: true, addresses: [KYLE, MICAH], snippet: "", date: 1, unread: 0 } });
  assert.ok(!s.threads.has(threadId));
  assert.equal(s.messages.get("g:2185550142.7015550119").length, 1);
  // later the watch reports the group under a real Android thread id: the old virtual copy is folded in
  s.apply({ type: T.SYNC, threads: [{ id: "90", address: KYLE, isGroup: true, addresses: [MICAH, KYLE], snippet: "group test", date: 5, unread: 0, lastDir: "out" }] });
  assert.ok(!s.threads.has("g:2185550142.7015550119"));
  assert.equal(s.messages.get("90").length, 1);
});

test("store: read marks still work for group threads", () => {
  const saved = [];
  const s = new Store({ saveReadMarks: (m) => saved.push({ ...m }) });
  s.apply({ type: T.SYNC, threads: [groupThread("77", { unread: 3, date: 9000 })] });
  assert.equal(s.threads.get("77").unread, 3);
  assert.ok(s.markRead("77"));
  assert.equal(saved.at(-1)["77"], 9000);
  const s2 = new Store({ readMarks: saved.at(-1) });
  s2.apply({ type: T.SYNC, threads: [groupThread("77", { unread: 3, date: 9000 })] });
  assert.equal(s2.threads.get("77").unread, 0);
});

// ---- demo watch end to end ----
function harness() {
  let now = Date.UTC(2026, 11, 31, 18, 0, 0);
  const queue = [];
  const timers = { setTimeout: (fn, ms) => queue.push({ at: now + ms, fn }) };
  const watch = new FakeWatch({ now: () => now, timers, autoReply: true });
  const store = new Store({ now: () => now });
  const keyP = deriveKeys("DEMO-TEST-1234");
  const pending = [];
  watch.emit = (p) => pending.push((async () => { const k = (await keyP).key; store.apply(await open(k, "watch", await seal(k, "watch", p))); })());
  const send = async (p) => { const k = (await keyP).key; watch.handle(await open(k, "client", JSON.parse(JSON.stringify(await seal(k, "client", p))))); await Promise.all(pending); };
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) { queue.sort((a, b) => a.at - b.at); const n = queue[0]; if (!n || n.at > end) break; queue.shift(); now = n.at; n.fn(); await Promise.all(pending); }
    now = end;
  };
  return { watch, store, send, advance };
}

test("demo: group thread syncs, reply goes to the group, a member answers in the same thread", async () => {
  const { watch, store, send, advance } = harness();
  await send({ type: T.HELLO, clientId: "t" });
  await send({ type: T.SYNC_REQUEST, limit: 50 });
  await send({ type: T.CONTACTS_REQUEST });
  assert.ok(store.watch.features.includes("group"));
  const g = store.sortedThreads().find(isGroup);
  assert.ok(g, "demo has a group thread");
  assert.equal(g.addresses.length, 3);
  assert.equal(store.titleFor(g), "Sam, Jordan, Ava");
  assert.equal(g.lastFrom && store.senderName(g.lastFrom), "Sam Carter");
  await send({ type: T.THREAD_REQUEST, threadId: g.id, limit: 50 });
  const senders = new Set(store.messages.get(g.id).filter(m => m.dir === "in").map(m => m.from.address));
  assert.equal(senders.size, 3);
  const before = store.threads.size;
  const { payload } = store.addOutgoing(g.addresses, "see you there");
  await send(payload);
  assert.deepEqual(watch.sentGroup.at(-1).to, g.addresses);
  await advance(10_000);
  assert.equal(store.threads.size, before, "no per-sender threads appear");
  const last = store.messages.get(g.id).at(-1);
  assert.equal(last.dir, "in"); assert.ok(last.from && g.addresses.includes(last.from.address));
  assert.equal(store.messages.get(g.id).find(m => m.body === "see you there").status, STATUS.SENT);
});

test("demo: starting a new group by entering several numbers", async () => {
  const { watch, store, send } = harness();
  await send({ type: T.HELLO, clientId: "t" });
  await send({ type: T.SYNC_REQUEST, limit: 50 });
  const { threadId, payload } = store.addOutgoing(splitRecipients("701 555 0188, 218 555 0121"), "new group");
  assert.ok(threadId.startsWith("new:g:"));
  await send(payload);
  const t = [...store.threads.values()].find(x => isGroup(x) && memberKey(x.addresses) === "2185550121.7015550188");
  assert.ok(t && !t.id.startsWith("new:"));
  assert.equal(store.messages.get(t.id).length, 1);
  watch.receiveGroup(t.addresses, "+1 701 555 0188", "hi all");
  await new Promise(r => setTimeout(r, 50)); // frames are sealed/opened asynchronously
  assert.equal(store.messages.get(t.id).length, 2);
});
