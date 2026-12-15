/**
 * Queue and SQLite persistence controller bridging AutomationEngine to NativeMessaging.
 */

import { nativeClient } from "../services/native-messaging.js";

export class QueueController {
  constructor(client = nativeClient) {
    this.client = client;
  }

  acquireLease(profileUuid, leaseToken, windowId = null) {
    return this.client.request("lease.acquire", profileUuid, {
      lease_token: leaseToken,
      window_id: windowId,
    });
  }

  releaseLease(profileUuid, leaseToken) {
    return this.client.request("lease.release", profileUuid, {
      lease_token: leaseToken,
    });
  }

  createBatch(profileUuid, params) {
    return this.client.request("batch.create", profileUuid, params);
  }

  getProgress(profileUuid, batchId) {
    return this.client.request("batch.progress", profileUuid, { batch_id: batchId });
  }

  updateBatchStatus(profileUuid, batchId, status) {
    return this.client.request("batch.update_status", profileUuid, {
      batch_id: batchId,
      status,
    });
  }

  getNextPending(profileUuid, batchId) {
    return this.client.request("queue.next_pending", profileUuid, { batch_id: batchId });
  }

  updateQueueItem(profileUuid, payload) {
    return this.client.request("queue.update_item", profileUuid, payload);
  }

  reserveAwb(profileUuid, canonicalFormId, batchId, awb, proofSha256 = null) {
    return this.client.request("awb.reserve", profileUuid, {
      canonical_form_id: canonicalFormId,
      batch_id: batchId,
      awb,
      proof_sha256: proofSha256,
    });
  }

  verifyPreSubmitReservation(profileUuid, canonicalFormId, awb, reservationId) {
    return this.client.request("awb.verify_pre_submit", profileUuid, {
      canonical_form_id: canonicalFormId,
      awb,
      reservation_id: reservationId,
    });
  }

  validateProofFile(profileUuid, filePath, maxFileBytes, expectedSha256 = null) {
    return this.client.request("file.validate", profileUuid, {
      file_path: filePath,
      max_file_bytes: maxFileBytes,
      expected_sha256: expectedSha256,
    });
  }

  resolveAwbProof(profileUuid, folderPath, awb, maxFileBytes) {
    return this.client.request("file.resolve_awb", profileUuid, {
      folder_path: folderPath,
      awb,
      max_file_bytes: maxFileBytes,
    });
  }

  startSubmitAttempt(profileUuid, payload) {
    return this.client.request("attempt.start_submit", profileUuid, payload);
  }

  confirmSubmitted(profileUuid, payload) {
    return this.client.request("attempt.confirm_submitted", profileUuid, payload);
  }

  markUncertain(profileUuid, payload) {
    return this.client.request("attempt.mark_uncertain", profileUuid, payload);
  }

  markFailedPreSubmit(profileUuid, payload) {
    return this.client.request("attempt.mark_failed_pre_submit", profileUuid, payload);
  }

  saveRecoveryState(profileUuid, statePayload) {
    return this.client.request("recovery.save_state", profileUuid, statePayload);
  }
}

export const queueController = new QueueController();
