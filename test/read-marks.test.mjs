import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../web/store.js";
import { T } from "../web/protocol.js";

const th = (o) => ({ id: "7", address: "+12185550100", snippet: "x", date: 1000, unread: 5, lastDir: "in", ...o });

test("read in browser stays read after a re-sync (watch can't clear unread)", () => {
  let saved = null;
  const s = new Store({ saveReadMarks: (m) => { saved = { ...m }; } });
  s.apply({ type: T.SYNC, threads: [th()] });
  assert.equal(s.threads.get("7").unread, 5);
  s.markRead("7");
  assert.equal(saved["7"], 1000);
  s.apply({ type: T.SYNC, threads: [th()] });
  assert.equal(s.threads.get("7").unread, 0);
  const s2 = new Store({ readMarks: saved });
  s2.apply({ type: T.SYNC, threads: [th()] });
  assert.equal(s2.threads.get("7").unread, 0, "persists across reloads");
});
test("new messages after reading count only themselves", () => {
  const s = new Store({ readMarks: { "7": 1000 } });
  s.apply({ type: T.SYNC, threads: [th()] });
  s.apply({ type: T.INCOMING, thread: th({ date: 2000, unread: 6 }), message: { id: "s9", threadId: "7", address: "+12185550100", body: "hi", date: 2000, dir: "in", read: false } });
  assert.equal(s.threads.get("7").unread, 1);
  s.apply({ type: T.SYNC, threads: [th({ date: 2000, unread: 6 })] });
  assert.equal(s.threads.get("7").unread, 1);
});
test("never-opened threads still show the watch's count", () => {
  const s = new Store();
  s.apply({ type: T.SYNC, threads: [th({ unread: 3 })] });
  assert.equal(s.threads.get("7").unread, 3);
});
