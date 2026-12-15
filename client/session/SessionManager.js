/**
 * EPHERA — SessionManager (Stage 3.2, CANONICAL)
 *
 * RESPONSIBILITIES:
 * - Create TransferSession on MSG_START
 * - Route decoded protocol events by transferId
 * - Own session lifecycle registration & deletion
 * - Abort ALL sessions on channel close
 *
 * GUARANTEES:
 * - O(1) memory per session
 * - No accumulation, buffers, arrays, or queues
 * - No protocol decoding
 * - No transport ownership
 * - No retries, resurrection, or persistence
 */

import { TransferSession } from './TransferSession.js';

// Protocol message types (must match receiver.js)
const MSG_START = 0x01;
const MSG_CHUNK = 0x02;
const MSG_END = 0x03;
const MSG_ABORT = 0x04;
const MSG_META = 0x05;
const RESERVED_TRANSFER_DOMAIN_BIT = 0x80;

function keyHi(transferId) {
    return (
        (transferId[0] << 24) |
        (transferId[1] << 16) |
        (transferId[2] << 8) |
        transferId[3]
    ) >>> 0;
}

function keyLo(transferId) {
    return (
        (transferId[4] << 24) |
        (transferId[5] << 16) |
        (transferId[6] << 8) |
        transferId[7]
    ) >>> 0;
}

// Stage 25 limits. A SessionManager lives for one connection.
//
// A transfer id that has ended is remembered and never accepted again: the id is part
// of every key and nonce, so taking it twice would let recorded frames be delivered a
// second time and would make this side encrypt a second receipt under a used nonce.
// The memory that takes is bounded by refusing new transfers once the connection has
// carried this many.
const MAX_TRANSFERS_PER_CONNECTION = 200000;
// More transfers than this at the same time is not something the sender in this
// codebase does (it queues), so it is refused rather than served.
const MAX_ACTIVE_SESSIONS = 64;

function endedKey(hi, lo) {
    return `${hi.toString(36)}.${lo.toString(36)}`;
}

class SessionManager {
    constructor() {
        /**
         * Map<number, Map<number, TransferSession>>
         *
         * IMPORTANT:
         * - Routing is by transferId *value*, not reference identity.
         * - No stringification keys (no per-chunk allocations).
         */
        this.sessions = new Map();
        this._count = 0;
        this._started = 0;
        this._ended = new Set();

        this.destroyed = false;

        /**
         * Optional callback invoked when a START is refused.
         * reason: 'replayed' | 'too_many_active' | 'connection_limit'
         *
         * (transferId: Uint8Array, reason: string) => void
         */
        this.onRefuse = null;

        /**
         * Optional callback invoked when an ABORT names no transfer in progress here: one
         * that has already ended, or none at all. The transfer id is a view into the frame.
         *
         * (transferId: Uint8Array) => void
         */
        this.onStrayAbort = null;

        /**
         * Optional callback invoked when a new session is created.
         * (Used by app.js / meaning.js)
         *
         * (session: TransferSession) => void
         */
        this.onSession = null;
    }

    /**
     * Entry point for decoded protocol events from receiver.js.
     * This function performs routing ONLY.
     *
     * @param {Object} event
     * @param {number} event.type
     * @param {Uint8Array} event.transferId
     * @param {number} [event.flags]
     * @param {Uint8Array} [event.meta]
     * @param {number} [event.chunkIndex]
     * @param {Uint8Array} [event.payload]
     * @param {number} [event.totalChunks]
     */
    handleEvent(event) {
        if (this.destroyed) return;

        const { type, transferId } = event;

        // Basic sanity check (receiver.js already validates protocol)
        if (!(transferId instanceof Uint8Array) || transferId.length !== 8) {
            return;
        }

        // Stage 9 invariant:
        // transferIds with high bit set are reserved for non-session control
        // domains (e.g., passphrase handshake META). They must never create or
        // mutate TransferSession lifecycle.
        if ((transferId[0] & RESERVED_TRANSFER_DOMAIN_BIT) === RESERVED_TRANSFER_DOMAIN_BIT) {
            return;
        }

        const hi = keyHi(transferId);
        const lo = keyLo(transferId);

        switch (type) {
            case MSG_START:
                this._handleStart(hi, lo, transferId);
                break;

            case MSG_CHUNK:
                this._handleChunk(hi, lo, event.chunkIndex, event.payload);
                break;

            case MSG_END:
                this._handleEnd(hi, lo, event.totalChunks);
                break;

            case MSG_ABORT:
                this._handleAbort(hi, lo, transferId);
                break;

            case MSG_META:
                this._handleMeta(hi, lo, event.flags, event.meta);
                break;

            default:
                // Unknown types are ignored here (receiver.js handles protocol
                // violations). This includes MSG_ACK: flow-control ACKs belong
                // to outbound transfers and never touch an inbound session.
                break;
        }
    }

    /**
     * Channel closed or errored.
     * This is a HARD ABORT for all active sessions.
     */
    handleClose() {
        if (this.destroyed) return;

        for (const bucket of this.sessions.values()) {
            for (const session of bucket.values()) {
                // Channel death = forced abort
                session.handleAbort('channel closed');
            }
        }

        this.sessions.clear();
        this._count = 0;
    }

    /**
     * Destroy the SessionManager itself.
     * Used during full app teardown.
     */
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;

        for (const bucket of this.sessions.values()) {
            for (const session of bucket.values()) {
                session.destroy();
            }
        }

        this.sessions.clear();
        this._count = 0;
        this._ended.clear();
        this.onSession = null;
        this.onRefuse = null;
        this.onStrayAbort = null;
    }

    /* ---------- Internal Handlers ---------- */

    _getBucket(hi, create = false) {
        let bucket = this.sessions.get(hi);
        if (!bucket && create) {
            bucket = new Map();
            this.sessions.set(hi, bucket);
        }
        return bucket;
    }

    _getSession(hi, lo) {
        const bucket = this.sessions.get(hi);
        if (!bucket) return null;
        return bucket.get(lo) || null;
    }

    _setSession(hi, lo, session) {
        const bucket = this._getBucket(hi, true);
        bucket.set(lo, session);
        this._count++;
    }

    _deleteSession(hi, lo) {
        const bucket = this.sessions.get(hi);
        if (!bucket) return;

        if (bucket.delete(lo)) {
            this._count--;
            this._ended.add(endedKey(hi, lo));
        }

        if (bucket.size === 0) {
            this.sessions.delete(hi);
        }
    }

    _refuse(transferId, reason) {
        if (!this.onRefuse) return;
        try {
            this.onRefuse(transferId, reason);
        } catch {
            // Observer failures must never affect routing.
        }
    }

    _handleStart(hi, lo, transferId) {
        // Ignore duplicate START for same transferId
        if (this._getSession(hi, lo)) return;

        if (this._ended.has(endedKey(hi, lo))) {
            this._refuse(transferId, 'replayed');
            return;
        }
        if (this._count >= MAX_ACTIVE_SESSIONS) {
            this._refuse(transferId, 'too_many_active');
            return;
        }
        if (this._started >= MAX_TRANSFERS_PER_CONNECTION) {
            this._refuse(transferId, 'connection_limit');
            return;
        }
        this._started++;

        const session = new TransferSession(transferId);
        this._setSession(hi, lo, session);

        session.handleStart();

        if (this.onSession) {
            this.onSession(session);
        }
    }

    _handleChunk(hi, lo, chunkIndex, payload) {
        const session = this._getSession(hi, lo);
        if (!session) return;

        session.handleChunk(chunkIndex, payload);

        // If the session self-aborted due to an invariant violation,
        // it must be deleted immediately to avoid leaks.
        if (session.destroyed) {
            this._deleteSession(hi, lo);
        }
    }

    _handleEnd(hi, lo, totalChunks) {
        const session = this._getSession(hi, lo);
        if (!session) return;

        session.handleEnd(totalChunks);

        // END is terminal — SessionManager owns deletion
        this._deleteSession(hi, lo);
    }

    _handleAbort(hi, lo, transferId) {
        const session = this._getSession(hi, lo);
        if (!session) {
            // Stage 33: the sender withdrawing an offer that has already arrived in full.
            if (this.onStrayAbort) {
                try {
                    this.onStrayAbort(transferId);
                } catch {}
            }
            return;
        }

        session.handleAbort('aborted by sender');

        // ABORT is terminal — SessionManager owns deletion
        this._deleteSession(hi, lo);
    }

    _handleMeta(hi, lo, flags, meta) {
        const session = this._getSession(hi, lo);
        if (!session) return;

        session.handleMeta(flags, meta);

        if (session.destroyed) {
            this._deleteSession(hi, lo);
        }
    }

    /**
     * For diagnostics only (must not be used for logic).
     */
    getSessionCount() {
        return this._count;
    }
}

export {
    MAX_ACTIVE_SESSIONS,
    MAX_TRANSFERS_PER_CONNECTION,
    SessionManager,
    MSG_START,
    MSG_CHUNK,
    MSG_END,
    MSG_ABORT,
    MSG_META,
};
