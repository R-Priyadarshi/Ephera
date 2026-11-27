# ARCHITECTURE FREEZE: STAGE 22.0

Stage 22.0 is declared frozen.

## What Stage 22 Adds

Stage 22 adds **receiver-driven flow control**.

Problem:
- WebRTC DataChannels give the receiving side no way to pause the sender.
- Stage 3 kept receiver memory bounded the only way it could: when more than 4 MiB of chunks
  were waiting for the consumer, the transfer was aborted (`receiver backpressure overflow`).
- So any receiver slower than its sender lost the transfer. Measured with a 24 MiB file between
  two local tabs: a consumer delayed by 2 ms per chunk aborted after 11 MiB; at 6 ms per chunk it
  aborted after 6 MiB. A slow disk, a phone, or a busy tab is enough.

Stage 22 solution:
- The receiver acknowledges chunks as it finishes consuming them.
- The sender keeps a bounded number of chunks unacknowledged and waits when that window is full.
- A slow receiver now slows the transfer down instead of breaking it. The same test completes at
  every delay.

## Wire Format

New frame, sent by the consumer of a transfer back to its sender:

```
MSG_ACK = 0x06
[type(1)] [transferId(8)] [ackedChunks(4, big-endian)]
```

Meaning: "chunks `[0, ackedChunks)` of this transfer have been fully consumed here".

- Exactly 13 bytes. Any other length is a protocol violation and destroys the decoder, like every
  other malformed frame.
- `SessionManager` ignores it: an ACK belongs to an outbound transfer and never creates or changes
  an inbound session.

## Negotiation

- Feature name: `flow-v1`, advertised in the Stage 10 capabilities.
- It is optional (not in `requiredFeatures`):
  - The receiver sends ACKs only if the sender advertised `flow-v1`
    (an older decoder would reject the unknown frame type).
  - The sender applies a window only if the receiver advertised `flow-v1`
    (otherwise it would wait for ACKs that never come).
- Without it both sides behave exactly as in Stage 3: bounded queue, deterministic abort.

## Parameters

| Value | Setting | Why |
|---|---|---|
| Window | 48 chunks (about 3 MiB) | Strictly below the receiver's 4 MiB queue bound, so the queue cannot overflow |
| ACK cadence | every 8 chunks consumed | Bounded control traffic: one 13-byte frame per ~512 KiB |
| Hard cap on any window | 56 chunks (`MAX_FLOW_WINDOW_CHUNKS`) | A misconfigured caller can never exceed the receiver bound |

The window is two counters per transfer. Nothing is buffered to implement it.

## Canonical Components

- `client/sender.js`
  - `flowWindowChunks` option, `handleAck()`. `pull()` parks before the next CHUNK while the window
    is full. START and META are never gated. `destroy()` releases a parked `pull()`.
  - ACK input is not trusted: non-integers are ignored, a value beyond what was sent is clamped,
    and an ACK can only move the window forward.
- `client/receiver.js`
  - Decodes `MSG_ACK` strictly; `encodeAckFrame()`.
- `client/app.js`
  - Receive loop acknowledges after each chunk is fully handled (decrypted and written).
  - ACK frames are routed to the matching outbound sender on a synchronous fast path.
- `client/test/flow-control.test.js`
  - Slow consumer completes with a window; the same consumer still fails closed without one;
    malformed/stale/oversized ACKs cannot widen the window; cancel releases a parked sender.
- `e2e/webrtc-app.e2e.cjs`
  - `slow-receiver-flow-control`: 16 MiB to a deliberately slow receiver, in passphrase mode.

## Stage 22 Invariants (Non-Negotiable)

- Bounded receiver queue:
  - The Stage 3 bound stays in force as the last line of defence. Flow control must keep a
    cooperative transfer below it; it must never replace it.
- No trust in ACKs:
  - Peer-supplied ACK values must not let a sender exceed its window or reorder chunks.
- No stall on teardown:
  - Cancel, abort and channel death must release a sender parked on the window promptly.
- O(1) state:
  - Flow control must not introduce buffering on either side.
- Fail closed without negotiation:
  - If the peer did not advertise `flow-v1`, no ACK frames are sent and no window is applied.

## Change Gate

Any change touching Stage 22 behavior must:

- Pass `npm test` (includes `client/test/flow-control.test.js` and the Stage 3 overflow test)
- Pass `npm run e2e` (includes `slow-receiver-flow-control`)
- Pass `npm run e2e:perf` (100 MB transfer with heap and `bufferedAmount` sampling)

NOTE:
- Logical version name: `v0.22.0-flow-control-frozen`
