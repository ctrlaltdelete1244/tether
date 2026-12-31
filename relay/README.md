# Tether relay

Pass-through WebSocket relay for Tether (see ../PROTOCOL.md §2). Node 18+, one dependency (`ws`).

```
cd relay && npm install && node server.js      # listens on $PORT (default 10000)
```

* `GET /health` → `{"ok":true}` (CORS `*`), used by clients to wake a sleeping Render free instance.
* `wss://<host>/ws?v=1&role=watch|client&room=<32 hex>[&id=<clientId>]`
* Rooms live in memory only; frames are AES-GCM sealed end to end and are never logged or stored.
* Binary frames (pictures, PROTOCOL.md §5): `[0x01][n][route id][sealed]`. The relay rewrites only the route header
  (client → watch: sender id; watch → client: `to` id or everyone) and forwards the sealed bytes. Hello frames carry
  `features:["bin"]` so clients know binary works.
* Close codes: 4001 bad params, 4002 replaced, 4003 room full (8 clients), 4008 rate limited (240 frames or 16 MiB / 10 s).

Deploy: Render free web service, root directory `relay`, build `npm install --omit=dev`, start `node server.js`,
health check `/health` (or use `../render.yaml` as a Blueprint). Tests: `cd test && node --test relay-server.test.mjs`
(set `RELAY_URL=https://…` to test a deployed relay).
