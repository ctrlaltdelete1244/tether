// Reactions over plain SMS/MMS — client-side only (no protocol or watch change).
//
// SMS has no reactions. When an iPhone or Google Messages user reacts to a text from an SMS-only number, their phone
// sends an ordinary text describing the reaction ("Loved “see you at 5”", "👍 to “see you at 5”"). This module
// recognises those texts, finds the message they quote, and turns them into badges; it also writes the text Tether sends
// when Daniel reacts. Pure logic, no DOM, so it is unit tested in Node (test/reactions.test.mjs).
//
// Formats recognised (English; quotes may be curly “…” or straight "…", and the quote may be cut short with … or ...):
//   iOS tapbacks      Liked / Loved / Disliked / Laughed at / Emphasized / Questioned “…”
//   iOS 18+ emoji     Reacted 😀 to “…”
//   iOS removals      Removed a like / a heart / a dislike / a laugh / an exclamation / an emphasis / a question mark /
//                     a question from “…”      and     Removed 😀 from “…”
//   Google Messages   \u200a\u200b👍\u200b to “\u200a…\u200a”\u200a    (invisible hair/zero-width spaces around the emoji)
//                     Removed 👍 from “…”
//   Pictures          Liked an image · Loved a photo · Reacted 👍 to an image · Removed a like from an image
//                     (also a movie / a video / a GIF / an attachment / an audio message / a sticker)

import { phoneKey } from "./protocol.js";

/** The picker's quick choices. */
export const QUICK = ["👍", "❤️", "😂", "😮", "😢", "👎", "‼️", "❓"];

const VERB_EMOJI = { "Liked": "👍", "Loved": "❤️", "Disliked": "👎", "Laughed at": "😂", "Emphasized": "‼️", "Questioned": "❓" };
const REMOVE_EMOJI = {
  "a like": "👍", "a heart": "❤️", "a dislike": "👎", "a laugh": "😂",
  "an exclamation": "‼️", "an exclamation mark": "‼️", "an emphasis": "‼️", "a question mark": "❓", "a question": "❓",
};
const MEDIA_WORDS = ["an image", "a photo", "a picture", "a movie", "a video", "a GIF", "a gif", "an attachment", "an audio message", "a sticker"];
const VERBS = Object.keys(VERB_EMOJI).join("|");
const REMOVES = Object.keys(REMOVE_EMOJI).sort((a, b) => b.length - a.length).join("|");
const MEDIA = MEDIA_WORDS.join("|");

const HAIR = "\u200a", ZW = "\u200b";
/** Longest quote Tether puts in a reaction it sends. Both iPhones and Google Messages quote the whole message (so the
 *  other phone can match it); past this the quote is cut with "…", which still matches on phones that prefix-match. */
export const MAX_QUOTE = 300;

/** Drop invisible padding (keeping ZWJ U+200D and VS16 U+FE0F so emoji survive) and normalise odd spaces. */
export function clean(s) {
  return String(s == null ? "" : s)
    .replace(/[\u200a\u200b\u200c\u200e\u200f\u2060\ufeff\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\u00a0\u2007\u2009\u202f]/g, " ")
    .trim();
}
const normWs = (s) => String(s || "").replace(/\s+/g, " ").trim();
/** Emoji identity for comparing reactions: ❤ and ❤️ (with/without VS16) are the same, ❗ and ‼️ are "emphasis". */
export function emojiKey(e) {
  const k = String(e || "").replace(/[\ufe0f\ufe0e]/g, "");
  return k === "❗" || k === "!" ? "‼" : k;
}
/** One emoji grapheme (or a short run like 🔥🔥): has a pictograph/emoji-presentation char, no letters or digits. */
export function isEmoji(s) {
  const t = String(s || "");
  if (!t || t.length > 24) return false;
  const keycaps = /[0-9#*]\ufe0f?\u20e3/g;
  const rest = t.replace(keycaps, "").replace(/\ufe0f/g, "");
  if (/[\p{L}\p{N}\s"“”]/u.test(rest)) return false;
  return keycaps.test(t) || /\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u203c\u2049]/u.test(t);
}

/** "“hi”" → {text:"hi", truncated:false}; null when it isn't a quote. */
function unquote(raw) {
  const s = String(raw || "").trim();
  if (s.length < 2) return null;
  const open = s[0], close = s[s.length - 1];
  const ok = (open === "“" && (close === "”" || close === "“")) || (open === '"' && close === '"') || (open === "”" && close === "”");
  if (!ok) return null;
  let text = s.slice(1, -1).trim();
  let truncated = false;
  if (/(…|\.\.\.)$/.test(text)) { truncated = true; text = text.replace(/\s*(…|\.\.\.)$/, ""); }
  if (!text) return null;
  return { text, truncated };
}

/**
 * Parse a text as a reaction fallback.
 * @returns null for an ordinary text, else {emoji, action:"add"|"remove", quote, truncated, media, format}
 *   quote = the quoted text (without the ellipsis) or null when the reaction is to a picture (media = "an image" …).
 *   format = "ios" | "ios-emoji" | "google" (where the wording came from).
 */
export function parseReaction(body) {
  if (body == null) return null;
  const raw = String(body);
  if (raw.length > 2000) return null;
  const google = raw.includes(ZW);
  const t = clean(raw);
  let m;
  const q = (s) => unquote(s);
  const out = (emoji, action, quoted, format, media = null) => quoted || media
    ? { emoji, action, quote: quoted ? quoted.text : null, truncated: quoted ? quoted.truncated : false, media, format } : null;

  // pictures first (no quote)
  if ((m = t.match(new RegExp(`^(${VERBS}) (${MEDIA})$`)))) return out(VERB_EMOJI[m[1]], "add", null, "ios", m[2]);
  if ((m = t.match(new RegExp(`^Reacted (\\S+) to (${MEDIA})$`))) && isEmoji(m[1])) return out(m[1], "add", null, "ios-emoji", m[2]);
  if ((m = t.match(new RegExp(`^Removed (${REMOVES}) from (${MEDIA})$`)))) return out(REMOVE_EMOJI[m[1]], "remove", null, "ios", m[2]);
  if ((m = t.match(new RegExp(`^Removed (\\S+) from (${MEDIA})$`))) && isEmoji(m[1])) return out(m[1], "remove", null, "ios-emoji", m[2]);

  // quoted text
  if ((m = t.match(new RegExp(`^(${VERBS}) ([“"][\\s\\S]*)$`)))) return out(VERB_EMOJI[m[1]], "add", q(m[2]), "ios");
  if ((m = t.match(/^Reacted (\S+) to ([“"][\s\S]*)$/)) && isEmoji(m[1])) return out(m[1], "add", q(m[2]), "ios-emoji");
  if ((m = t.match(new RegExp(`^Removed (${REMOVES}) from ([“"][\\s\\S]*)$`)))) return out(REMOVE_EMOJI[m[1]], "remove", q(m[2]), "ios");
  if ((m = t.match(/^Removed (\S+) from ([“"][\s\S]*)$/)) && isEmoji(m[1])) return out(m[1], "remove", q(m[2]), google ? "google" : "ios-emoji");
  // Google Messages: "👍 to “…”". Plain quotes are accepted only with Google's invisible marker, so a typed
  // `🔥 to "the moon"` stays a text unless it carries the marker or uses curly quotes.
  if ((m = t.match(/^(\S+) to ([“"][\s\S]*)$/)) && isEmoji(m[1]) && (google || m[2][0] === "“")) return out(m[1], "add", q(m[2]), "google");
  return null;
}

// ---------- writing Tether's own reaction texts ----------

/** The quote for a message body: whole (so phones can match it), cut with "…" past MAX_QUOTE characters. */
export function quoteFor(text) {
  const chars = [...String(text || "").trim()];
  return chars.length > MAX_QUOTE ? chars.slice(0, MAX_QUOTE - 1).join("").trimEnd() + "…" : chars.join("");
}

/**
 * The text to send for a reaction. Uses Google Messages' own SMS reaction shape
 * (\u200a\u200b👍\u200b to “\u200a…\u200a”\u200a): Google Messages turns it back into a reaction on the quoted message
 * for any emoji with no remapping (it is what it sends itself between Android phones over SMS), and the invisible marker
 * keeps it from being mistaken for a typed message. Pictures have nothing to quote, so they use the iPhone wording
 * ("Reacted 👍 to an image").
 * @param target {body, parts} the message reacted to
 */
export function reactionText(emoji, target, remove = false) {
  const body = target && target.body && String(target.body).trim();
  if (!body) {
    const what = mediaWord(target);
    return remove ? `Removed ${emoji} from ${what}` : `Reacted ${emoji} to ${what}`;
  }
  const quoted = `“${HAIR}${quoteFor(body)}${HAIR}”`;
  return remove ? `Removed ${emoji} from ${quoted}` : `${HAIR}${ZW}${emoji}${ZW} to ${quoted}${HAIR}`;
}
function mediaWord(m) {
  const p = (m && m.parts && m.parts[0]) || {};
  const mime = String(p.mime || "");
  if (/^video\//.test(mime)) return "a movie";
  if (/^audio\//.test(mime)) return "an audio message";
  if (mime && !/^image\//.test(mime)) return "an attachment";
  return "an image";
}

// ---------- folding reaction texts into badges ----------

function isPictureMsg(m, word) {
  if (!m.parts || !m.parts.length) return false;
  const mimes = m.parts.map(p => String(p.mime || ""));
  if (word === "a movie" || word === "a video") return mimes.some(x => x.startsWith("video/"));
  if (word === "an audio message") return mimes.some(x => x.startsWith("audio/"));
  if (word === "a GIF" || word === "a gif") return mimes.some(x => /gif/i.test(x));
  if (word === "an attachment") return true;
  return mimes.some(x => !x || x.startsWith("image/"));
}
function bodyMatches(m, r, loose) {
  const body = m.body ? normWs(clean(m.body)) : "";
  if (!body) return false;
  const quote = normWs(r.quote);
  if (!loose) return body === quote || (r.truncated ? false : body.toLowerCase() === quote.toLowerCase());
  // prefix: a cut quote, or a phone that trimmed it. Under 6 characters is too short to guess from.
  if (quote.length < 6) return false;
  return body.startsWith(quote) || body.toLowerCase().startsWith(quote.toLowerCase());
}

/** Who sent a message: {key, address, name, self}. */
export function reactorOf(m) {
  if (m.dir === "out") return { key: "me", address: null, name: null, self: true };
  const f = m.from || { address: m.address };
  return { key: phoneKey(f.address || m.address) || String(f.address || m.address || "?"), address: f.address || m.address, name: f.name || null, self: false };
}

/**
 * Fold reaction texts in one thread's message list (sorted oldest first).
 * A failed send of Daniel's own reaction is left as a bubble so it can be retried.
 * @returns {hidden:Set<msg>, reactions:Map<msg, [{emoji, key, who:{key,address,name,self}, at}]>}
 */
export function foldReactions(list) {
  const hidden = new Set();
  const reactions = new Map();
  const real = []; // non-reaction messages seen so far, in order
  for (const m of list || []) {
    const r = m.body && !(m.parts && m.parts.length) ? parseReaction(m.body) : null;
    if (!r) { real.push(m); continue; }
    if (m.status === "failed") continue; // shown as a bubble (retry), never a target
    let target = null;
    for (const pass of r.media ? ["media"] : ["exact", "loose"]) {
      for (let i = real.length - 1; i >= 0 && !target; i--) {
        const c = real[i];
        if (c.date > m.date) continue;
        if (pass === "media" ? isPictureMsg(c, r.media) : bodyMatches(c, r, pass === "loose")) target = c;
      }
      if (target) break;
    }
    if (!target) { real.push(m); continue; } // no match → stays an ordinary bubble
    hidden.add(m);
    const who = reactorOf(m);
    const arr = (reactions.get(target) || []).filter(x => x.who.key !== who.key); // one reaction per person per message
    const prev = (reactions.get(target) || []).filter(x => x.who.key === who.key);
    if (r.action === "add") arr.push({ emoji: r.emoji, key: emojiKey(r.emoji), who, at: m.date, pending: m.dir === "out" && (m.status === "sending" || m.status === "queued") });
    else {
      // removal: take off that person's reaction (a phone may name the emoji differently, e.g. Google's 😍 for ❤️)
      const keep = prev.filter(x => x.key !== emojiKey(r.emoji));
      if (keep.length === prev.length && prev.length) keep.length = 0;
      arr.push(...keep);
    }
    if (arr.length) reactions.set(target, arr); else reactions.delete(target);
  }
  return { hidden, reactions };
}

/** Badge groups for display: [{emoji, count, who:[…], mine}] in first-reacted order. */
export function summarize(list) {
  const groups = new Map();
  for (const r of list || []) {
    const g = groups.get(r.key) || { emoji: r.emoji, count: 0, who: [], mine: false, pending: false };
    g.count++; g.who.push(r.who); if (r.who.self) { g.mine = true; g.pending = g.pending || !!r.pending; }
    groups.set(r.key, g);
  }
  return [...groups.values()];
}

/** Daniel's own reaction on a message, if any. */
export function myReaction(list) { return (list || []).find(r => r.who.self) || null; }

/** A readable line for a reaction text (thread list snippet, notification), or null for ordinary text. */
export function describeReaction(body) {
  const r = parseReaction(body);
  if (!r) return null;
  const what = r.quote != null ? `“${r.quote.length > 40 ? r.quote.slice(0, 39) + "…" : r.quote + (r.truncated ? "…" : "")}”` : r.media;
  return r.action === "add" ? `Reacted ${r.emoji} to ${what}` : `Removed ${r.emoji} from ${what}`;
}
