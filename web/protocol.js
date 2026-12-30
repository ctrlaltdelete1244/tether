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
  SEND: "sms.send",               // {clientMsgId, to, body}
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
export function looksLikePhone(s) { return /^\+?[\d\s().-]{3,}$/.test(String(s).trim()) && phoneKey(s).length >= 3; }
