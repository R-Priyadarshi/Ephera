# Deployment Notes

Ephera is designed to be deployed as a **single origin**:

- Static client: `GET /`
- Signaling WebSocket: `WS /signal` (upgrade; the app server accepts it on any path)

- Ephera's relay: `WS /relay` (Stage 43), for two devices that cannot reach each other directly

File bytes pass through the server only on Ephera's relay, and only sealed: each message is
encrypted end to end by the two devices (AES-256-GCM, keys from their own ML-KEM-768 and X25519
exchange) before it leaves one, and the relay passes it on and keeps nothing. `RELAY=off` turns
it off; `RELAY_MESSAGES_PER_DAY` caps what it passes in a UTC day (no cap on the app server
unless set; 50,000 messages on Cloudflare, see `cloudflare/worker/worker.js`).

A TURN server is optional and off by default. If one is configured (`ICE_SERVERS_JSON`, or the
TURN variables below), the devices use it in place of Ephera's relay; it sees ciphertext only,
WebRTC's DTLS, plus AES-256-GCM underneath it when a passphrase is set. The public site has none
since Stage 43.

## Recommended Deployment

1. Terminate TLS at a reverse proxy (so browsers see `https://...` and `wss://...`).
2. Forward all requests (including WebSocket upgrades) to the Ephera app server (`npm start`).
3. Disable access logs at the reverse proxy if you want the strongest "no metadata retention" posture.

Why TLS matters:
- Folder-based streaming receive (`showDirectoryPicker`) requires a **secure context**.
- A secure context usually means `https://...` (or `http://localhost` only).

## Cloudflare (The Public Site, Stage 35)

The public site, https://ephera.pages.dev, runs on Cloudflare's free plan, which needs no card.
Cloudflare Pages serves the files (`cloudflare/pages/`) and passes `/signal`, `/relay`,
`/healthz`, `/readyz` and `/runtime-config` to one Worker (`cloudflare/worker/`) with two kinds
of Durable Object: `Signaling`, one object that holds every room, and `RelayPipe`, one object
for each relay session. The Worker's own `workers.dev` address only sends visitors on to the
site. Unlike a free plan
that stops an idle app, it answers at once at any hour. Rooms live in the Durable Object's
memory only; Workers Logs, traces, Logpush and source maps are off
(`cloudflare/worker/wrangler.jsonc`).

Once:

1. `npm ci --prefix cloudflare` (Wrangler needs Node 22.19 or newer).
2. `npx --prefix cloudflare wrangler login`, which opens the browser to sign in to Cloudflare.
3. `npx --prefix cloudflare wrangler pages project create ephera --production-branch main`;
   the site is then `https://ephera.pages.dev`.
4. A TURN server of your own, if any, in place of Ephera's relay:
   `npx --prefix cloudflare wrangler secret put ICE_SERVERS_JSON --cwd cloudflare/worker`
   reads the JSON from its input. `ICE_TRANSPORT_POLICY` and the `TURN_*` settings of the app
   server below work the same way.

Each release, after pushing the commit:

1. `npm --prefix cloudflare run deploy` builds `cloudflare/pages/dist` from the committed files
   (`git archive HEAD`, so nothing uncommitted can go out), then deploys the Worker and the
   site.
2. `node scripts/verify-live.cjs https://<address>` says the site serves that commit, file by
   file; `STAGING_BASE_URL=https://<address> npm run e2e:staging-smoke` connects two browsers
   through it. In the first minute after a deploy Cloudflare may still answer 404 for a file;
   check again then. The hourly `live-check` workflow keeps comparing.

The free plan's limits (December 2026): 100,000 requests a day that run code, which only the
five paths above do (a visit makes about three; files are free and unlimited). Pages passing a
request on to the Worker adds no request fee, by Cloudflare's pricing; whether it counts a
second time toward this limit, Cloudflare does not say. And, for Durable Objects:

- 100,000 requests. Cloudflare bills an incoming WebSocket message as one twentieth of a
  request but does not say the free plan counts it so. The relay's daily allowance (50,000
  messages, `RELAY_MESSAGES_PER_DAY` in `worker.js`) leaves the rooms half of the day even if
  every message counts whole.
- 13,000 GB-s of running time, each object counted at 128 MB. The rooms' object must stay in
  memory while anyone is connected, since the rooms live nowhere else: at most 10,800 GB-s a
  day, and from 4,700 to 7,000 in the week before Stage 43. A relay object hibernates between
  messages and is billed only while it passes one on.

Past any of them, connecting fails until 00:00 UTC while the page still loads. A deploy restarts the Durable Object, so rooms in
its memory go: connected devices keep their connection, and a waiting room is made again by
its page. A busy object takes the new code within five minutes, not at once (Cloudflare's
default since 2026-10-30), and so does a change of secret: a live check of something new in
the rooms waits that long.

`cloudflare/test/worker.test.cjs` (`npm --prefix cloudflare test`) runs the site and the Worker
locally (`wrangler pages dev`, `wrangler dev`) beside the app server and compares them;
`npm --prefix cloudflare run e2e` runs the browser suite against them.

## Quick Public Staging (No Custom Domain)

You can deploy Ephera to a public `https://` URL without buying a domain first.

This repo includes a Render blueprint:

- `render.yaml`

Render steps:

1. Create a new Render Web Service from this GitHub repo.
2. Use the blueprint settings from `render.yaml` (`npm ci`, `npm start`, health check `/readyz`).
3. Wait for Render to issue a public URL like `https://<service>.onrender.com`.
4. Verify health endpoints:
   - `GET /healthz` should return `200`.
   - `GET /readyz` should return `200`.
5. Run the GitHub Actions `staging-smoke` workflow with that public URL.
6. Run the GitHub Actions `deployed-remote-e2e` workflow:
   - `mode=fast` for a deployed smoke matrix using the main E2E runner.
   - `mode=full` for the broader deployed-compatible matrix.

Notes:

- Keep `staging_signal_url` empty unless signaling is on a separate host.
- `localhost` and private LAN addresses (`192.168.x.x`) cannot be reached by GitHub-hosted runners.
- For production NAT traversal, configure TURN env vars (`TURN_URLS_JSON`, `TURN_AUTH_SECRET`, `TURN_TTL_SECONDS`) before release.

## GitHub Remote E2E Workflow

The repo includes a dedicated workflow:

- `.github/workflows/deployed-remote-e2e.yml`

Supported triggers:

- `workflow_dispatch`
- `repository_dispatch` with event type `staging_deployed`

Manual run inputs:

- `base_url`: deployed HTTPS URL
- `signal_url`: optional WS/WSS override
- `mode`: `fast` or `full`

Repository dispatch payload shape:

```json
{
  "event_type": "staging_deployed",
  "client_payload": {
    "base_url": "https://ephera.pages.dev",
    "signal_url": "",
    "mode": "fast"
  }
}
```

Behavior:

- Waits for `GET /readyz` to report healthy before running browser validation.
- `fast` runs `npm run e2e:remote:fast`.
- `full` runs `npm run e2e:remote`.
- Same-origin signaling is used by default unless `signal_url` is provided.

## Ephera App Server

Run the combined static + signaling server:

```bash
PORT=3000 HOST=0.0.0.0 npm start
```

Serve HTTPS directly (optional):

```bash
TLS_KEY_PATH=/path/key.pem TLS_CERT_PATH=/path/cert.pem PORT=3000 npm start
```

NOTE:
- If you run Ephera behind a TLS reverse proxy, you normally do **not** set `TLS_*` here.
- Ephera is intentionally silent by default. Set `VERBOSE=1` if you want startup output.
- App-server mode enforces same-origin WebSocket `Origin` by default (`ENFORCE_SAME_ORIGIN=1`).
  Keep `Host` and `X-Forwarded-Proto` forwarded correctly from your reverse proxy.
- Health endpoints are available for orchestration:
  - `GET /healthz` (liveness)
  - `GET /readyz` (readiness)

## Runtime TURN/ICE Defaults (Server-Driven)

For production NAT traversal, set TURN/STUN defaults on the app server:

```bash
ICE_SERVERS_JSON='[{"urls":"stun:stun.example.net:3478"},{"urls":"turn:turn.example.net:3478","username":"USER","credential":"PASS"}]' \
ICE_TRANSPORT_POLICY=relay \
npm start
```

Behavior:
- App server exposes `GET /runtime-config` with sanitized ICE defaults.
- Browser client loads these defaults automatically.
- URL-provided ICE config (`iceServers`, `stun`, `turn`, `icePolicy`) still takes precedence.

### Recommended: Dynamic TURN Credentials (No Static TURN Password In Clients)

When using coturn REST auth (`use-auth-secret`), configure Ephera to mint short-lived TURN credentials per request:

```bash
TURN_URLS_JSON='["turn:turn.example.net:3478?transport=udp","turns:turn.example.net:5349?transport=tcp"]' \
TURN_AUTH_SECRET='YOUR_TURN_SHARED_SECRET' \
TURN_TTL_SECONDS=600 \
ICE_TRANSPORT_POLICY=relay \
npm start
```

Behavior:
- Each `GET /runtime-config` call mints a fresh TURN `username` + `credential` pair in RAM.
- Credentials are HMAC-SHA1 signed and expire after `TURN_TTL_SECONDS`.
- No TURN credential history is persisted by Ephera.
- The endpoint answers any caller (the page needs the credentials before it joins a room), so
  anybody can obtain a short-lived credential for your relay. Keep `TURN_TTL_SECONDS` short and
  cap what a credential is worth on the relay itself: in coturn, `total-quota`, `user-quota`
  and `max-bps`.

Validation rules:
- `TURN_URLS_JSON` and `TURN_AUTH_SECRET` must be set together.
- `TURN_AUTH_SECRET` must be at least `16` characters and must not be `change-me-secret`.
- `TURN_TTL_SECONDS` must be between `30` and `86400`.
- `TURN_URLS_JSON` entries must be `turn:` or `turns:` URLs.

## WebSocket Origin Policy (App Server)

Default behavior in `npm start` mode:
- `ENFORCE_SAME_ORIGIN=1` (default): requires `Origin` to match effective request origin.
- Effective protocol honors `X-Forwarded-Proto` when present (for TLS-terminating proxies).

Override (only for controlled/private environments):

```bash
ENFORCE_SAME_ORIGIN=0 npm start
```

If disabling same-origin checks, pair with explicit edge controls (network ACLs, auth gateway, or strict `ALLOWED_ORIGINS`).

## Behind A Reverse Proxy: Set `TRUST_PROXY`

The per-IP limits (`MAX_CONNECTIONS_PER_IP`, `MAX_MESSAGES_PER_IP_PER_WINDOW`, the room-op and
owner-op budgets) are keyed on the client address the server sees. Behind a TLS-terminating proxy or
a platform load balancer that address is the proxy's, so **every visitor shares one budget**: 64
concurrent signaling sockets in total, and one person hammering "join" puts everyone into the
cooldown.

`TRUST_PROXY` is the **number of proxies in front of Ephera that you trust** (`0`, the default,
trusts none; `1`, `true`, `yes` and `on` all mean one).

- Each proxy appends the address it received the request from to `X-Forwarded-For`. With
  `TRUST_PROXY=N`, Ephera takes the Nth entry **from the right**. Whatever a client wrote into the
  header itself sits further left and is ignored, so a client cannot choose the address its limits
  are counted under. (Before Stage 25 the left-most entry was used, which a client can forge
  whenever the proxy appends instead of overwriting.)
- The value has to be an IP address; anything else falls back to the connecting socket's address.
  IPv6 clients are counted per /64 network.
- Set it only if Ephera is reachable **solely** through those proxies. If clients can also reach
  the port directly, they can write the header themselves.
- One proxy you run yourself (the Nginx and Caddy examples below): `TRUST_PROXY=1`.
- If you set the number too low you get the address of one of your own proxies (limits are shared
  again, which is safe). If you set it too high you count an entry a client may have written
  (limits can be evaded). When unsure, use the lower number.

`render.yaml` in this repo sets `TRUST_PROXY=1`. Requests reach a Render service through Cloudflare
and then Render's own proxy, which appends the address it saw: a Cloudflare edge, shared by many
visitors (a published example from February 2026: `X-Forwarded-For: 99.61.165.29, 104.22.17.40`,
the visitor, then the edge). So when the entry a trusted proxy gives is one of Cloudflare's
published addresses (the list in `server/signaling.js`, taken from cloudflare.com/ips on
2026-12-16), Ephera takes the visitor from `CF-Connecting-IP`, which Cloudflare sets itself. From
anywhere else that header is ignored, since a client could write it. This matters most for nearby
devices, which are grouped by this address (Stage 32). If Cloudflare adds ranges, add them to the
list; until then an edge in a new range is counted as before. Not yet measured on the live service:
a phone on mobile data must not see a computer on Wi-Fi under Nearby devices, and two devices on
the same Wi-Fi must see each other. Remove the variable to go back to the old behaviour. Note that
`render.yaml` only applies to services created from it as a Blueprint; otherwise set the variable
in the Render dashboard.

Even on a shared address, one flooding client cannot get the others disconnected: when an
address is over its message budget, only sockets that sent more than an equal share of it are
closed. Sharing an address still means sharing its connection slots.

## Signaling Abuse Controls

The signaling server supports built-in guardrails (all RAM-only, no telemetry). A connection that
is refused (wrong origin, over a cap) or kicked (over a rate limit) is dropped by the server
within a second, whether or not the client cooperates, and does not count against any cap.
Rate windows and cooldowns belong to the address, not to its sockets: reconnecting does not reset
them.

- `ALLOWED_ORIGINS` (comma-separated, or `*`)
- `MAX_CONNECTIONS` (default `2048`)
- `MAX_ROOMS` (default `4096`)
- `MAX_MESSAGES_PER_WINDOW` (default `240`)
- `MESSAGE_RATE_WINDOW_MS` (default `10000`)

Example:

```bash
ALLOWED_ORIGINS='https://app.example.com' \
MAX_CONNECTIONS=5000 \
MAX_ROOMS=10000 \
MAX_MESSAGES_PER_WINDOW=300 \
MESSAGE_RATE_WINDOW_MS=10000 \
npm start
```

## TURN Compose Profile (Reference)

This repo includes a local production-like profile with Ephera + coturn:

```bash
cp deploy/turn.env.example deploy/.env
docker compose --env-file deploy/.env -f deploy/docker-compose.turn.yml up --build
```

Notes:
- Set `PUBLIC_TURN_HOST` to an address reachable by browsers (not container-internal DNS).
- Set `TURN_AUTH_SECRET` in `deploy/.env` (compose profile uses coturn REST auth + dynamic Ephera runtime credentials).
- Open TURN relay UDP range (`TURN_MIN_PORT` to `TURN_MAX_PORT`) in your firewall/security group.
- No persistent TURN log volume is configured (stdout only).

Relay gate commands:

```bash
# One-command local relay gate (compose up -> relay E2E required -> compose down)
npm run gates:relay-local
```

```bash
# Full gates + relay-required (for CI or environments with reachable TURN)
E2E_TURN_URL='turn:TURN_HOST:3478?transport=udp' \
E2E_TURN_URL_TCP='turn:TURN_HOST:3478?transport=tcp' \
E2E_TURN_AUTH_SECRET='TURN_SHARED_SECRET' \
npm run gates:full
```

## Reverse Proxy Examples

### Nginx (TLS termination + no access log)

```nginx
server {
  listen 443 ssl http2;
  server_name example.com;

  ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;

  access_log off;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;

    # WebSocket upgrade
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";

    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
}
```

### Caddy (TLS termination + discard logs)

```caddyfile
example.com {
  reverse_proxy 127.0.0.1:3000

  log {
    output discard
  }
}
```

## Operational Notes

- Ephera signaling rooms are RAM-only. Restarting the server destroys all rooms.
- Keep the signaling + static server same-origin if possible (simplest and safest).
- For NAT traversal at scale, prefer server-driven defaults (`TURN_URLS_JSON`/`TURN_AUTH_SECRET` + `ICE_TRANSPORT_POLICY`) over URL params.
- On Render's free plan the service stops after 15 idle minutes. Since Stage 35 the service there only sends visitors on to Cloudflare, and `.github/workflows/keep-awake.yml` keeps old links quick: it opens `/healthz` every 10 minutes from 06:00 to 02:00 India time. Change the window in its `cron` lines, keeping in mind that the plan's 750 free hours a month are shared by every service on the account and that running out suspends all of them until the next month.
