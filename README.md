# Tether

Send and read SMS that go out from a Galaxy Watch4 LTE's own number, typed on a laptop browser or a phone.

**Status (2026-12-31):** plain SMS confirmed working on Daniel's real watch (1.0.0). **Pictures & GIFs (MMS)** added Dec 30,
**group texts** added Dec 31: web client **0.4.0** (live: https://ctrlaltdelete1244.github.io/tether/), relay with binary
frames (live at https://tether-relay-wy1m.onrender.com, Render free; unchanged for groups), Wear OS watch app **1.2.0**
(`com.greywolf.tether`, versionCode 3) — APK: https://drive.usercontent.google.com/download?id=17K0bUoosse3hFelwQOpl8y87K8bFuXvp&export=download&confirm=t
Install / upgrade on the watch: [WATCH_SETUP.md](WATCH_SETUP.md). MMS and group texts not yet tried on the real watch.

| Part | Folder | Status |
|---|---|---|
| Web client (PWA) | `web/` | ✅ 0.4.0 built, tested, deployed to GitHub Pages |
| Protocol spec | `PROTOCOL.md` | ✅ v1 + §5 pictures (binary frames) + §6 group texts |
| Mock relay + fake watch (dev/test) | `test/mock-relay.mjs` | ✅ reference for the real relay |
| Relay server (Node `ws`, Render) | `relay/`, `render.yaml` | ✅ live (with binary frames): https://tether-relay-wy1m.onrender.com |
| Wear OS watch app (`com.greywolf.tether`) | `watch/` | ✅ 1.2.0 built + signed; SMS works on hardware, MMS + groups untested on hardware |

## Web client

Plain HTML/CSS/ES modules, no build step, no dependencies.

* Pair once with the code shown on the watch (stored in `localStorage`), or tap **Try the demo**.
* Conversation list, thread view, new message to a contact or any number, search across conversations and contacts.
* Sent / delivered / failed ticks; failed texts show the watch's error in plain words and retry on tap.
* Incoming texts appear live; a toast when you're in another conversation, a system notification when Tether is in the
  background (turn on in Settings; Android needs the service worker, which is included).
* SMS segment counter (GSM-7 160/153, Unicode 70/67) for long texts.
* **Pictures & GIFs**: 🖼 button, paste (Ctrl+V) or drag-and-drop; preview tray with × to remove; up to 4 per message plus a
  caption. Everything is shrunk **in the browser** to the carrier's MMS limit the watch reports (300 KB if unknown): photos →
  JPEG; **GIFs stay animated** (smaller size → fewer colours → fewer frames, same total duration) using the vendored
  `web/vendor/gifenc.esm.js` + `omggif.js` (MIT, no CDN); only if a GIF can't fit animated is a still frame sent, and you're
  told. Received pictures show inline (animated GIFs play), tap for full size (Save button). Older pictures load as
  thumbnails, full size on tap. Needs watch app 1.1.0+ and the updated relay (the app says so otherwise).
* **Group texts** (0.4.0 + watch 1.2.0): a group chat is one conversation ("Kyle, Micah +2", group icon, members in the
  header), each incoming message has the sender's name above it, the list snippet reads "Kyle: lol". Replies go to the
  whole group as one MMS (text-only allowed). **New** takes several people as chips (or numbers separated by commas) to
  start a group. Needs the watch's mobile data like pictures. Details and limits: PROTOCOL.md §6.
* **Reactions** (0.5.0, client-side only — no watch or relay update): long-press a bubble (phone), or hover → ☺ button /
  right-click (computer) for 👍 ❤️ 😂 😮 😢 👎 ‼️ ❓ or **+** any emoji (plus *Copy text*). SMS has no reactions, so a
  reaction travels as an ordinary text: iPhone tapback texts ("Loved “…”", "Reacted 😀 to “…”", "Removed a like from
  “…”", "Liked an image") and Google Messages' ("👍 to “…”", "Removed 👍 from “…”") are folded into a badge on the quoted
  message instead of showing as bubbles; in groups the badge lists who reacted. Tether sends reactions in Google Messages'
  own shape, quoting the whole message. Tap your own reaction (badge or the highlighted emoji in the picker) to remove it.
  Details and limits: PROTOCOL.md §7; code in `web/reactions.js`.
* Connection states: waking relay (Render free tier sleeps), connecting, waiting for watch, connected, offline with backoff.
* End-to-end encrypted (AES-256-GCM, key derived from the pairing code); the relay only sees a room id and sealed frames.
* Installable PWA (manifest, icons, offline shell). Dark, one accent (teal). Two panes on wide screens, one pane on phones.

Files: `index.html`, `app.css`, `app.js` (UI), `store.js` (state, no DOM), `protocol.js` (codes, keys, crypto, message
types, SMS segments, binary chunks + reassembly), `transport.js` (relay WebSocket + demo transport), `media.js` (fetches
pictures from the watch), `imaging.js` (photo/GIF shrinking), `reactions.js` (reaction texts ⇄ badges), `vendor/` (GIF encoder/decoder), `demo.js` (fake watch with
made-up 555 numbers, incl. a GIF), `sw.js`, `manifest.webmanifest`, icons (`tools/make_icons.py` redraws the PNGs).

### Run locally
```
cd web && python3 -m http.server 8080      # then open http://localhost:8080 and Try the demo
```
Or with the mock relay and a fake watch you can really pair with:
```
cd test && npm install && node mock-relay.mjs 8787 7K2M-9QXA-4TPD
# open http://localhost:8787, enter code 7K2M-9QXA-4TPD, Relay server = http://localhost:8787
```

### Tests
```
cd test && npm install
node --test client.test.mjs relay-protocol.test.mjs      # 13 tests: codes, keys, crypto, segments, store + fake watch, relay contract
CHROME=/path/to/chromium node ui-smoke.mjs               # 21 headless-browser checks + screenshots to ../screenshots
```
CI (`.github/workflows/pages.yml`) runs the Node tests on every push to `main`, then deploys `web/` to GitHub Pages.

### Deploy
Push to `main` on `ctrlaltdelete1244/tether`. Settings → Pages → Source must be **GitHub Actions**.

### Install on the OnePlus 6T
Open https://ctrlaltdelete1244.github.io/tether/ in Chrome → ⋮ → **Add to Home screen / Install app**. On a laptop,
Chrome/Edge show an install icon in the address bar; it also works as a normal tab.

## Relay
See [relay/README.md](relay/README.md). Render web service `tether-relay` (Oregon, free, root dir `relay`, public-repo deploy,
so redeploy manually from the Render dashboard after changing `relay/`). Free instances sleep after ~15 min idle; the watch's
connection (or its 2-minute checks in on-demand mode) keeps it awake.

## Watch app (`watch/`)
Kotlin, no AndroidX, OkHttp WebSocket; minSdk 30 (Wear OS 3), targetSdk 34. One screen: on/off, status, pairing code
(+ "New code"), stay-connected mode (Always / Only while a device is open: checks every 2 min, stays while a client is
connected), recent activity, a red card when sending is blocked, permission prompt. Foreground service with reconnect +
exponential backoff (1 s → 60 s), network-change reconnect, `/health` wake before connecting. SmsManager multipart send
with per-part sent/delivered PendingIntents → `sms.status`; SMS_RECEIVED → `sms.incoming`; history from the Telephony
provider (read-only, not the default SMS app), names from Contacts. Repeated `clientMsgId`s are ignored.
**Pictures (1.1.0):** `mms.send` chunks are reassembled + SHA-256 checked, an m-send-req PDU is built in-app (`MmsPdu.kt`:
SMIL + pictures + UTF-8 caption, multipart/related), written to `cache/mms/` and sent with `SmsManager.sendMultimediaMessage`
through `MmsFileProvider` (content:// Uri); sent/failed via PendingIntent. MMS history + parts come from `content://mms`
(merged with SMS), new incoming MMS are spotted by a ContentObserver, and pictures are streamed on request (`media.request`,
thumbnails ≤ 360 px JPEG or the original). Carrier limit from `SmsManager.getCarrierConfigValues()` / CarrierConfigManager.
**Group texts (1.2.0):** MMS are grouped by who is on them (From/To/Cc in `content://mms/<id>/addr`, minus the user's
number) rather than by `thread_id`, because Android files group MMS under one thread per sender when the messaging app
doesn't do groups. `Groups.kt` (pure, unit tested) holds the rules; a group without a real Android thread gets the id
`g:<keys>`. Group sends are one m-send-req with every recipient in To. See PROTOCOL.md §6.

Build (Hark sandbox): `cd watch && ./g.sh build testReleaseUnitTest assembleRelease` (local arm64 SDK, offline Gradle cache).
Anywhere else: Android Studio / Gradle 8.9 + AGP 8.5.2 with `watch/keystore.properties` (`file=`, `password=`, `alias=tether`).
**Release key:** `keystore/tether-release.jks` (not in git; passwords in `keystore/KEYSTORE.txt`). Never regenerate it.
Cert SHA-256 `5d7fdb97…74dd77d5`.

## Tests
```
cd test && npm install
node --test client.test.mjs relay-protocol.test.mjs relay-server.test.mjs   # 16: client + mock relay + REAL relay (relay/server.js)
RELAY_URL=https://tether-relay-wy1m.onrender.com node --test relay-server.test.mjs   # same contract against the deployed relay
CHROME=/path/to/chromium node ui-smoke.mjs          # 21 headless-browser checks, incl. pairing through relay + fake watch
node --test mms.test.mjs                            # 7: binary frames, chunk reassembly, GIF shrinking stays animated, fake-watch MMS send/receive
CHROME=/path/to/chromium node ui-mms.mjs             # 22 headless checks: attach/paste/drop, photo→JPEG + GIF under the limit, receive, viewer, history
node --test group.test.mjs read-marks.test.mjs gif-loop.test.mjs reactions.test.mjs   # groups, read marks, GIF looping, reactions (19: formats, truncation, curly quotes, group senders, removal, no-match)
CHROME=/path/to/chromium node ui-group.mjs           # 12 headless checks: group thread, senders, new group from chips
CHROME=/path/to/chromium node ui-reactions.mjs       # 24 headless checks: badges from fallback texts, picker (hover/right-click/long-press), send + remove, live tapback
cd ../watch && ./g.sh t testReleaseUnitTest          # 15: Kotlin crypto + binary frames vs the JS vectors, MMS PDU encoder, screenshots
node tools/make_vectors.mjs                          # regenerate the shared vectors from web/protocol.js
```

Not yet: group MMS, video/audio attachments; waking a sleeping watch from the browser (needs FCM or polling); forward secrecy.
