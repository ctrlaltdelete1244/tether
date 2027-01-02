// Reactions over SMS (client-side only): parsing iPhone / Google Messages fallback texts, folding them into badges,
// and writing the text Tether sends. See web/reactions.js.
import test from "node:test";
import assert from "node:assert/strict";
import { parseReaction, reactionText, foldReactions, summarize, myReaction, describeReaction, quoteFor, isEmoji, emojiKey, MAX_QUOTE, QUICK } from "../web/reactions.js";
import { Store } from "../web/store.js";
import { FakeWatch } from "../web/demo.js";
import { T } from "../web/protocol.js";

const G = (emoji, text) => `\u200a\u200b${emoji}\u200b to “\u200a${text}\u200a”\u200a`; // Google Messages' exact shape

test("iOS classic tapbacks (curly and straight quotes)", () => {
  const cases = [["Liked", "👍"], ["Loved", "❤️"], ["Disliked", "👎"], ["Laughed at", "😂"], ["Emphasized", "‼️"], ["Questioned", "❓"]];
  for (const [verb, emoji] of cases) {
    assert.deepEqual(parseReaction(`${verb} “see you at 5”`), { emoji, action: "add", quote: "see you at 5", truncated: false, media: null, format: "ios" }, verb);
    assert.equal(parseReaction(`${verb} "see you at 5"`).quote, "see you at 5", verb + " straight quotes");
  }
});

test("iOS 18+ emoji tapbacks and removals", () => {
  assert.deepEqual(parseReaction("Reacted 😤 to “ugh the bus is late”"), { emoji: "😤", action: "add", quote: "ugh the bus is late", truncated: false, media: null, format: "ios-emoji" });
  assert.equal(parseReaction("Reacted 👍🏽 to “ok”").emoji, "👍🏽");            // skin tone
  assert.equal(parseReaction("Reacted 👨‍👩‍👧 to “family dinner”").emoji, "👨‍👩‍👧"); // ZWJ sequence survives cleaning
  assert.deepEqual(parseReaction("Removed 😤 from “ugh the bus is late”"), { emoji: "😤", action: "remove", quote: "ugh the bus is late", truncated: false, media: null, format: "ios-emoji" });
  const removals = { "a like": "👍", "a heart": "❤️", "a dislike": "👎", "a laugh": "😂", "an exclamation": "‼️", "an emphasis": "‼️", "a question mark": "❓", "a question": "❓" };
  for (const [words, emoji] of Object.entries(removals)) {
    const r = parseReaction(`Removed ${words} from “hello there”`);
    assert.equal(r.emoji, emoji, words); assert.equal(r.action, "remove"); assert.equal(r.quote, "hello there");
  }
  assert.equal(parseReaction("Removed a like from “ hello ”").quote, "hello"); // spaces inside the quotes
});

test("Google Messages fallback with invisible padding", () => {
  assert.deepEqual(parseReaction(G("👍", "Test 123")), { emoji: "👍", action: "add", quote: "Test 123", truncated: false, media: null, format: "google" });
  assert.equal(parseReaction(G("😂", "lol bet")).emoji, "😂");
  assert.equal(parseReaction("👍 to “Test 123”").quote, "Test 123");                   // padding already stripped
  assert.equal(parseReaction('\u200b🔥\u200b to "the moon"').quote, "the moon");        // straight quotes with the marker
  assert.equal(parseReaction("Reacted 😂 to “lol bet”").emoji, "😂");
  const rm = parseReaction("Removed 😂 from “\u200alol bet\u200a”");
  assert.equal(rm.action, "remove"); assert.equal(rm.quote, "lol bet");
  assert.equal(parseReaction("\u00a0Loved\u00a0“hi there”").emoji, "❤️");              // non-breaking spaces
});

test("pictures", () => {
  assert.deepEqual(parseReaction("Liked an image"), { emoji: "👍", action: "add", quote: null, truncated: false, media: "an image", format: "ios" });
  assert.equal(parseReaction("Loved a photo").media, "a photo");
  assert.equal(parseReaction("Laughed at a movie").emoji, "😂");
  assert.equal(parseReaction("Reacted 👍 to an image").emoji, "👍");
  assert.equal(parseReaction("Removed a heart from an image").action, "remove");
  assert.equal(parseReaction("Removed 🔥 from an image").emoji, "🔥");
});

test("truncated quotes", () => {
  const r = parseReaction("Loved “This is a really long message that got cut…”");
  assert.equal(r.truncated, true); assert.equal(r.quote, "This is a really long message that got cut");
  assert.equal(parseReaction("Liked “also cut here...”").truncated, true);
});

test("ordinary texts are not reactions", () => {
  for (const s of ["Liked it", "Loved the movie", "Reacted badly to “the news”", "Removed you from the group", "I Liked “that”?! lol",
    "to “x”", "👍", "ok 👍", 'fire to "the moon"', '🔥 to "the moon"', "Questioned everything", "Liked “”", "Removed a like from hello",
    "Reacted 👍 to hello world", "Emphasized", ""])
    assert.equal(parseReaction(s), null, JSON.stringify(s));
  assert.equal(parseReaction(null), null);
});

test("isEmoji / emojiKey", () => {
  for (const e of ["👍", "❤️", "❤", "‼️", "❓", "🇺🇸", "👍🏽", "1️⃣"]) assert.ok(isEmoji(e), e);
  for (const e of ["a", "ok", "é", "да", "好", "1", "", "!!"]) assert.ok(!isEmoji(e), e);
  assert.equal(emojiKey("❤️"), emojiKey("❤"));
  assert.equal(emojiKey("❗"), emojiKey("‼️"));
});

test("reactionText: Google shape for text, iPhone wording for pictures, long quotes cut", () => {
  assert.equal(reactionText("👍", { body: "Test 123" }), G("👍", "Test 123"));
  assert.equal(reactionText("😮", { body: "  spaced  " }), G("😮", "spaced"));
  assert.equal(reactionText("👍", { body: "Test 123" }, true), "Removed 👍 from “\u200aTest 123\u200a”");
  assert.equal(reactionText("❤️", { body: "", parts: [{ mime: "image/gif" }] }), "Reacted ❤️ to an image");
  assert.equal(reactionText("❤️", { parts: [{ mime: "video/mp4" }] }, true), "Removed ❤️ from a movie");
  const long = "x".repeat(MAX_QUOTE + 50);
  const q = quoteFor(long);
  assert.equal([...q].length, MAX_QUOTE); assert.ok(q.endsWith("…"));
  assert.equal(quoteFor("😀".repeat(MAX_QUOTE + 5)).endsWith("…"), true); // cut by characters, never mid-emoji
  assert.ok(!quoteFor("😀".repeat(MAX_QUOTE + 5)).includes("\ud83d…"));
  // round trip: everything Tether sends parses back
  for (const e of QUICK) {
    const add = parseReaction(reactionText(e, { body: "round trip" }));
    assert.equal(add.emoji, e); assert.equal(add.action, "add"); assert.equal(add.quote, "round trip");
    const rm = parseReaction(reactionText(e, { body: "round trip" }, true));
    assert.equal(rm.emoji, e); assert.equal(rm.action, "remove");
  }
  const cut = parseReaction(reactionText("👍", { body: long }));
  assert.equal(cut.truncated, true);
});

// ---------- folding ----------
const SAM = "+1 701 555 0119", AVA = "+1 218 555 0105", JORDAN = "+1 218 555 0163";
let n = 0;
const out = (body, date, extra = {}) => ({ id: "o" + (++n), body, date, dir: "out", status: "delivered", ...extra });
const inn = (body, date, from = SAM, extra = {}) => ({ id: "i" + (++n), body, date, dir: "in", address: from, ...extra });
const gin = (body, date, from, name) => inn(body, date, from, { from: { address: from, name }, group: true });

test("fold: exact match to the most recent earlier message", () => {
  const a = out("see you at 5", 1), b = inn("ok", 2), c = out("see you at 5", 3), r = inn("Loved “see you at 5”", 4);
  const { hidden, reactions } = foldReactions([a, b, c, r]);
  assert.ok(hidden.has(r));
  assert.equal(reactions.get(a), undefined);
  assert.deepEqual(reactions.get(c).map(x => x.emoji), ["❤️"]);
  assert.equal(reactions.get(c)[0].who.self, false);
});

test("fold: prefix match for cut quotes, exact beats prefix", () => {
  const long = out("This is a really long message about the robot autonomous route that goes on", 1);
  const r1 = inn("Liked “This is a really long message about the robot…”", 2);
  let f = foldReactions([long, r1]);
  assert.equal(f.reactions.get(long)[0].emoji, "👍");
  // iPhone quoted it whole but trimmed differently: no ellipsis, still a prefix ≥ 6 chars
  const r2 = inn("Reacted 🔥 to “This is a really long”", 3);
  f = foldReactions([long, r2]);
  assert.equal(f.reactions.get(long)[0].emoji, "🔥");
  // exact beats a newer prefix match
  const short = out("see you", 1), longer = out("see you tomorrow at the shop", 2), r3 = inn("Liked “see you”", 3);
  f = foldReactions([short, longer, r3]);
  assert.ok(f.reactions.get(short)); assert.ok(!f.reactions.get(longer));
  // too short to guess a prefix from
  const r4 = inn("Liked “see…”", 4);
  f = foldReactions([longer, r4]);
  assert.ok(!f.hidden.has(r4));
});

test("fold: curly vs straight quotes, case and whitespace", () => {
  const a = out("Bring the   spare battery", 1);
  const f = foldReactions([a, inn('Emphasized "bring the spare battery"', 2)]);
  assert.equal(f.reactions.get(a)[0].emoji, "‼️");
});

test("fold: no match stays a normal bubble; a reaction never targets a later message", () => {
  const r = inn("Loved “something we never said”", 1), a = out("something we never said", 2);
  const f = foldReactions([r, a]);
  assert.equal(f.hidden.size, 0); assert.equal(f.reactions.size, 0);
});

test("fold: removal takes off that sender's reaction only", () => {
  const a = gin("who's coming saturday", 1, JORDAN, "Jordan");
  const list = [a, gin("Liked “who's coming saturday”", 2, SAM, "Sam"), gin(G("😂", "who's coming saturday"), 3, AVA, "Ava"),
    out(G("👍", "who's coming saturday"), 4), gin("Removed a like from “who's coming saturday”", 5, SAM, "Sam")];
  const f = foldReactions(list);
  assert.equal(f.hidden.size, 4);
  const s = summarize(f.reactions.get(a));
  assert.deepEqual(s.map(g => [g.emoji, g.count, g.who.map(w => w.name || (w.self ? "me" : "?"))]), [["😂", 1, ["Ava"]], ["👍", 1, ["me"]]]);
  assert.equal(s[1].mine, true);
  assert.equal(myReaction(f.reactions.get(a)).emoji, "👍");
});

test("fold: a new reaction from the same person replaces the old one; group senders are counted separately", () => {
  const a = out("pizza tonight?", 1);
  const list = [a, gin("Liked “pizza tonight?”", 2, SAM, "Sam"), gin("Loved “pizza tonight?”", 3, SAM, "Sam"),
    gin("Loved “pizza tonight?”", 4, AVA, "Ava"), gin("Loved “pizza tonight?”", 5, "(218) 555-0105", "Ava")];
  const s = summarize(foldReactions(list).reactions.get(a));
  assert.deepEqual(s.map(g => [g.emoji, g.count]), [["❤️", 2]]); // Sam switched 👍→❤️; Ava's two formats of her number count once
});

test("fold: Google remaps ❤️ to 😍 — a removal naming another emoji still removes that person's reaction", () => {
  const a = out("hey", 1);
  const f = foldReactions([a, inn(G("😍", "hey"), 2), inn("Removed a heart from “hey”", 3)]);
  assert.equal(f.reactions.get(a), undefined);
  assert.equal(f.hidden.size, 2);
});

test("fold: my own reaction text (pending, then failed)", () => {
  const a = inn("can you grab milk", 1);
  const mine = out(reactionText("👍", a), 2, { status: "sending", id: null });
  let f = foldReactions([a, mine]);
  assert.ok(f.hidden.has(mine));
  assert.equal(summarize(f.reactions.get(a))[0].pending, true);
  mine.status = "failed";
  f = foldReactions([a, mine]);
  assert.ok(!f.hidden.has(mine)); // left as a bubble so it can be retried
  // tap again → removal
  mine.status = "delivered";
  f = foldReactions([a, mine, out(reactionText("👍", a, true), 3)]);
  assert.equal(f.reactions.get(a), undefined);
});

test("fold: picture reactions go to the latest picture message", () => {
  const p1 = inn("", 1, SAM, { parts: [{ id: "x", mime: "image/jpeg" }] }), t = out("nice", 2), p2 = out("", 3, { parts: [{ id: "y", mime: "image/gif" }] });
  const f = foldReactions([p1, t, p2, inn("Laughed at an image", 4)]);
  assert.equal(f.reactions.get(p2)[0].emoji, "😂");
  const none = foldReactions([t, inn("Liked an image", 5)]);
  assert.equal(none.hidden.size, 0); // no picture → stays text
});

test("describeReaction for snippets and notifications", () => {
  assert.equal(describeReaction(G("👍", "Test 123")), "Reacted 👍 to “Test 123”");
  assert.equal(describeReaction("Removed a heart from “hey”"), "Removed ❤️ from “hey”");
  assert.equal(describeReaction("Liked an image"), "Reacted 👍 to an image");
  assert.equal(describeReaction("hello"), null);
});

test("store + demo watch: reacting sends a plain text through the existing send path (1:1 and group)", async () => {
  const watch = new FakeWatch({ autoReply: false, timers: { setTimeout: (fn) => fn() } });
  const s = new Store();
  watch.emit = (p) => s.apply(JSON.parse(JSON.stringify(p)));
  watch.handle({ type: T.SYNC_REQUEST, limit: 60 });
  const group = [...s.threads.values()].find(t => t.isGroup);
  watch.handle({ type: T.THREAD_REQUEST, threadId: group.id, limit: 60 });
  const target = s.messages.get(group.id).find(m => m.body === "lol bet");
  const { payload } = s.addOutgoing([...group.addresses], reactionText("😂", target));
  assert.equal(payload.type, T.MMS_SEND);
  assert.deepEqual(payload.attachments, []);
  watch.handle(payload);
  const f = foldReactions(s.messages.get(group.id));
  assert.ok(summarize(f.reactions.get(target)).some(g => g.emoji === "😂" && g.mine));
  // the seeded demo reactions fold too
  assert.ok([...f.reactions.values()].flat().some(r => !r.who.self));
});
