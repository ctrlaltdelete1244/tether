# Tether

Send and read SMS that go out from a Galaxy Watch4 LTE's own number, typed on a laptop browser or a phone.

**Status (2026-12-30): all three parts built.** Web client v0.2.0 (live: https://ctrlaltdelete1244.github.io/tether/),
relay live at https://tether-relay-wy1m.onrender.com (Render free), Wear OS watch app 1.0.0 (`com.greywolf.tether`).
Install on the watch: [WATCH_SETUP.md](WATCH_SETUP.md). Not yet tried on the real watch.

| Part | Folder | Status |
|---|---|---|
| Web client (PWA) | `web/` | ✅ built, tested, deployed to GitHub Pages |
| Protocol spec | `PROTOCOL.md` | ✅ v1 |
| Mock relay + fake watch (dev/test) | `test/mock-relay.mjs` | ✅ reference for the real relay |
| Relay server (Node `ws`, Render) | `relay/`, `render.yaml` | ✅ live: https://tether-relay-wy1m.onrender.com |
| Wear OS watch app (`com.greywolf.tether`) | `watch/` | ✅ 1.0.0 built + signed; untested on hardware |

## Web client

Plain HTML/CSS/ES modules, no build step, no dependencies.

* Pair once with the code shown on the watch (stored in `localStorage`), or tap **Try the demo**.
* Conversation list, thread view, new message to a contact or any number, search across conversations and contacts.
* Sent / delivered / failed ticks; failed texts show the watch's error in plain words and retry on tap.
* Incoming texts appear live; a toast when you're in another conversation, a system notification when Tether is in the
  background (turn on in Settings; Android needs the service worker, which is included).
* SMS segment counter (GSM-7 160/153, Unicode 70/67) for long texts.
* Connection states: waking relay (Render free tier sleeps), connecting, waiting for watch, connected, offline with backoff.
* End-to-end encrypted (AES-256-GCM, key derived from the pairing code); the relay only sees a room id and sealed frames.
* Installable PWA (manifest, icons, offline shell). Dark, one accent (teal). Two panes on wide screens, one pane on phones.

Files: `index.html`, `app.css`, `app.js` (UI), `store.js` (state, no DOM), `protocol.js` (codes, keys, crypto, message
types, SMS segments), `transport.js` (relay WebSocket + demo transport), `demo.js` (fake watch with made-up 555 numbers), `sw.js`, `manifest.webmanifest`, icons (`tools/make_icons.py` redraws the PNGs).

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
cd ../watch && ./g.sh t testReleaseUnitTest          # Kotlin crypto vs the JS (test/vectors/crypto-vectors.json) + screenshots
node tools/make_vectors.mjs                          # regenerate the shared vectors from web/protocol.js
```

Not in v1: picture/group MMS; waking a sleeping watch from the browser (needs FCM or polling); forward secrecy.
