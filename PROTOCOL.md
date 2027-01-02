# Tether protocol v1 (+ pictures, §5; group texts, §6; reactions, §7 — client-side only)

How the watch app, the relay and the web client talk. The web client (`web/`) implements the client side today;
`test/mock-relay.mjs` is a working reference for the relay side and a Node fake watch. The real relay (`relay/`) and the
Wear OS app (`watch/`) must follow this document.

```
 Galaxy Watch4 (Tether app, SmsManager)  ──wss──►  Relay (Render)  ◄──wss──  Web client (PWA: laptop, OnePlus 6T)
        role=watch                                  pass-through             role=client (up to 8 per room)
```

## 1. Pairing and keys

1. The watch generates a **pairing code**: 12 random characters from Crockford base32 (`0-9 A-Z` without `I L O U`),
   60 bits, shown as `XXXX-XXXX-XXXX`. It stays the same until the user taps "New code" on the watch.
2. The user types the code into the web client once. Clients normalise input: uppercase, drop spaces/dashes,
   `O→0`, `I/L→1`, `U→V`.
3. Both sides derive, from the 12-char normalised code (UTF-8):
   * `master = PBKDF2-HMAC-SHA256(code, salt = "tether/v1", iterations = 150000, 32 bytes)`
   * `roomId = hex(HMAC-SHA256(master, "tether/room"))[0..32]` — 32 lowercase hex chars; the only thing the relay sees
   * `encKey = HMAC-SHA256(master, "tether/e2e")` — 32-byte AES-256-GCM key; never leaves the devices
4. The client stores `{roomId, encKey}` (and the code) in `localStorage`. The watch stores the code in its own app storage.
   Unpairing on a client deletes them; "New code" on the watch changes the room, which cuts off every old client.

Android: `SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")`, `Mac.getInstance("HmacSHA256")`,
`Cipher.getInstance("AES/GCM/NoPadding")` with a 128-bit tag. Derive once at pairing and cache the results (PBKDF2 takes about a second on the watch).

## 2. Relay connection

`GET /health` → `200 {"ok":true}`. Clients call it first to wake a sleeping Render free instance (they show
"Waking relay…" and retry for up to ~90 s).

WebSocket: `wss://<relay>/ws?v=1&role=<watch|client>&room=<roomId>[&id=<clientId>]`
* `clientId`: `[A-Za-z0-9_-]{4,64}`, random per browser, persisted. Required for clients.
* The relay closes with **4001** for a bad `v`, `role`, `room` or `id`; **4002** when a newer socket with the same role/id
  replaces this one; **4003** when a room already has 8 clients.
* Keepalive: either side may send `{"t":"ping"}` (the relay answers `{"t":"pong"}`); the relay also uses WS-level pings and
  drops sockets silent for > 70 s. Clients ping every 25 s.

### Relay control frames (plaintext, relay → peer)
| Frame | Sent to | Meaning |
|---|---|---|
| `{"t":"relay","ev":"hello","watch":bool,"features":["bin"]}` | client, on connect | whether the watch is in the room now; `features` includes `"bin"` when the relay forwards binary frames (§5) |
| `{"t":"relay","ev":"hello","clients":n,"features":["bin"]}` | watch, on connect | how many clients are connected |
| `{"t":"relay","ev":"peer","role":"watch","online":bool}` | clients | watch joined / left |
| `{"t":"relay","ev":"peer","role":"client","id":"…","online":bool,"clients":n}` | watch | a client joined / left (lets an on-demand watch drop the socket when `clients` hits 0) |
| `{"t":"relay","ev":"error","code":"…","message":"…"}` | either | sent just before a 4001/4003 close |

### Data frames (encrypted, forwarded as-is)
`{"t":"msg","iv":"<base64 12 bytes>","ct":"<base64 ciphertext+tag>"}`
* client → relay → watch: the relay adds `"from":"<clientId>"`.
* watch → relay: optional `"to":"<clientId>"` sends to one client (e.g. a big `thread` reply); without it the relay
  sends to every client in the room (incoming texts, send status).
* AES-256-GCM with `encKey`, a random 12-byte IV per frame, and AAD = `"tether/v1:" + senderRole` (`"watch"` or `"client"`),
  so a frame can't be bounced back to its sender. Max frame 256 KiB.
* Receivers silently drop frames that fail to decrypt (wrong code, or someone guessing room ids).

### Relay rules
* Pure pass-through: it **never logs or stores frame contents**, only keeps sockets per `roomId` in memory. It can't read
  messages, because it never sees the code or `encKey`.
* "Rejects unpaired connections" means it rejects badly formed pairing parameters (4001), and a client in a room with no
  watch just waits (`watch:false`) and receives nothing. A party without the code can't decrypt or forge frames, so there's
  nothing to gain from joining a room. Rooms are dropped when empty, so a relay restart or Render sleep loses nothing.
* Per-socket rate limit: 240 frames **and** 16 MiB per 10 s, then close 4008 (text and binary frames both count).

## 3. App messages (inside the encrypted payload)

JSON objects with a `type`. Timestamps are Unix ms. Phone numbers are strings exactly as Android stores them.

Thread = `{id, address, name|null, snippet, date, unread, lastDir:"in"|"out", lastStatus, isGroup?, addresses?, names?, lastFrom?}` (group fields: §6)
Message = `{id, threadId, address, body, date, dir:"in"|"out", status?, error?, read?, kind?:"mms", parts?:[Part], group?, from?}`
Part = `{id, mime, name?, size?, width?, height?}` (a picture in a picture message; fetch it with `media.request`). MMS message ids are `"mms:<row id>"`.

### Client → watch
| type | fields | watch replies with |
|---|---|---|
| `hello` | `clientId, app, version` | `hello.ack` (+ `watch.status`) |
| `sync.request` | `limit` (threads, default 50) | `sync` |
| `thread.request` | `threadId, before?, limit` (default 50) | `thread` (messages with `date < before`, newest `limit`, oldest first) |
| `contacts.request` | — | `contacts` |
| `sms.send` | `clientMsgId, to, body` | a series of `sms.status` |
| `thread.read` | `threadId` | nothing (the watch may mark the SMS read if it can; non-default SMS apps usually can't write) |
| `mms.send` | `clientMsgId, to, body, attachments:[{xfer, mime, size, sha256, chunks, name?, width?, height?}]` + binary chunks (§5). `to` may be an array for a group (§6); `attachments` may be empty for a group text | `sms.status`: `queued` → `sent` \| `failed` |
| `media.request` | `reqId, partId, variant:"thumb"\|"full"` | `media.start` + binary chunks to that client, or `media.error` |

### Watch → client(s)
| type | fields |
|---|---|
| `hello.ack` | `device, appVersion, number?, perms:{send,read,receive,contacts}, mode:"always"|"on_demand", features?:["mms","group"], mms?:{maxBytes, maxWidth?, maxHeight?, source:"carrier"\|"default", enabled}` |
| `watch.status` | `battery?, network?, sending:"ok"|"blocked", detail?` (send again whenever it changes) |
| `sync` | `threads:[Thread]` newest first |
| `thread` | `threadId, messages:[Message], hasMore` |
| `contacts` | `contacts:[{name, numbers:[string]}]` |
| `sms.status` | `clientMsgId, threadId, msgId, status:"queued"|"sent"|"delivered"|"failed", error?:{code,message}, date?, thread?` |
| `sms.incoming` | `message: Message, thread: Thread` |
| `error` | `code, message, ref?` |
| `media.start` | `reqId, partId, variant, xfer, mime, size, sha256, chunks, width?, height?` |
| `media.error` | `reqId, partId, code, message` |

Send flow: the client shows the text as *sending* → the watch answers `queued` right away, with the Android
`threadId` (`Telephony.Threads.getOrCreateThreadId`) and the row id it wrote to the Sent box → `sent` when the
SmsManager sent `PendingIntent` reports `RESULT_OK` (for multipart: every part) → `delivered` when every part's
delivery report arrives (some carriers never send one; the client is fine staying at *sent*) → or `failed` with an error.
A text to a number with no thread is shown under a provisional id `new:<digits>` until the first `sms.status` brings the real `threadId`.

Error codes (`error.code`): `no_permission`, `generic_failure`, `no_service`, `radio_off`, `null_pdu`, `limit_exceeded`,
`blocked_by_oem` (a `SecurityException` while permissions are granted — how a Samsung block would most likely show up),
`bad_number`, `timeout` (no sent callback in 60 s; 3 min for MMS), and for pictures `mms_too_big`, `mms_unsupported`,
`mms_no_data` (MMS needs the watch's mobile data), `transfer_failed` (the picture didn't fully reach the watch).
`message` is shown to the user word for word, so make it plain English.

## 4. Not in v1
* Video/audio attachments (shown as a note). (Group MMS were added in §6.)
* Waking a sleeping watch from the browser. `on_demand` mode needs either a periodic check on the watch or push (FCM);
  for v1 the watch is either always connected or connected while its app is open.
* Forward secrecy / key rotation beyond "New code", and replay protection (a relay could replay an old encrypted frame;
  `clientMsgId` dedupe on the watch limits the harm to re-sending the same text, so the watch must ignore a repeated `clientMsgId`).

## 5. Pictures and GIFs (MMS) — added Dec 30, 2026 (web 0.3.0, watch 1.1.0)

Pictures travel as **E2E-encrypted binary WebSocket frames** next to the JSON frames. Old peers ignore them: a 1.0.0 watch
doesn't list `"mms"` in `hello.ack.features`, so the web client won't offer to send; a relay without `"bin"` in its hello
drops binary frames, so the client says the relay needs an update.

### Binary frame (what the relay sees)
```
[0x01][n][n bytes route id (ASCII)][12-byte IV][AES-256-GCM ciphertext + 16-byte tag]
```
* route: watch → relay = the target `clientId` (empty = every client); relay → watch = the sender's `clientId` (the relay
  overwrites whatever the client put there); client → relay and relay → client = empty.
* Sealed with the same `encKey`, a random IV per frame, AAD = `"tether/v1:bin:" + senderRole`.
* Max frame 256 KiB (relay `maxPayload`). The relay never parses past the route header and stores nothing.

### Chunk (the sealed plaintext)
```
[16-byte transfer id][u32 BE chunk index][u32 BE total chunks][data ≤ 64 KiB]
```
A file is split into 64 KiB chunks. Its JSON announcement carries `xfer` (the transfer id as 32 hex chars), `size`,
`sha256` (hex of the whole file) and `chunks`. The receiver reassembles in any order (chunks may arrive before the JSON),
checks size + SHA-256, and drops incomplete transfers after 120 s. Caps: 8 MiB per transfer.

### Sending a picture message
1. The web client shrinks each picture **in the browser** to fit the carrier limit from `hello.ack.mms.maxBytes`
   (300 KB when the watch can't read it): photos → JPEG (resize + quality steps); **GIFs stay animated** (resize → fewer
   colours → drop frames, keeping total duration; vendored gifenc + omggif, no CDN). Only if a GIF can't fit animated is
   a still JPEG frame sent, and the user is told. Budget per picture = `(maxBytes − 3 KB − caption − 600 B × n) / n`.
2. Client sends `mms.send {clientMsgId, to, body, attachments:[meta…]}` then every chunk as a binary frame.
3. The watch reassembles, builds an **m-send-req PDU** (multipart/related: SMIL + pictures + UTF-8 text caption),
   writes it to its cache, and calls `SmsManager.sendMultimediaMessage` with a content:// Uri from its own provider.
   It answers `sms.status queued` (with `threadId`), then `sent` on `RESULT_OK` or `failed` with an MMS error. MMS has no
   delivery reports here, so `sent` is final. If the PDU is bigger than the carrier limit (+5%) it fails with `mms_too_big`.
   The same `clientMsgId` dedupe as SMS applies.

### Receiving and history
* The watch reads MMS from `content://mms` (Google Messages, the default SMS app, downloads them) and merges them with
  SMS in `sync` / `thread`. A not-yet-downloaded MMS (m-type 130) shows as a note.
* New downloaded inbox MMS are spotted with a ContentObserver on `content://mms` and pushed as `sms.incoming` with `parts`.
* Pictures are fetched on demand: `media.request {reqId, partId, variant}`. `thumb` = JPEG ≤ 360 px (first frame for a GIF),
  `full` = the original bytes (photos over 3 MB are scaled to 1600 px JPEG). The watch answers `media.start` (targeted with
  `to`) followed by the chunks, routed to that client only. The web client keeps two requests in flight, loads live incoming
  pictures and small parts (≤ 100 KB) full size, older ones as thumbnails, and full size on tap.

## 6. Group texts — added Dec 31, 2026 (web 0.4.0, watch 1.2.0)

Group texts are MMS (even text-only ones). All additions are optional fields, so old peers keep working: a 1.1.0 watch
never sends them, and a 0.3.x client ignores them (it shows a group as a thread named after one member).

### Why groups used to split
Android files an incoming MMS under a thread built from its recipients only when the default SMS app has group
messaging on; otherwise (and on watches whose messaging app doesn't do groups) `PduPersister` uses **the sender alone**,
so a group chat lands in one 1:1 thread per sender. Watch 1.1.0 trusted `thread_id` and labelled each thread with the
last sender's address, so the web showed one thread per person. Watch 1.2.0 groups MMS by who is on them instead.

### How the watch groups messages
* Members of an MMS = every From (137), To (151) and Cc (130) address in `content://mms/<id>/addr`, minus
  `insert-address-token` and **minus the user's own number**. 2+ members = a group message.
* Own number: `SubscriptionManager.getPhoneNumber` (Android 13+) or `TelephonyManager.line1Number` when the SIM reports
  it. Otherwise it is guessed: on a received MMS, the one address that isn't one of its Android thread's recipients
  (`content://mms-sms/canonical-addresses`, which never include the user) is the user; failing that, the address on the
  To line of most received MMS that never appears as a sender, an SMS address or a recipient of a sent message.
* A group's conversation id: the real Android thread whose recipients are exactly those members, if one exists
  (e.g. after the first group send, which creates it with `Telephony.Threads.getOrCreateThreadId(set)`); otherwise a
  virtual id **`g:<key>.<key>…`** (each key = last 10 digits, sorted). Ids are opaque strings to clients; both kinds
  work with `thread.request`. A 1:1 thread no longer includes group MMS that Android filed under it.

### Fields
* Thread (group): `isGroup:true`, `addresses:[string]` (everyone except the user, stable order), `names:[string|null]`
  (contact names, same order), `name` = a ready-made title like `"Kyle, Micah +2"`, `address` = `addresses[0]` (for old
  clients), `lastFrom:{address, name|null}` when the newest message is incoming. `snippet` is the plain text; clients
  prefix the sender ("Kyle: lol").
* Message in a group: `group:true`; incoming ones also carry `from:{address, name|null}` (`address` stays the sender too).
* `hello.ack.features` includes `"group"` when the watch can send group texts. Clients must not send `to:[…]` to a watch
  without it (an old watch would read the array as one bad number).

### Sending to a group
`mms.send {clientMsgId, to:["+1218…","701…"], body, attachments:[]}` (text) or with attachments (pictures, §5). The watch
builds one m-send-req with **every recipient in its own To header** (From = insert-address-token) and a `text/plain`
part, and sends it with `SmsManager.sendMultimediaMessage`; status flow as §5 (`queued` → `sent` | `failed`, no delivery
reports). `queued` carries the group's real `threadId` (and `thread`). An `sms.send` with an array `to` is treated the same.
A client composing a new group shows it under `new:g:<keys>` until that first status.
Group messages need the watch's mobile data like any MMS (`mms_no_data` otherwise).

### Limits
* Incoming group messages that a sender's phone sends as separate SMS (some phones do when MMS is off) are ordinary
  1:1 texts and can't be regrouped.
* A not-yet-downloaded MMS (m-type 130) only lists its sender, so it shows in that person's thread until downloaded.
* If the own number can't be found or guessed, the user's number may show up as a group member.

## 7. Reactions — added Jan 1, 2027 (web 0.5.0). Client-side only: no protocol, relay or watch change

The watch line is plain SMS/MMS (no RCS), and SMS has no reactions. Phones work around that by sending an ordinary text that
describes the reaction ("fallback text"). Tether reads and writes those texts in the browser (`web/reactions.js`); on the
wire they are normal `sms.send` / group `mms.send` bodies and normal incoming messages. Older watch apps work unchanged.

### Incoming: texts folded into badges
Recognised (English; quotes curly “…” or straight "…"; invisible U+200A/U+200B/LRM padding and non-breaking spaces ignored):

| From | Add | Remove |
| --- | --- | --- |
| iPhone classic tapbacks | `Liked` / `Loved` / `Disliked` / `Laughed at` / `Emphasized` / `Questioned` “…” → 👍 ❤️ 👎 😂 ‼️ ❓ | `Removed a like / a heart / a dislike / a laugh / an exclamation / an emphasis / a question mark / a question from “…”` |
| iPhone iOS 18+ any emoji | `Reacted 😀 to “…”` | `Removed 😀 from “…”` |
| Google Messages | `\u200a\u200b👍\u200b to “\u200a…\u200a”\u200a` (curly quotes, or straight with the U+200B marker) | `Removed 👍 from “…”` |
| Pictures (no quote) | `Liked an image`, `Reacted 👍 to an image` (also a photo / a movie / a video / a GIF / an attachment / an audio message / a sticker) | `Removed a like from an image`, `Removed 👍 from an image` |

Matching: the quote is compared with the **most recent earlier** message in the same thread (not itself a reaction):
exact (whitespace-normalised, then case-insensitive), then prefix (the quote may be cut with "…" or "..."; prefixes under
6 characters are not guessed). Picture reactions go to the latest earlier message with a matching attachment. **No match →
the text stays an ordinary bubble.** One reaction per person per message: a new one replaces it; a removal takes off that
person's reaction (even if the phone names it differently, e.g. Google shows an iPhone ❤️ as 😍). In groups the sender
(`from`) is the reactor and the badge lists names. Folding is recomputed from the loaded messages on every render, so
loading earlier messages can turn a stray reaction bubble into a badge.

### Outgoing
Long-press / hover button / right-click → picker. The reaction is sent as text through the existing send path (1:1
`sms.send`, group `mms.send` with no attachments) and Daniel's own text is folded into his badge immediately (dimmed
while sending). Format: **Google Messages' own SMS reaction shape for every emoji**,
`\u200a\u200b<emoji>\u200b to “\u200a<quoted text>\u200a”\u200a`; removal `Removed <emoji> from “\u200a<quoted text>\u200a”`.
Why: Google Messages sends exactly this between Android phones over SMS and shows it as a reaction, for any emoji and
without remapping (its iPhone-tapback translation maps ❤️→😍, ‼️→😮, ❓→🤔 and only covers six reactions); the invisible
marker keeps it from being read as a typed message. The whole message is quoted (both iPhone and Google quote in full,
and the receiving phone matches the quote against its copy); past 300 characters it is cut with "…". Pictures have no
text to quote, so they get the iPhone wording `Reacted 👍 to an image` (Google Messages can't react to MMS media, so
Android shows that as text). A failed reaction send stays a bubble ("Reacted 👍 to “…”") that retries on tap.

### Limits
* iPhones over SMS and other non-Google apps (e.g. Samsung Messages with its own reactions off) may show Tether's
  reactions as text ("👍 to “…”"). Removals in particular are less widely recognised than adds.
* Reactions to messages older than what's loaded don't match until you tap "Load earlier messages".
* A reaction to an edited/duplicated text matches the most recent copy.
* Non-English phones word tapbacks differently; only English wording is recognised.
* The watch's own Google Messages still shows incoming reactions its own way; Tether doesn't change what's on the watch.
