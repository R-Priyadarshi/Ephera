import { runConcurrencyTest } from './concurrency.test.js';
import { runAbortTest } from './abort.test.js';
import { runChannelDeathTest } from './channel-death.test.js';
import { runMemoryTest } from './memory.test.js';
import { runReceiverBackpressureOverflowTest } from './receiver-backpressure-overflow.test.js';
import { runFairnessTest } from './fairness.equal-weights.test.js';
import { runWeightedPriorityFairnessTest } from './fairness.weighted-priority.test.js';
import { runPassphraseEncryptionTest } from './encryption.passphrase.test.js';
import { runCryptoNonceDomainTest } from './crypto.nonce-domains.test.js';
import { runMetadataTest } from './metadata.test.js';
import { runInvitePackageParsingTest } from './invite-package.test.js';
import { runInviteQrPayloadTest } from './invite-qr.test.js';
import { runSchedulerLivenessTest } from './scheduler.liveness.test.js';
import { runTransportBackpressureTest } from './transport.backpressure.test.js';
import { runFlowControlTest } from './flow-control.test.js';
import { runDownloadSinkTest } from './download-sink.test.js';
import { runHandshakeDomainTest } from './handshake-domain.test.js';
import { runCapabilitiesNegotiationTest } from './capabilities.negotiation.test.js';
import { runLinkBindingTest } from './link-binding.test.js';
import { runResumeTest } from './resume.test.js';
import { runWakeLockTest } from './wake-lock.test.js';
import { runTallyTest } from './tally.test.js';
import { runRouteTest } from './route.test.js';
import { runNearbyTest } from './nearby.test.js';
import { runOfferTest } from './offer.test.js';
import { runLivenessTest } from './liveness.test.js';
import { runTransportStartOverTest } from './transport.start-over.test.js';
import { runCpaceTest } from './cpace.test.js';
import { runJoinCodeTest } from './join-code.test.js';
import { runPhotoLocationTest } from './photo-location.test.js';
import { runAlertsTest } from './alerts.test.js';
import { runOfflineCodeTest } from './offline-code.test.js';

async function main() {
  await runConcurrencyTest();
  await runAbortTest();
  await runChannelDeathTest();
  await runMemoryTest();
  await runReceiverBackpressureOverflowTest();

  await runFairnessTest();
  await runWeightedPriorityFairnessTest();

  await runPassphraseEncryptionTest();
  await runCryptoNonceDomainTest();
  await runCapabilitiesNegotiationTest();
  await runInvitePackageParsingTest();
  await runInviteQrPayloadTest();
  await runMetadataTest();
  await runHandshakeDomainTest();
  await runSchedulerLivenessTest();
  await runTransportBackpressureTest();
  await runFlowControlTest();
  await runDownloadSinkTest();
  await runLinkBindingTest();
  await runResumeTest();
  await runWakeLockTest();
  await runTallyTest();
  await runRouteTest();
  await runNearbyTest();
  await runOfferTest();
  await runLivenessTest();
  await runTransportStartOverTest();
  await runCpaceTest();
  await runJoinCodeTest();
  await runPhotoLocationTest();
  await runAlertsTest();
  await runOfflineCodeTest();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
