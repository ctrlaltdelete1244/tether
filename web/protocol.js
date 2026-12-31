// Tether protocol v1 — shared by the web client, the (future) relay tests and the watch app spec.
// See PROTOCOL.md for the full description. Runs in browsers and in Node 18+ (WebCrypto).

export const PROTOCOL_VERSION = 1;
export const PBKDF2_ITERATIONS = 150000;
const PAIR_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const te = new TextEncoder();
const td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

// ---------- pairing code ----------
/** Normalise what the user typed: uppercase, drop separators, fix look-alikes. Returns 12 chars or null. */
export function normalizePairCode(input) {
  if (typeof input !== "string") return null;
  const s = input.toUpperCase().replace(/[\s\-_.]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1").replace(/U/g, "V");
  if (s.length !== 12) return null;
  for (const c of s) if (!PAIR_ALPHABET.includes(c)) return null;
  return s;
}
export function formatPairCode(code) {
  const n = normalizePairCode(code) || code;
  return n.replace(/(.{4})(?=.)/g, "$1-");
}
/** What the watch does when pairing: 12 random Crockford chars (60 bits). */
export function generatePairCode() {
  const b = new Uint8Array(12);
  globalThis.crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += PAIR_ALPHABET[x & 31];
  return s;
}

// ---------- key derivation ----------
function hex(buf) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join(""); }
export function b64(buf) {
  const u = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unb64(s) { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

async function hmac(keyBytes, label) {
  const k = await subtle().importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle().sign("HMAC", k, te.encode(label)));
}

/**
 * master = PBKDF2-HMAC-SHA256(code, salt "tether/v1", 150 000 iters, 32 bytes)
 * roomId = hex(HMAC(master, "tether/room"))[0..32]   (what the relay sees)
 * encKey = HMAC(master, "tether/e2e")                (AES-256-GCM key, never leaves the devices)
 */
export async function deriveKeys(pairCode) {
  const code = normalizePairCode(pairCode);
  if (!code) throw new Error("Invalid pairing code");
  const base = await subtle().importKey("raw", te.encode(code), "PBKDF2", false, ["deriveBits"]);
  const master = new Uint8Array(await subtle().deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: te.encode("tether/v1"), iterations: PBKDF2_ITERATIONS }, base, 256));
  const roomId = hex(await hmac(master, "tether/room")).slice(0, 32);
  const encRaw = await hmac(master, "tether/e2e");
  const key = await subtle().importKey("raw", encRaw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  return { code, roomId, key, keyB64: b64(encRaw) };
}
export async function importKeyB64(keyB64) {
  return subtle().importKey("raw", unb64(keyB64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

// ---------- envelopes ----------
// Wire frame (JSON text): {"t":"msg","iv":b64(12 bytes),"ct":b64(ciphertext+tag)}
// AAD = "tether/v1:" + senderRole  ("watch" | "client") so a frame can't be reflected back to its sender.
export async function seal(key, senderRole, payload) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: te.encode("tether/v1:" + senderRole) }, key,
    te.encode(JSON.stringify(payload)));
  return { t: "msg", iv: b64(iv), ct: b64(ct) };
}
export async function open(key, senderRole, frame) {
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64(frame.iv), additionalData: te.encode("tether/v1:" + senderRole) },
    key, unb64(frame.ct));
  return JSON.parse(td.decode(pt));
}

// ---------- message types (inside the encrypted payload) ----------
export const T = {
  // client -> watch
  HELLO: "hello",                 // {clientId, app, version}
  SYNC_REQUEST: "sync.request",   // {limit}
  THREAD_REQUEST: "thread.request", // {threadId, before?, limit}
  CONTACTS_REQUEST: "contacts.request", // {}
  SEND: "sms.send",               // {clientMsgId, to, body}   (to = string; a group send uses mms.send with to:[…])
  MARK_READ: "thread.read",       // {threadId}
  // watch -> client(s)
  HELLO_ACK: "hello.ack",         // {device, appVersion, number?, perms:{send,read,receive,contacts}, mode}
  SYNC: "sync",                   // {threads:[Thread]}
  THREAD: "thread",               // {threadId, messages:[Message], hasMore}
  CONTACTS: "contacts",           // {contacts:[{name, numbers:[string]}]}
  STATUS: "sms.status",           // {clientMsgId, threadId?, msgId?, status, error?:{code,message}}
  INCOMING: "sms.incoming",       // {message: Message, thread: Thread}
  WATCH_STATUS: "watch.status",   // {battery?, network?, sending:"ok"|"blocked", detail?}
  ERROR: "error",                 // {code, message, ref?}
};
export const STATUS = { QUEUED: "queued", SENT: "sent", DELIVERED: "delivered", FAILED: "failed" };

// Known error codes the watch may report in STATUS.error.code / ERROR.code
export const ERR = {
  NO_PERMISSION: "no_permission",     // SEND_SMS / READ_SMS not granted
  GENERIC_FAILURE: "generic_failure", // SmsManager RESULT_ERROR_GENERIC_FAILURE (often carrier / Samsung block)
  NO_SERVICE: "no_service",
  RADIO_OFF: "radio_off",
  NULL_PDU: "null_pdu",
  LIMIT_EXCEEDED: "limit_exceeded",
  BLOCKED_BY_OEM: "blocked_by_oem",   // heuristic: SecurityException not explained by a missing permission
  BAD_NUMBER: "bad_number",
  TIMEOUT: "timeout",
};

/** Relay control frames are plaintext: {"t":"relay","ev":"hello"|"peer"|"error", ...} */
export function isRelayFrame(f) { return f && f.t === "relay"; }

// ---------- SMS helpers ----------
const GSM7 = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7_EXT = "^{}\\[~]|€\f";
/** Segment estimate like the phone does: GSM-7 160/153, otherwise UCS-2 70/67 (UTF-16 units). */
export function smsSegments(text) {
  let gsm = true, units = 0;
  for (const ch of text) {
    if (GSM7.includes(ch)) units += 1;
    else if (GSM7_EXT.includes(ch)) units += 2;
    else { gsm = false; break; }
  }
  if (!gsm) {
    units = text.length; // UTF-16 code units
    return { encoding: "UCS-2", segments: units === 0 ? 0 : units <= 70 ? 1 : Math.ceil(units / 67), units, perSegment: units <= 70 ? 70 : 67 };
  }
  return { encoding: "GSM-7", segments: units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153), units, perSegment: units <= 160 ? 160 : 153 };
}

/** Loose phone normaliser for matching contacts with thread addresses (keeps last 10 digits). */
export function phoneKey(s) {
  const d = String(s || "").replace(/\D/g, "");
  return d.length > 10 ? d.slice(-10) : d;
}
/** Group conversations (PROTOCOL.md §6): the sorted keys of everyone in it except the user, joined with ".". */
export function memberKey(addresses) {
  return [...new Set((addresses || []).map(a => String(a || "").includes("@") ? String(a).trim().toLowerCase() : phoneKey(a)).filter(Boolean))].sort().join(".");
}
/** Unique recipients (by phone key), order kept. */
export function uniqueRecipients(list) {
  const seen = new Set(), out = [];
  for (const a of list || []) { const s = String(a || "").trim(); const k = memberKey([s]); if (k && !seen.has(k)) { seen.add(k); out.push(s); } }
  return out;
}
/** Split what the user typed in the To field into numbers/names: commas, semicolons or new lines. */
export function splitRecipients(text) { return String(text || "").split(/[,;\n]+/).map(s => s.trim()).filter(Boolean); }
/** "Kyle, Micah +2" from display names. */
export function groupTitle(names, shown = 2) {
  const firsts = (names || []).map(n => /\p{L}/u.test(n || "") ? String(n).trim().split(/\s+/)[0] : String(n || ""));
  return firsts.length <= shown + 1 ? firsts.join(", ") : firsts.slice(0, shown).join(", ") + ` +${firsts.length - shown}`;
}
export function looksLikePhone(s) { return /^\+?[\d\s().-]{3,}$/.test(String(s).trim()) && phoneKey(s).length >= 3; }

// ---------- pictures & GIFs: binary chunks (PROTOCOL.md §5) ----------
// Relay-visible binary frame: [0x01][n][n bytes route id][12-byte IV][AES-GCM ciphertext+tag]
//   route: watch→relay = target clientId ("" = every client); relay→watch = sender clientId; client→relay and relay→client = "".
// Sealed plaintext (a chunk): [16-byte transfer id][u32 BE index][u32 BE total][data]
// AAD = "tether/v1:bin:" + senderRole.
export const BIN_MAGIC = 0x01;
export const CHUNK_BYTES = 64 * 1024;
export const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MMS_MAX_BYTES = 300 * 1024;

Object.assign(T, {
  MMS_SEND: "mms.send",           // client→watch {clientMsgId, to: string | [string…] (group), body, attachments:[{xfer,mime,size,sha256,chunks,name?,width?,height?}] (may be empty for a group text)}
  MEDIA_REQUEST: "media.request", // client→watch {reqId, partId, variant:"thumb"|"full"}
  MEDIA_START: "media.start",     // watch→client {reqId, partId, variant, xfer, mime, size, sha256, chunks, width?, height?}
  MEDIA_ERROR: "media.error",     // watch→client {reqId, partId, code, message}
});
Object.assign(ERR, {
  MMS_TOO_BIG: "mms_too_big", MMS_UNSUPPORTED: "mms_unsupported", MMS_NO_DATA: "mms_no_data", TRANSFER_FAILED: "transfer_failed",
});

export function randomXfer() { const b = new Uint8Array(16); globalThis.crypto.getRandomValues(b); return hex(b); }
function hexToBytes(h) { const u = new Uint8Array(h.length / 2); for (let i = 0; i < u.length; i++) u[i] = parseInt(h.substr(i * 2, 2), 16); return u; }
export async function sha256Hex(bytes) { return hex(await subtle().digest("SHA-256", bytes)); }

function binAad(role) { return te.encode("tether/v1:bin:" + role); }
/** Seal a chunk plaintext into a relay binary frame. */
export async function sealBin(key, senderRole, plain, route = "") {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: binAad(senderRole) }, key, plain));
  const r = te.encode(route);
  const out = new Uint8Array(2 + r.length + 12 + ct.length);
  out[0] = BIN_MAGIC; out[1] = r.length; out.set(r, 2); out.set(iv, 2 + r.length); out.set(ct, 14 + r.length);
  return out;
}
/** Parse the routing header of a binary frame: {route, body} or null. */
export function parseBin(u8) {
  if (!u8 || u8.length < 30 || u8[0] !== BIN_MAGIC) return null;
  const n = u8[1]; if (n > 64 || u8.length < 2 + n + 28) return null;
  return { route: td.decode(u8.subarray(2, 2 + n)), body: u8.subarray(2 + n) };
}
/** Open a relay binary frame; throws when it isn't ours. */
export async function openBin(key, senderRole, u8) {
  const b = parseBin(u8); if (!b) throw new Error("bad binary frame");
  return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: b.body.subarray(0, 12), additionalData: binAad(senderRole) }, key, b.body.subarray(12)));
}
export function makeChunk(xferHex, index, total, data) {
  const out = new Uint8Array(24 + data.length);
  out.set(hexToBytes(xferHex), 0);
  const dv = new DataView(out.buffer); dv.setUint32(16, index); dv.setUint32(20, total);
  out.set(data, 24);
  return out;
}
export function parseChunk(u8) {
  if (u8.length < 24) throw new Error("short chunk");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { xfer: hex(u8.subarray(0, 16)), index: dv.getUint32(16), total: dv.getUint32(20), data: u8.subarray(24) };
}
/** Describe bytes for a transfer: {meta, chunks:[plaintext chunk]} */
export async function prepareTransfer(bytes, extra = {}) {
  const xfer = randomXfer();
  const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  const chunks = [];
  for (let i = 0; i < total; i++) chunks.push(makeChunk(xfer, i, total, bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
  return { meta: { xfer, size: bytes.length, sha256: await sha256Hex(bytes), chunks: total, ...extra }, chunks };
}

/**
 * Collects chunks into whole files. expect(meta) announces a transfer (from mms.send / media.start); chunks can arrive
 * before or after it. add(plain) returns {meta, bytes} when a transfer completes and its size + SHA-256 check out.
 */
export class Reassembler {
  constructor({ maxBytes = MAX_TRANSFER_BYTES, timeoutMs = 120000, now = () => Date.now() } = {}) {
    this.maxBytes = maxBytes; this.timeoutMs = timeoutMs; this.now = now;
    this.x = new Map(); // xfer -> {meta, parts:[], got, bytes, at, total}
    this.onerror = () => {};
  }
  _get(xfer) {
    let e = this.x.get(xfer);
    if (!e) { e = { meta: null, parts: [], got: 0, bytes: 0, at: this.now(), total: 0 }; this.x.set(xfer, e); }
    return e;
  }
  async expect(meta) {
    this._gc();
    if (!meta || !/^[0-9a-f]{32}$/.test(meta.xfer || "")) throw new Error("bad transfer id");
    if (!(meta.size >= 0) || meta.size > this.maxBytes) throw new Error("too big");
    const e = this._get(meta.xfer); e.meta = meta; e.total = meta.chunks;
    return this._check(meta.xfer, e);
  }
  async add(plain) {
    const c = parseChunk(plain);
    const e = this._get(c.xfer);
    if (c.total < 1 || c.index >= c.total || (e.total && c.total !== e.total)) return null;
    e.total = c.total;
    if (!e.parts[c.index]) { e.parts[c.index] = c.data.slice(); e.got++; e.bytes += c.data.length; }
    if (e.bytes > this.maxBytes) { this.x.delete(c.xfer); this.onerror(c.xfer, "too big"); return null; }
    return this._check(c.xfer, e);
  }
  progress(xfer) { const e = this.x.get(xfer); return e && e.total ? e.got / e.total : 0; }
  async _check(xfer, e) {
    if (!e.meta || e.got < e.total) return null;
    this.x.delete(xfer);
    const bytes = new Uint8Array(e.bytes); let o = 0;
    for (const p of e.parts) { bytes.set(p, o); o += p.length; }
    if (bytes.length !== e.meta.size || (e.meta.sha256 && (await sha256Hex(bytes)) !== e.meta.sha256)) { this.onerror(xfer, "checksum"); return null; }
    return { meta: e.meta, bytes };
  }
  _gc() { const t = this.now(); for (const [k, e] of this.x) if (t - e.at > this.timeoutMs) { this.x.delete(k); this.onerror(k, "timeout"); } }
}

/** Short label for a message's pictures, for thread snippets and notifications. */
export function partsLabel(parts) {
  if (!parts || !parts.length) return "";
  const gif = parts.some(p => /gif/i.test(p.mime || ""));
  const n = parts.length;
  return gif ? (n > 1 ? `GIF + ${n - 1} more` : "GIF") : (n > 1 ? `${n} pictures` : "Picture");
}
