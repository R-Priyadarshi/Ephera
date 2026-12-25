# ZERO MEMORY MANIFESTO

**Constitutional Law of the Ephera Project**

---

## What Ephera Is

Ephera is a zero-memory, trustless, meaning-first knowledge transport system.

It moves information. It never stores it. It never owns it.

---

## Non-Negotiable Laws

### I. ZERO MEMORY

Ephera will **NEVER**:

- Write data to disk, database, cache, or any persistent storage
- Create logs that contain user data or file contents
- Maintain analytics, metrics, or telemetry about transfers
- Implement backup, recovery, undo, or history features
- Allow data to survive beyond the active transfer session
- Retain any trace of what was transferred after session end

**If a transfer ends or expires, data is permanently gone. This is not a bug. This is the design.**

---

### II. TRUSTLESS BY DESIGN

Ephera will **NEVER**:

- Require user accounts or registration
- Request, infer, or store user identity
- Grant administrators access to user data
- Implement "master keys" or recovery backdoors
- Create systems where the operator can read transfer contents
- Trust any party—including itself—with user data

**The operator must be technically incapable of accessing user data. Policy is not enough. Architecture must enforce this.**

---

### III. TRANSPORT OVER STORAGE

Ephera will **NEVER**:

- Treat files as products to be managed
- Build features around file organization or libraries
- Create server-side file processing pipelines
- Route file bytes through servers when peer-to-peer is possible, unless the person asks to hide
  their address
- Prioritize convenience over the transport-only principle

**Ephera exists only while information is in motion. When motion stops, Ephera disappears.**

---

### IV. MEANING BEFORE BYTES

Ephera will **NEVER**:

- Persist embeddings, summaries, or AI-generated metadata
- Store semantic analysis beyond the active session
- Build permanent knowledge graphs from user content
- Cache previews or thumbnails after session end
- Allow any intelligence layer to outlive its source data

**Understanding may precede transfer. But understanding must die with the transfer.**

---

### V. EPHEMERAL BY DEFAULT

Ephera will **NEVER**:

- Create permanent rooms or channels
- Issue links that do not expire
- Allow users to disable expiration
- Preserve session state across restarts
- Implement "remember me" or session persistence

**Forgetting is enforced, not optional. Expiration is mandatory, not configurable.**

---

## Engineering Constraints

### Architecture

- **Prefer WebRTC peer-to-peer** for all data transfer
- **Servers exist only for signaling, connection coordination, and the relay**
- **No server may read, keep, or inspect file bytes.** Where two devices cannot reach each other
  directly, one hides its address, or a browser has no WebRTC (Stage 46), Ephera's relay
  (Stage 43) passes their connection on: each
  message is sealed end to end before it leaves a device, held only while it is passed on, and
  cannot be read, changed, dropped or replayed without the connection ending
- **End-to-end encryption is mandatory**, not optional
- **Wherever the server runs, it keeps nothing.** On Cloudflare (Stage 35) every room lives in
  one Durable Object's memory; its storage, the cache and every storage binding stay unused,
  and the zero-memory scan fails on any of them
- **What a file says about the person goes only if they choose.** A photo's or video's
  location is removed before sending unless they untick it (Stage 35)
- **A sealed file is the person's own.** It is made and opened on the device (Stage 45): no
  server sees the file or its words, and Ephera keeps neither, as with any file the person saves
- **A sealed note never reaches a server.** It is made and opened on the device and travels in
  the link's fragment (Stage 46), which browsers never send; the page takes it out of the
  address bar once read, and holds it only while it is on the screen
- **A call is never recorded.** Talk live (Stage 46) goes between the devices in it as WebRTC
  media, or, where they cannot reach each other directly, through Ephera's relay, sealed on the
  device like all that passes there (Stage 49). Nothing of it is kept on any of the devices or
  anywhere else, and the size of what passes says nothing of what is said

### Memory Discipline

- **Explicitly zero buffers** after use
- **Revoke object URLs** immediately after consumption
- **Tear down connections deterministically** on session end
- **Enforce backpressure** to prevent memory accumulation
- **Never buffer entire files in memory**—stream only

### Code Hygiene

- **No global state** that persists user data
- **No lazy cleanup**—destruction must be immediate and verified
- **No "temporary" storage** that could become permanent
- **Audit all dependencies** for storage side effects
- **Nothing personal where the system keeps it.** Pop-ups and the tab's title say only what
  kind of thing arrived, never a name or a message, and pop-ups close when the person is back
  (Stage 35)

---

## Product Constraints

Ephera will **NEVER**:

- Add features that require persistence to function
- Implement convenience features that dilute zero-memory guarantees
- Optimize for growth metrics at the cost of principles
- Add analytics that track, profile, or fingerprint users
- Build social features that require identity
- Create sharing features that require accounts

---

## The Litmus Test

Before any feature is approved, it must answer:

1. **Does this require storing user data?** → Reject
2. **Does this require user identity?** → Reject
3. **Does this route data through servers?** → Reject unless unavoidable for signaling
4. **Does this persist beyond the session?** → Reject
5. **Can the operator access user data through this?** → Reject
6. **Does this create a trace of what was transferred?** → Reject

If the answer to any question is "yes," the feature is unconstitutional.

---


## Amendments

This manifesto may only be amended to:

- Strengthen privacy guarantees
- Reduce data exposure
- Improve ephemeral enforcement
- Close architectural loopholes

No amendment may weaken any guarantee in this document.

---

## Closing Declaration

Ephera is not a file sharing service with privacy features.

Ephera is an ephemeral transport layer that refuses to remember.

The absence of memory is not a limitation. It is the product.

**When Ephera forgets, it is working as designed.**

---

*This document is constitutional law. All code, features, and architectural decisions must comply.*
