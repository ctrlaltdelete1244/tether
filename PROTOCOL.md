# Tether protocol v1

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
| `{"t":"relay","ev":"hello","watch":bool}` | client, on connect | whether the watch is in the room now |
| `{"t":"relay","ev":"hello","clients":n}` | watch, on connect | how many clients are connected |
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
* Per-socket rate limit (suggested: 50 frames per 10 s, then close 4008).

## 3. App messages (inside the encrypted payload)

JSON objects with a `type`. Timestamps are Unix ms. Phone numbers are strings exactly as Android stores them.

Thread = `{id, address, name|null, snippet, date, unread, lastDir:"in"|"out", lastStatus}`
Message = `{id, threadId, address, body, date, dir:"in"|"out", status?, error?, read?}`

### Client → watch
| type | fields | watch replies with |
|---|---|---|
| `hello` | `clientId, app, version` | `hello.ack` (+ `watch.status`) |
| `sync.request` | `limit` (threads, default 50) | `sync` |
| `thread.request` | `threadId, before?, limit` (default 50) | `thread` (messages with `date < before`, newest `limit`, oldest first) |
| `contacts.request` | — | `contacts` |
| `sms.send` | `clientMsgId, to, body` | a series of `sms.status` |
| `thread.read` | `threadId` | nothing (the watch may mark the SMS read if it can; non-default SMS apps usually can't write) |

### Watch → client(s)
| type | fields |
|---|---|
| `hello.ack` | `device, appVersion, number?, perms:{send,read,receive,contacts}, mode:"always"|"on_demand"` |
| `watch.status` | `battery?, network?, sending:"ok"|"blocked", detail?` (send again whenever it changes) |
| `sync` | `threads:[Thread]` newest first |
| `thread` | `threadId, messages:[Message], hasMore` |
| `contacts` | `contacts:[{name, numbers:[string]}]` |
| `sms.status` | `clientMsgId, threadId, msgId, status:"queued"|"sent"|"delivered"|"failed", error?:{code,message}, date?, thread?` |
| `sms.incoming` | `message: Message, thread: Thread` |
| `error` | `code, message, ref?` |

Send flow: the client shows the text as *sending* → the watch answers `queued` right away, with the Android
`threadId` (`Telephony.Threads.getOrCreateThreadId`) and the row id it wrote to the Sent box → `sent` when the
SmsManager sent `PendingIntent` reports `RESULT_OK` (for multipart: every part) → `delivered` when every part's
delivery report arrives (some carriers never send one; the client is fine staying at *sent*) → or `failed` with an error.
A text to a number with no thread is shown under a provisional id `new:<digits>` until the first `sms.status` brings the real `threadId`.

Error codes (`error.code`): `no_permission`, `generic_failure`, `no_service`, `radio_off`, `null_pdu`, `limit_exceeded`,
`blocked_by_oem` (a `SecurityException` while permissions are granted — how a Samsung block would most likely show up),
`bad_number`, `timeout` (no sent callback in 60 s). `message` is shown to the user word for word, so make it plain English.

## 4. Not in v1
* Picture/group MMS (incoming MMS may show up as a thread with an empty snippet; sending is SMS only).
* Waking a sleeping watch from the browser. `on_demand` mode needs either a periodic check on the watch or push (FCM);
  for v1 the watch is either always connected or connected while its app is open.
* Forward secrecy / key rotation beyond "New code", and replay protection (a relay could replay an old encrypted frame;
  `clientMsgId` dedupe on the watch limits the harm to re-sending the same text, so the watch must ignore a repeated `clientMsgId`).
