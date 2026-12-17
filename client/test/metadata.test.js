/**
 * EPHERA — Metadata Test (Stage 7)
 *
 * GOAL:
 * Prove META is delivered once per transfer and can carry
 * filename/type/size, in both plaintext and passphrase-encrypted modes.
 *
 * Also: the totals of the run a file belongs to (client/tally.js) travel with it, are
 * left out when they make no sense, and are the first thing dropped when the metadata
 * would not fit.
 */

import { EpheraTransport } from '../transport.js';
import { EpheraSender } from '../sender.js';
import { EpheraReceiver } from '../receiver.js';
import { SessionManager } from '../session/SessionManager.js';
import { deriveAesGcmKey, decryptMeta } from '../crypto.js';

const _dec = new TextDecoder();

function createPatternStream(totalBytes, chunkBytes = 8192) {
  let offset = 0;

  return new ReadableStream({
    pull(controller) {
      if (offset >= totalBytes) {
        controller.close();
        return;
      }

      const size = Math.min(chunkBytes, totalBytes - offset);
      const u8 = new Uint8Array(size);
      for (let i = 0; i < size; i++) u8[i] = (offset + i) & 0xff;
      offset += size;
      controller.enqueue(u8);
    },
  });
}

async function drainStream(stream) {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJsonMeta(u8) {
  let obj = null;
  try {
    obj = JSON.parse(_dec.decode(u8));
  } catch {
    throw new Error('FAIL: META is not valid JSON');
  }
  if (!obj || typeof obj !== 'object') throw new Error('FAIL: META is not an object');
  if (obj.v !== 1) throw new Error(`FAIL: META version mismatch (got ${obj.v})`);
  return obj;
}

const RUN_ID = '0123456789abcdef0123456789abcdef';

async function runScenario({ passphrase, extraMeta = null, check = null }) {
  const totalBytes = 64 * 1024 + 7;
  const metaIn = {
    name: 'hello.txt',
    type: 'text/plain',
    size: totalBytes,
    path: 'folder-a/folder-b/hello.txt',
    ...(extraMeta || null),
  };

  const transportA = new EpheraTransport();
  const transportB = new EpheraTransport();

  transportA.onSend = (data) => transportB._handleIncoming(data);
  transportB.onSend = (data) => transportA._handleIncoming(data);

  await transportA.open();
  await transportB.open();

  const receiver = new EpheraReceiver(transportB);
  const sessionManager = new SessionManager();

  receiver.onSessionEvent = (event) => sessionManager.handleEvent(event);
  receiver.start();

  let session = null;
  let metaEvent = null;

  const drains = [];
  let metaTimer = null;
  let metaResolve = null;
  const metaPromise = new Promise((resolve, reject) => {
    metaResolve = resolve;
    metaTimer = setTimeout(() => reject(new Error('FAIL: META not received')), 2000);
  });

  sessionManager.onSession = (s) => {
    session = s;
    s.onMeta = (e) => {
      metaEvent = e;
      if (metaTimer) {
        clearTimeout(metaTimer);
        metaTimer = null;
      }
      if (metaResolve) {
        const r = metaResolve;
        metaResolve = null;
        r(e);
      }
    };
    drains.push(drainStream(s.getStream()));
  };

  const sender = new EpheraSender(transportA, {
    weight: 1,
    passphrase: passphrase || null,
    meta: metaIn,
  });

  await sender.start(createPatternStream(totalBytes));
  await Promise.all(drains);

  // META must be observed during the session.
  await metaPromise;
  if (!metaEvent) throw new Error('FAIL: META not observed on session');

  const flags = (metaEvent.flags || 0) & 0xff;
  if (!(metaEvent.meta instanceof Uint8Array)) {
    throw new Error('FAIL: META payload missing');
  }
  if (!session) throw new Error('FAIL: session missing');

  let metaObj;
  if (passphrase) {
    if ((flags & 0x01) === 0) {
      throw new Error(`FAIL: expected encrypted META flag, got ${flags}`);
    }
    const key = await deriveAesGcmKey(passphrase, session.transferId);
    const pt = await decryptMeta(key, session.transferId, flags, metaEvent.meta);
    metaObj = parseJsonMeta(pt);
  } else {
    if (flags !== 0) {
      throw new Error(`FAIL: expected plaintext META flags=0, got ${flags}`);
    }
    metaObj = parseJsonMeta(metaEvent.meta);
  }

  if (metaObj.name !== metaIn.name) {
    throw new Error(`FAIL: META name mismatch (got ${metaObj.name}, expected ${metaIn.name})`);
  }
  if (metaObj.type !== metaIn.type) {
    throw new Error(`FAIL: META type mismatch (got ${metaObj.type}, expected ${metaIn.type})`);
  }
  if (metaObj.size !== metaIn.size) {
    throw new Error(`FAIL: META size mismatch (got ${metaObj.size}, expected ${metaIn.size})`);
  }
  if (metaObj.path !== metaIn.path) {
    throw new Error(`FAIL: META path mismatch (got ${metaObj.path}, expected ${metaIn.path})`);
  }
  if (check) check(metaObj, metaEvent.meta.byteLength);

  if (sessionManager.getSessionCount() !== 0) {
    throw new Error(`FAIL: SessionManager not empty (${sessionManager.getSessionCount()})`);
  }

  receiver.destroy();
  sessionManager.destroy();
  transportA.destroy();
  transportB.destroy();
}

function expectNoRun(why) {
  return (metaObj) => {
    for (const key of ['run', 'runFiles', 'runBytes']) {
      if (Object.prototype.hasOwnProperty.call(metaObj, key)) {
        throw new Error(`FAIL: META states ${key} although ${why}`);
      }
    }
  };
}

// A name and a path that fill the metadata up to its limit, so that the run totals are
// what no longer fits.
function metaThatLeavesNoRoom() {
  const name = 'n'.repeat(256);
  const size = 64 * 1024 + 7;
  const enc = new TextEncoder();
  for (let chars = 620; chars >= 1; chars--) {
    // Three bytes each in UTF-8.
    const path = '\u20ac'.repeat(chars);
    const bytes = enc.encode(JSON.stringify({ v: 1, name, type: 'text/plain', size, path })).byteLength;
    if (bytes <= 2048) {
      if (bytes < 2048 - 60) throw new Error('FAIL: could not build metadata near its limit');
      return { name, path };
    }
  }
  throw new Error('FAIL: could not build metadata near its limit');
}

export async function runMetadataTest() {
  console.log('--- STARTING METADATA TEST ---');
  await runScenario({ passphrase: null });
  await runScenario({ passphrase: 'meta-passphrase' });

  // The run a file belongs to, in the clear and encrypted.
  for (const passphrase of [null, 'meta-passphrase']) {
    await runScenario({
      passphrase,
      extraMeta: { run: RUN_ID, runFiles: 12, runBytes: 490733568 },
      check: (metaObj) => {
        if (metaObj.run !== RUN_ID || metaObj.runFiles !== 12 || metaObj.runBytes !== 490733568) {
          throw new Error(`FAIL: META run totals mismatch (got ${JSON.stringify([metaObj.run, metaObj.runFiles, metaObj.runBytes])})`);
        }
      },
    });
  }

  // All three or none.
  await runScenario({ passphrase: null, extraMeta: { run: RUN_ID, runFiles: 0, runBytes: 10 }, check: expectNoRun('the file count is zero') });
  await runScenario({ passphrase: null, extraMeta: { run: 'not-an-id', runFiles: 2, runBytes: 10 }, check: expectNoRun('the run id is not one') });
  await runScenario({ passphrase: null, extraMeta: { run: RUN_ID, runFiles: 2 }, check: expectNoRun('the byte count is missing') });
  await runScenario({ passphrase: null, extraMeta: { runFiles: 2, runBytes: 10 }, check: expectNoRun('there is no run id') });

  // Stage 32: a message is marked as one, in the clear and encrypted; nothing else is.
  for (const passphrase of [null, 'meta-passphrase']) {
    await runScenario({
      passphrase,
      extraMeta: { kind: 'text' },
      check: (metaObj) => {
        if (metaObj.kind !== 'text') throw new Error(`FAIL: META kind lost (got ${JSON.stringify(metaObj.kind)})`);
      },
    });
  }
  // Stage 38: a photo to see once, and a message to read once; `once` belongs to messages.
  for (const passphrase of [null, 'meta-passphrase']) {
    await runScenario({
      passphrase,
      extraMeta: { kind: 'view' },
      check: (metaObj) => {
        if (metaObj.kind !== 'view') throw new Error(`FAIL: META view kind lost (got ${JSON.stringify(metaObj.kind)})`);
      },
    });
    await runScenario({
      passphrase,
      extraMeta: { kind: 'text', once: true },
      check: (metaObj) => {
        if (metaObj.kind !== 'text' || metaObj.once !== true) throw new Error(`FAIL: META once lost (got ${JSON.stringify(metaObj)})`);
      },
    });
  }
  await runScenario({
    passphrase: null,
    extraMeta: { kind: 'view', once: true },
    check: (metaObj) => {
      if ('once' in metaObj) throw new Error('FAIL: once was sent on something that is not a message');
    },
  });
  await runScenario({
    passphrase: null,
    extraMeta: { kind: 'script' },
    check: (metaObj) => {
      if ('kind' in metaObj) throw new Error(`FAIL: an unknown kind was sent (${JSON.stringify(metaObj.kind)})`);
    },
  });

  // Too long with the run totals: the name, the path and the size still arrive.
  const full = metaThatLeavesNoRoom();
  for (const passphrase of [null, 'meta-passphrase']) {
    await runScenario({
      passphrase,
      extraMeta: { ...full, run: RUN_ID, runFiles: 12, runBytes: 490733568 },
      check: expectNoRun('the metadata had no room for it'),
    });
  }
  console.log('--- METADATA TEST PASSED ---');
}
