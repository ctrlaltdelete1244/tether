// Pictures & GIFs: binary framing, chunk reassembly, GIF shrinking, and the fake watch's MMS flow (no browser needed).
import test from "node:test";
import assert from "node:assert/strict";
import { deriveKeys, sealBin, openBin, parseBin, makeChunk, parseChunk, prepareTransfer, Reassembler, sha256Hex, CHUNK_BYTES, T, STATUS } from "../web/protocol.js";
import { compressGif, decodeGif, attachmentBudget, sniffMime } from "../web/imaging.js";
import { Store } from "../web/store.js";
import { FakeWatch } from "../web/demo.js";
import { Media } from "../web/media.js";
import { makeAnimatedGif } from "./gif-fixtures.mjs";

test("binary frames: route header, AES-GCM with bin AAD, role separation", async () => {
  const { key } = await deriveKeys("7K2M-9QXA-4TPD");
  const other = (await deriveKeys("7K2M-9QXA-4TPE")).key;
  const plain = makeChunk("00112233445566778899aabbccddeeff", 2, 5, new Uint8Array([9, 8, 7]));
  const f = await sealBin(key, "watch", plain, "c_abc123");
  assert.equal(f[0], 1); assert.equal(parseBin(f).route, "c_abc123");
  const back = parseChunk(await openBin(key, "watch", f));
  assert.deepEqual([back.xfer, back.index, back.total, [...back.data]], ["00112233445566778899aabbccddeeff", 2, 5, [9, 8, 7]]);
  await assert.rejects(openBin(key, "client", f), "role is bound into the AAD");
  await assert.rejects(openBin(other, "watch", f), "wrong key");
  const t = f.slice(); t[t.length - 1] ^= 1; await assert.rejects(openBin(key, "watch", t), "tamper");
  assert.equal(parseBin(new Uint8Array([2, 0, 1, 2])), null);
  // the plaintext bytes never appear in the frame
  const big = new Uint8Array(4000).fill(0x41);
  const fb = await sealBin(key, "client", makeChunk("00112233445566778899aabbccddeeff", 0, 1, big));
  assert.ok(!Buffer.from(fb).toString("latin1").includes("AAAAAAAAAAAAAAAA"));
});

test("transfers split into 64 KiB chunks and reassemble in any order, verifying SHA-256", async () => {
  const bytes = new Uint8Array(CHUNK_BYTES * 3 + 123); for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 255;
  const { meta, chunks } = await prepareTransfer(bytes, { mime: "image/jpeg" });
  assert.equal(meta.chunks, 4); assert.equal(chunks.length, 4); assert.equal(meta.sha256, await sha256Hex(bytes));
  const re = new Reassembler();
  assert.equal(await re.add(chunks[3]), null);
  assert.equal(await re.add(chunks[1]), null);
  assert.equal(await re.expect(meta), null);
  assert.equal(await re.add(chunks[1]), null, "duplicates ignored");
  assert.equal(await re.add(chunks[0]), null);
  const done = await re.add(chunks[2]);
  assert.deepEqual(Buffer.from(done.bytes), Buffer.from(bytes));
  // corrupted checksum → rejected
  const re2 = new Reassembler(); const errs = []; re2.onerror = (x, why) => errs.push(why);
  await re2.expect({ ...meta, sha256: "0".repeat(64) });
  for (const c of chunks) await re2.add(c);
  assert.deepEqual(errs, ["checksum"]);
  // size cap
  const re3 = new Reassembler({ maxBytes: 1000 });
  await assert.rejects(re3.expect({ ...meta }), /too big/);
});

test("GIFs shrink to fit the MMS budget and stay animated", async () => {
  const gif = makeAnimatedGif({ w: 320, h: 240, frames: 24 });
  assert.equal(sniffMime(gif), "image/gif");
  assert.ok(gif.length > 600 * 1024, "fixture is big: " + gif.length);
  for (const maxBytes of [300 * 1024, 100 * 1024, 40 * 1024]) {
    const budget = attachmentBudget(maxBytes, 1, "caption");
    const r = await compressGif(gif, budget);
    assert.ok(!r.still, "stays animated at " + maxBytes);
    assert.ok(r.bytes.length <= budget, `${r.bytes.length} <= ${budget}`);
    const d = await decodeGif(r.bytes);
    assert.ok(d.frames.length >= 2, "still has frames: " + d.frames.length);
    assert.equal(d.origFrames, r.frames);
    const totalDelay = d.frames.reduce((n, f) => n + f.delay, 0);
    assert.ok(Math.abs(totalDelay - 24 * 80) <= 24 * 10 + 20, "animation keeps its length when frames are dropped: " + totalDelay);
  }
  // a small GIF is passed through untouched
  const small = makeAnimatedGif({ w: 60, h: 40, frames: 4, noise: 0 });
  const r = await compressGif(small, 300 * 1024);
  assert.equal(r.untouched, true); assert.equal(r.bytes, small);
  // impossible budget → still-frame fallback with a note for the user
  const imp = await compressGif(gif, 1500);
  assert.equal(imp.still, true); assert.match(imp.note, /still frame/);
});

function wire() {
  // Fake watch ↔ store/media without a relay (the relay path is covered in relay-server.test.mjs).
  const store = new Store(); const watch = new FakeWatch({ speed: 0.01, autoReply: false, mmsMaxBytes: 300 * 1024 });
  let media;
  const send = async (p) => setTimeout(() => watch.handle(JSON.parse(JSON.stringify(p)), "c1"), 1);
  watch.emit = (p) => { const q = JSON.parse(JSON.stringify(p)); if (q.type === T.MEDIA_START || q.type === T.MEDIA_ERROR) media.onMessage(q); else store.apply(q); };
  watch.emitBinary = async (plain) => media.onBinary(plain.slice());
  media = new Media({ send, canSend: () => true, makeUrl: (bytes, mime) => ({ bytes, mime }) });
  return { store, watch, media, send };
}
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); } };

test("fake watch: hello.ack advertises MMS with the carrier size limit", async () => {
  const { store, send } = wire();
  await send({ type: T.HELLO, clientId: "c1" });
  await until(() => store.watch);
  assert.deepEqual(store.watch.features, ["mms", "group"]);
  assert.equal(store.watch.mms.maxBytes, 300 * 1024);
});

test("send an animated GIF: chunks reach the watch intact, status goes queued → sent", async () => {
  const { store, watch, send } = wire();
  const gif = makeAnimatedGif({ w: 120, h: 90, frames: 6, noise: 10 });
  const { meta, chunks } = await prepareTransfer(gif, { mime: "image/gif", width: 120, height: 90, name: "x.gif" });
  const { msg, payload } = store.addOutgoingMms("+1 218 555 0142", "look", [{ meta, url: "blob:x", mime: "image/gif", width: 120, height: 90 }]);
  assert.equal(payload.type, T.MMS_SEND); assert.equal(payload.attachments[0].xfer, meta.xfer);
  assert.match(store.threads.get(msg.threadId).snippet, /look/);
  for (const c of chunks) await watch.handleBinary(c);   // chunks can arrive first…
  await send(payload);                                    // …then the request
  await until(() => msg.status === STATUS.SENT);
  assert.equal(watch.sentMms.length, 1);
  assert.deepEqual(Buffer.from(watch.sentMms[0].parts[0].bytes), Buffer.from(gif));
  const d = await decodeGif(watch.sentMms[0].parts[0].bytes); assert.equal(d.frames.length, 6);
  assert.match(msg.id, /^mms:/); assert.ok(msg.parts[0].local);
  assert.equal(store.pending.has(msg.clientMsgId), false, "MMS 'sent' is final (no delivery reports)");
});

test("too-big MMS is refused by the watch with a plain message", async () => {
  const { store, send } = wire();
  const big = new Uint8Array(400 * 1024);
  const { meta } = await prepareTransfer(big, { mime: "image/jpeg" });
  const { msg, payload } = store.addOutgoingMms("+1 218 555 0142", "", [{ meta, url: "blob:y", mime: "image/jpeg" }]);
  await send(payload);
  await until(() => msg.status === STATUS.FAILED);
  assert.equal(msg.error.code, "mms_too_big"); assert.match(msg.error.message, /carrier allows 300 KB/);
});

test("receive a picture message: parts listed, media fetched in chunks, history shows it", async () => {
  const { store, watch, media, send } = wire();
  const gif = makeAnimatedGif({ w: 100, h: 80, frames: 5, noise: 20 });
  watch.receiveMms("+1 701 555 0119", "", [{ bytes: gif, mime: "image/gif", width: 100, height: 80 }]);
  await until(() => [...store.messages.values()].flat().some(m => m.parts));
  const m = [...store.messages.values()].flat().find(m => m.parts && m.dir === "in");
  assert.equal(m.parts[0].mime, "image/gif");
  assert.match(store.threads.get(m.threadId).snippet, /GIF/);
  const e = await media.get(m.parts[0].id, "full");
  assert.deepEqual(Buffer.from(e.url.bytes), Buffer.from(gif));
  assert.equal(media.cached(m.parts[0].id, "full").mime, "image/gif");
  // unknown part → media.error → rejects
  await assert.rejects(media.get("nope", "thumb"), /isn't on the watch/);
  // history: the seeded Sam thread carries a GIF part
  await send({ type: T.THREAD_REQUEST, threadId: "3", limit: 50 });
  await until(() => store.loaded.has("3"));
  assert.ok(store.messages.get("3").some(x => x.parts && x.parts[0].id === "demo-gif-1"));
});
