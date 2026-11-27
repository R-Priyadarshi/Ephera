# ARCHITECTURE FREEZE: STAGE 24.0

Stage 24.0 is declared frozen.

## What Stage 24 Adds

Stage 24 makes a session **survive the ordinary things that go wrong**, and makes the app server
impossible to crash with a request.

### App server

Problem:
- `GET /%00` reached `fs.readFile` with a NUL byte in the path. Node throws that synchronously,
  nothing caught it, and the process exited. Every room lives in RAM, so one unauthenticated
  request ended every waiting session on the server.
- The same static-file code was copied into three entry points, and it served everything under
  `client/`, including tests and build sources.

Solution (`server/static.js`, used by `server/serve.js`, `dev.js` and `dev-secure.js`):
- One resolver that never throws. Malformed encodings, control characters, backslashes and
  traversal are `400`; everything that is not part of the shipped app is `404`.
- Only known static file types are served. `client/test/`, `client/premium-dashboard/`,
  dotfiles and unknown extensions are not reachable.
- Only `GET` and `HEAD` are accepted (`405` otherwise).
- The request handler itself is wrapped: an unexpected exception becomes a `500`, not an exit.

### Session recovery (client)

| Situation | Before | Stage 24 |
|---|---|---|
| Join rejected (wrong key, room gone, room full) | Socket left open; UI stuck as "connected" with every control disabled | Socket closed, typed values kept, plain-language notice, retry works without a reload |
| Other device leaves before a channel exists | Host's room torn down; the invite it shared was dead | Host keeps the room; the same invite keeps working |
| Signaling drops while a host is waiting | Host silently returned to the start | Host reconnects and recreates the room under the same ID and key |
| Connection attempt fails (no route) | Host returned to the start with no message | Host keeps the room and is told why; the other device can retry the same invite |
| Channel closes mid-session | Silent reset | Notice saying what happened and whether a transfer was interrupted |
| Passphrase typed after connecting | Verification could hang forever (one proof sent on the first keystroke, never repeated) | Proof is sent when typing settles and repeated with backoff until both sides are verified |
| Device joins without a passphrase | Told only after the other side became "ready" | Told as soon as the first handshake frame arrives |
| Tab closed mid-transfer | Session ended without warning | Browser asks for confirmation; teardown runs on `pagehide` |

### Signaling payload boundary

The client used to announce each outbound file's MIME type, category and size bucket as an advisory
"meaning" message relayed by the signaling server. That let the server learn something about every
file, which the project's own guarantees rule out. The message is no longer sent (the receiver gets
name, type and size from the peer-to-peer metadata frame, encrypted in passphrase mode). A hint from
an older peer is still displayed. `npm run scan` now fails if the client sends any application
message other than `ready` and `capabilities` through signaling.

### One next action

The dashboard always states the single next thing to do. This is a contract, not styling:
`getGuide()` in `client/app.js` must return a title and a detail for every reachable state, and
every state that blocks sending must say what unblocks it.

## Canonical Components

- `server/static.js`, `server/test/static.test.js`, `server/test/serve.test.js`
  (`testHostileStaticPathsNeverCrashServer`).
- `client/app.js`
  - `connectSignaling()` / `failBeforeRoom()`; `handleRoomMessage()` (one handler for the first and
    the reconnected socket); `handleSignalingSocketClosed()`; `canRecoverWaitingRoom()`;
    `resetPeerLink()`; `handleTransportEnded()`;
    `ensurePassphraseHandshakeLoop()`; `getGuide()` / `renderExperience()`; `showNotice()`.
- `e2e/webrtc-app.e2e.cjs`
  - `failed-join-recovers`, `host-keeps-room-after-early-leave`,
    `waiting-host-survives-signaling-restart`.
  - `owner-disconnect-transfer-ui` no longer races the original owner's automatic reconnect
    (it failed about one run in twenty).
- `e2e/mobile-layout.e2e.cjs`
  - A full two-device session at 320, 360, 390, 430 and 768 px, including a passphrase that is
    typed rather than pasted.
- `scripts/zero-memory-scan.cjs`
  - Rule `signaling-app-message`: the closed list of application messages allowed on signaling.

## Stage 24 Invariants (Non-Negotiable)

- No request may terminate the app server.
- The app server serves the shipped client and nothing else from the repository.
- A failure before a room is entered must leave no open socket and no disabled control behind.
- A host that has shared an invite keeps its room through a peer drop-out and through a signaling
  outage, for as long as its tab stays open.
- Recovery state is RAM only and is cleared by `cleanup()`.
- Passphrase verification must converge whenever both devices hold the same passphrase, however
  and whenever it was entered. Inbound handshake work stays rate limited.
- Every session ending that the person did not ask for is explained on screen.
- Only `ready` and `capabilities` application messages (plus SDP and ICE candidates) go through
  the signaling server. Nothing about a file does.

## Change Gate

Any change touching Stage 24 behavior must:

- Pass `npm run scan`
- Pass `npm test`
- Pass `npm run e2e` and `npm run e2e:mobile`

NOTE:
- Logical version name: `v0.24.0-session-recovery-frozen`
