/**
 * Sequential, fail-closed NDR Validation Automation Engine.
 * Bound strictly to a single tabId and canonicalFormId per session.
 */

import { loggingService } from "../services/logging-service.js";
import { AdaptiveTiming } from "./adaptive-timing.js";
import { navigateToNextResponse, submitOnceAndConfirm } from "./confirmation-detector.js";
import { uploadProofFileViaCdp } from "./file-uploader.js";
import { formDetector, sendTabCommand } from "./form-detector.js";
import { fillForwardSectionFields, selectForwardShipmentAndAdvance } from "./form-filler.js";
import { validateForwardFormStructure } from "./form-mapper.js";
import { queueController } from "./queue-controller.js";
import { STATES, StateMachine } from "./state-machine.js";
import { verifyPreSubmissionForm } from "./submission-validator.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class AutomationEngine {
  constructor(sessionManager) {
    this.sessionManager = sessionManager;
    this.fsm = new StateMachine(STATES.IDLE);
    this.running = false;
    this.pauseRequested = false;
    this.stopRequested = false;
    this.activeBatchId = null;
    this.boundTabId = null;
    this.boundFormId = null;
    this.currentAwb = null;
    this.lastError = null;
    this.singleFileExpectedSha256 = null;
    this.adaptiveTiming = new AdaptiveTiming();
    this.leaseToken = crypto.randomUUID();
  }

  getSnapshot() {
    return {
      engineState: this.fsm.state,
      running: this.running,
      pauseRequested: this.pauseRequested,
      stopRequested: this.stopRequested,
      activeBatchId: this.activeBatchId,
      boundTabId: this.boundTabId,
      boundFormId: this.boundFormId,
      currentAwb: this.currentAwb,
      lastError: this.lastError,
    };
  }

  _notifyUi() {
    try {
      chrome.runtime.sendMessage({
        type: "NDR_ENGINE_STATE",
        snapshot: this.getSnapshot(),
      }).catch(() => {});
    } catch (_) {
      // Ignore if UI closed
    }
  }

  async _setState(profileUuid, nextState, reason = "", extraRecovery = {}) {
    if (this.fsm.state !== nextState) {
      this.fsm.transition(nextState, reason);
    }
    this._notifyUi();
    if (profileUuid) {
      try {
        await queueController.saveRecoveryState(profileUuid, {
          engine_state: nextState,
          batch_id: this.activeBatchId,
          tab_id: this.boundTabId,
          canonical_form_id: this.boundFormId,
          current_awb: this.currentAwb,
          current_attempt_id: extraRecovery.attemptId || null,
        });
      } catch (_) {
        // Non-fatal except around SUBMITTING where attempt.start_submit persists directly
      }
    }
  }

  requestPause(reason = "Operator requested pause.") {
    this.pauseRequested = true;
    this.lastError = reason;
    this._notifyUi();
  }

  requestStop(reason = "Operator requested stop.") {
    this.stopRequested = true;
    this.lastError = reason;
    this._notifyUi();
  }

  handleBoundTabInterrupted(reason) {
    if (!this.running) return;
    this.pauseRequested = true;
    this.lastError = reason;
    this._notifyUi();
  }

  async startBatch({ profileUuid, tabId, detectedForm, batchId }) {
    if (this.running) {
      throw new Error("An automation batch is already running in this Chrome profile.");
    }

    const lease = await queueController.acquireLease(profileUuid, this.leaseToken);
    if (!lease.acquired) {
      throw new Error("Another window in this Chrome profile currently holds the automation lock.");
    }

    this.running = true;
    this.pauseRequested = false;
    this.stopRequested = false;
    this.activeBatchId = batchId;
    this.boundTabId = tabId;
    this.boundFormId = detectedForm.canonicalFormId;
    this.currentAwb = null;
    this.lastError = null;
    this.singleFileExpectedSha256 = null;
    this.fsm.forceRecoverState(STATES.PAUSED, "prepare_run");

    await loggingService.log(profileUuid, {
      level: "INFO",
      stage: "ENGINE",
      batchId,
      message: `Started batch ${batchId} on tab ${tabId} (${this.boundFormId}).`,
    });

    this._runLoop(profileUuid).catch(async (err) => {
      this.lastError = err.message || String(err);
      this.fsm.forceRecoverState(STATES.FAILED, this.lastError);
      this.running = false;
      this._notifyUi();
      await loggingService.log(profileUuid, {
        level: "ERROR",
        stage: "ENGINE",
        batchId,
        awb: this.currentAwb,
        message: `Engine terminated with error: ${this.lastError}`,
      });
      await queueController.releaseLease(profileUuid, this.leaseToken).catch(() => {});
    });
  }

  async resumeBatch({ profileUuid, tabId, detectedForm, batchId }) {
    return this.startBatch({ profileUuid, tabId, detectedForm, batchId });
  }

  async _waitForNetworkOnline(profileUuid, awb, maxWaitMs = 60000) {
    if (typeof navigator === "undefined" || navigator.onLine !== false) {
      return true;
    }
    await loggingService.log(profileUuid, {
      level: "WARN",
      stage: "NETWORK",
      batchId: this.activeBatchId,
      awb,
      message: "Internet offline detected before Submit; waiting up to 60s for recovery...",
    });
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (this.pauseRequested || this.stopRequested) {
        return false;
      }
      if (typeof navigator === "undefined" || navigator.onLine !== false) {
        this.adaptiveTiming.bumpForSlowness(1.5);
        await loggingService.log(profileUuid, {
          level: "INFO",
          stage: "NETWORK",
          batchId: this.activeBatchId,
          awb,
          message: "Internet connection restored; resuming safely.",
        });
        return true;
      }
      await sleep(1500);
    }
    throw new Error("Internet connection remained offline for >60s before submission.");
  }

  async _waitTabReady(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tab = await chrome.tabs.get(this.boundTabId);
        if (tab && tab.status === "complete") {
          return tab;
        }
      } catch (_) {
        throw new Error("Bound Google Form tab was closed.");
      }
      await sleep(250);
    }
    throw new Error("Timed out waiting for browser tab to finish loading.");
  }

  async _ensureCleanStep2OrReset(profileUuid, detected) {
    if (detected.pageType !== "STEP_2_FWD") {
      return detected;
    }
    const cleanResp = await sendTabCommand(this.boundTabId, { type: "CS_ENSURE_CLEAN_STEP2" });
    if (cleanResp && cleanResp.ok && cleanResp.clean) {
      return detected;
    }
    // Reload fresh viewform URL if stale draft/proof could not be cleared cleanly in place
    const tab = await chrome.tabs.get(this.boundTabId);
    const freshUrl = tab.url.replace(/\/formResponse(\?.*)?$/i, "/viewform");
    await loggingService.log(profileUuid, {
      level: "WARN",
      stage: "CLEANUP",
      batchId: this.activeBatchId,
      awb: this.currentAwb,
      message: "Stale form values detected; reloading fresh Google Form before continuing.",
    });
    await chrome.tabs.update(this.boundTabId, { url: freshUrl });
    await sleep(600);
    await this._waitTabReady(this.adaptiveTiming.getNavigationTimeout());
    const reloaded = await formDetector.detectOnTab(this.boundTabId, profileUuid);
    if (!reloaded.supported) {
      throw new Error(reloaded.error || "Reloaded form is not in a supported state.");
    }
    return reloaded;
  }

  async _ensureBoundTabValid(profileUuid) {
    const tab = await this._waitTabReady(this.adaptiveTiming.getNavigationTimeout());
    const detected = await formDetector.detectOnTab(this.boundTabId, profileUuid);
    if (!detected.supported) {
      throw new Error(detected.error || "Bound tab is no longer on a supported form page.");
    }
    if (detected.canonicalFormId !== this.boundFormId) {
      throw new Error(
        `Bound tab navigated to a different form (${detected.canonicalFormId} != ${this.boundFormId}).`
      );
    }
    if (detected.pageType !== "CONFIRMATION") {
      const check = validateForwardFormStructure(detected);
      if (!check.valid) {
        throw new Error(check.error);
      }
    }
    return { tab, detected };
  }

  async _resolveProofForAwb(profileUuid, snapshot, awb, maxFileBytes) {
    if (snapshot.proof_mode === "single_file") {
      const meta = await queueController.validateProofFile(
        profileUuid,
        snapshot.proof_file_path,
        maxFileBytes,
        this.singleFileExpectedSha256
      );
      if (!this.singleFileExpectedSha256) {
        this.singleFileExpectedSha256 = meta.sha256;
      }
      return meta;
    }
    if (snapshot.proof_mode === "awb_folder") {
      return await queueController.resolveAwbProof(
        profileUuid,
        snapshot.proof_folder_path,
        awb,
        maxFileBytes
      );
    }
    throw new Error(`Unsupported proof mode: ${snapshot.proof_mode}`);
  }

  async _checkBoundaryControl(profileUuid) {
    if (this.stopRequested) {
      await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "STOPPED");
      this.fsm.forceRecoverState(STATES.STOPPED, "stopped_by_user");
      await queueController.saveRecoveryState(profileUuid, {
        engine_state: STATES.STOPPED,
        batch_id: this.activeBatchId,
        tab_id: this.boundTabId,
        canonical_form_id: this.boundFormId,
        current_awb: null,
      });
      await loggingService.log(profileUuid, {
        level: "WARN",
        stage: "CONTROL",
        batchId: this.activeBatchId,
        message: "Batch stopped safely; queue and duplicate protection preserved.",
      });
      return "STOP";
    }
    if (this.pauseRequested) {
      await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "PAUSED");
      this.fsm.forceRecoverState(STATES.PAUSED, "paused_at_boundary");
      await queueController.saveRecoveryState(profileUuid, {
        engine_state: STATES.PAUSED,
        batch_id: this.activeBatchId,
        tab_id: this.boundTabId,
        canonical_form_id: this.boundFormId,
        current_awb: null,
      });
      await loggingService.log(profileUuid, {
        level: "WARN",
        stage: "CONTROL",
        batchId: this.activeBatchId,
        message: this.lastError || "Batch paused safely.",
      });
      return "PAUSE";
    }
    return "CONTINUE";
  }

  async _runLoop(profileUuid) {
    try {
      const progressInit = await queueController.getProgress(profileUuid, this.activeBatchId);
      const snapshot = progressInit.config_snapshot;
      const isDryRun = Boolean(progressInit.is_dry_run);
      const pacingMs = Math.max(500, Number(snapshot.pacing_ms) || 4000);
      const maxRetries = Math.max(0, Math.min(Number(snapshot.safe_retry_count) ?? 2, 3));

      await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "RUNNING");

      while (true) {
        const boundary = await this._checkBoundaryControl(profileUuid);
        if (boundary !== "CONTINUE") {
          break;
        }

        // Renew worker lease each iteration
        const renewed = await queueController.acquireLease(profileUuid, this.leaseToken);
        if (!renewed.acquired) {
          this.pauseRequested = true;
          this.lastError = "Worker lease lost to another window.";
          await this._checkBoundaryControl(profileUuid);
          break;
        }

        this.fsm.forceRecoverState(STATES.DUPLICATE_CHECKING, "fetch_next_pending");
        this._notifyUi();

        const nextResp = await queueController.getNextPending(profileUuid, this.activeBatchId);
        const item = nextResp.item;
        if (!item) {
          await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "COMPLETED");
          await this._setState(profileUuid, STATES.COMPLETED, "queue_empty");
          await loggingService.log(profileUuid, {
            level: "INFO",
            stage: "COMPLETE",
            batchId: this.activeBatchId,
            message: isDryRun ? "Dry Run completed." : "Batch completed cleanly.",
          });
          break;
        }

        const awb = String(item.awb);
        this.currentAwb = awb;
        let reservationId = null;
        let attemptId = null;

        try {
          await this._waitForNetworkOnline(profileUuid, awb, 60000);
          if ((await this._checkBoundaryControl(profileUuid)) !== "CONTINUE") {
            break;
          }

          // Verify bound tab & form structure (stretching timeouts automatically on slow PCs)
          const tDetect0 = Date.now();
          let { detected } = await this._ensureBoundTabValid(profileUuid);
          this.adaptiveTiming.recordSample(Date.now() - tDetect0, 1500);
          const maxFileBytes = detected.maxFileBytes || 10 * 1024 * 1024;

          // Validate proof before reserving AWB
          await this._setState(profileUuid, STATES.PROOF_VALIDATING, "pre_reserve_proof_check");
          const proofMeta = await this._resolveProofForAwb(profileUuid, snapshot, awb, maxFileBytes);

          if (!isDryRun) {
            const res = await queueController.reserveAwb(
              profileUuid,
              this.boundFormId,
              this.activeBatchId,
              awb,
              proofMeta.sha256
            );
            reservationId = res.reservation_id;
            await this._setState(profileUuid, STATES.AWB_RESERVED, "awb_reserved");
          } else {
            this.fsm.forceRecoverState(STATES.AWB_RESERVED, "dry_run_no_reserve");
          }

          // Check pause/stop before interacting with page
          if ((await this._checkBoundaryControl(profileUuid)) !== "CONTINUE") {
            if (!isDryRun && reservationId) {
              await queueController.markFailedPreSubmit(profileUuid, {
                canonical_form_id: this.boundFormId,
                batch_id: this.activeBatchId,
                awb,
                reservation_id: reservationId,
                error_code: "PAUSED_BEFORE_FILL",
                reason: "Paused before form fill; returned to PENDING.",
              });
              await queueController.updateQueueItem(profileUuid, {
                batch_id: this.activeBatchId,
                awb,
                status: "PENDING",
              });
            }
            break;
          }

          const adaptiveElementTimeout = this.adaptiveTiming.getElementTimeout(
            snapshot.element_timeout_ms || 12000
          );
          const adaptiveNavTimeout = this.adaptiveTiming.getNavigationTimeout(
            Math.max(20000, snapshot.element_timeout_ms || 12000)
          );
          const adaptiveUploadTimeout = this.adaptiveTiming.getUploadTimeout(
            snapshot.upload_timeout_ms || 45000
          );
          const adaptiveConfirmTimeout = this.adaptiveTiming.getConfirmTimeout(
            Math.max(30000, snapshot.element_timeout_ms || 12000)
          );

          // If tab is sitting on CONFIRMATION page from a prior submission, click "Submit another response" first
          if (detected.pageType === "CONFIRMATION") {
            await this._setState(profileUuid, STATES.LOADING_NEXT_RESPONSE, "leave_confirmation");
            detected = await navigateToNextResponse(this.boundTabId, adaptiveNavTimeout);
            this.fsm.forceRecoverState(STATES.AWB_RESERVED, "returned_to_step1");
          }

          // Ensure Step 2 has no leftover stale values or open picker dialogs
          if (detected.pageType === "STEP_2_FWD") {
            detected = await this._ensureCleanStep2OrReset(profileUuid, detected);
          }

          // Step 1 -> Step 2 if currently on Step 1
          let activePage = detected.pageType;
          if (activePage === "STEP_1") {
            await this._setState(profileUuid, STATES.SHIPMENT_SELECTING, "select_forward");
            await this._setState(profileUuid, STATES.SECTION_LOADING, "next_to_fwd");
            const tNav0 = Date.now();
            await selectForwardShipmentAndAdvance(
              this.boundTabId,
              adaptiveNavTimeout,
              maxRetries
            );
            this.adaptiveTiming.recordSample(Date.now() - tNav0, 2500);
          }

          // Fill Step 2 fields
          await this._setState(profileUuid, STATES.FIELDS_FILLING, "fill_forward_fields");
          const tFill0 = Date.now();
          await fillForwardSectionFields(
            this.boundTabId,
            snapshot,
            awb,
            maxRetries,
            adaptiveElementTimeout
          );
          this.adaptiveTiming.recordSample(Date.now() - tFill0, 2000);

          // Re-verify proof file unchanged & upload via CDP
          await this._setState(profileUuid, STATES.PROOF_VALIDATING, "reverify_proof");
          const freshProof = await this._resolveProofForAwb(profileUuid, snapshot, awb, maxFileBytes);
          await this._setState(profileUuid, STATES.FILE_UPLOADING, "cdp_file_upload");
          const tUp0 = Date.now();
          await uploadProofFileViaCdp(
            this.boundTabId,
            freshProof,
            adaptiveUploadTimeout,
            (msg) => {
              loggingService.log(profileUuid, {
                level: "INFO",
                stage: "UPLOAD",
                batchId: this.activeBatchId,
                awb,
                message: msg,
              });
            }
          );
          this.adaptiveTiming.recordSample(Date.now() - tUp0, 6000);

          // Strict read-back verification
          await this._setState(profileUuid, STATES.PRE_SUBMISSION_VALIDATION, "read_back_verify");
          await verifyPreSubmissionForm(
            this.boundTabId,
            this.boundFormId,
            snapshot,
            awb,
            freshProof
          );

          if (isDryRun) {
            await queueController.updateQueueItem(profileUuid, {
              batch_id: this.activeBatchId,
              awb,
              status: "DRY_RUN_OK",
              proof_path: freshProof.file_path,
              proof_sha256: freshProof.sha256,
            });
            await loggingService.log(profileUuid, {
              level: "INFO",
              stage: "DRY_RUN",
              batchId: this.activeBatchId,
              awb,
              message: `Dry Run verified form & proof '${freshProof.filename}' without clicking Submit.`,
            });
            // In Dry Run, do not click Submit; pause after verifying item(s)
            await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "COMPLETED");
            await this._setState(profileUuid, STATES.COMPLETED, "dry_run_complete");
            break;
          }

          // Final DB duplicate guard + online check + reservation check before Submit
          await this._waitForNetworkOnline(profileUuid, awb, 60000);
          await queueController.verifyPreSubmitReservation(
            profileUuid,
            this.boundFormId,
            awb,
            reservationId
          );

          // Pause/Stop check right before irreversible Submit click
          if ((await this._checkBoundaryControl(profileUuid)) !== "CONTINUE") {
            await queueController.markFailedPreSubmit(profileUuid, {
              canonical_form_id: this.boundFormId,
              batch_id: this.activeBatchId,
              awb,
              reservation_id: reservationId,
              error_code: "PAUSED_BEFORE_SUBMIT",
              reason: "Paused before clicking Submit.",
            });
            await queueController.updateQueueItem(profileUuid, {
              batch_id: this.activeBatchId,
              awb,
              status: "PENDING",
            });
            break;
          }

          await this._setState(profileUuid, STATES.READY_TO_SUBMIT, "ready_to_submit");

          // Persist durable SUBMITTING intent BEFORE clicking Submit
          const startSubmit = await queueController.startSubmitAttempt(profileUuid, {
            canonical_form_id: this.boundFormId,
            batch_id: this.activeBatchId,
            awb,
            reservation_id: reservationId,
            proof_meta: freshProof,
            config_snapshot: snapshot,
            tab_id: this.boundTabId,
          });
          attemptId = startSubmit.attempt_id;

          this.fsm.transition(STATES.SUBMITTING, "click_submit_once");
          this._notifyUi();

          this.fsm.transition(STATES.VERIFYING_SUBMISSION, "await_confirmation");
          this._notifyUi();

          let confirmationEvidence;
          try {
            const tConf0 = Date.now();
            confirmationEvidence = await submitOnceAndConfirm(
              this.boundTabId,
              adaptiveConfirmTimeout
            );
            this.adaptiveTiming.recordSample(Date.now() - tConf0, 3000);
          } catch (submitErr) {
            // Connection/tab/confirmation failure AFTER Submit click -> UNCERTAIN, NEVER auto-retry
            await queueController.markUncertain(profileUuid, {
              canonical_form_id: this.boundFormId,
              batch_id: this.activeBatchId,
              awb,
              reservation_id: reservationId,
              attempt_id: attemptId,
              tab_id: this.boundTabId,
              reason: submitErr.message,
            });
            this.fsm.transition(STATES.UNCERTAIN, submitErr.message);
            this.pauseRequested = true;
            this.lastError = `AWB ${awb} marked UNCERTAIN: ${submitErr.message}`;
            await loggingService.log(profileUuid, {
              level: "ERROR",
              stage: "SUBMIT",
              batchId: this.activeBatchId,
              awb,
              message: this.lastError,
            });
            await this._checkBoundaryControl(profileUuid);
            break;
          }

          // Record confirmed submission
          await queueController.confirmSubmitted(profileUuid, {
            canonical_form_id: this.boundFormId,
            batch_id: this.activeBatchId,
            awb,
            reservation_id: reservationId,
            attempt_id: attemptId,
            tab_id: this.boundTabId,
            evidence: confirmationEvidence,
          });
          await this._setState(profileUuid, STATES.SUBMITTED, "confirmed", { attemptId });

          await loggingService.log(profileUuid, {
            level: "INFO",
            stage: "SUBMITTED",
            batchId: this.activeBatchId,
            awb,
            message: `AWB ${awb} submitted and confirmed.`,
          });

          // Check if operator requested pause/stop right after confirmation
          if ((await this._checkBoundaryControl(profileUuid)) !== "CONTINUE") {
            break;
          }

          // Check if more pending items exist before clicking "Submit another response"
          const remaining = await queueController.getNextPending(profileUuid, this.activeBatchId);
          if (!remaining.item) {
            await queueController.updateBatchStatus(profileUuid, this.activeBatchId, "COMPLETED");
            await this._setState(profileUuid, STATES.COMPLETED, "all_submitted");
            break;
          }

          await this._setState(profileUuid, STATES.LOADING_NEXT_RESPONSE, "submit_another");
          await navigateToNextResponse(this.boundTabId, adaptiveNavTimeout);

          this.currentAwb = null;
          // Conservative pacing delay before next AWB
          await sleep(pacingMs);
        } catch (itemErr) {
          const msg = itemErr && itemErr.message ? itemErr.message : String(itemErr);
          if (itemErr && itemErr.code === "DUPLICATE_CONFLICT") {
            await queueController.updateQueueItem(profileUuid, {
              batch_id: this.activeBatchId,
              awb,
              status:
                itemErr.details && itemErr.details.scope === "cross_profile"
                  ? "SKIPPED_CROSS_PROFILE"
                  : "SKIPPED_DUPLICATE",
              error_code: "DUPLICATE_CONFLICT",
              error_message: msg,
            });
            await loggingService.log(profileUuid, {
              level: "WARN",
              stage: "DUPLICATE",
              batchId: this.activeBatchId,
              awb,
              message: `Skipped duplicate AWB ${awb}: ${msg}`,
            });
            this.currentAwb = null;
            continue;
          }

          // Pre-submit error: release reservation safely and pause so operator can inspect
          if (reservationId) {
            await queueController
              .markFailedPreSubmit(profileUuid, {
                canonical_form_id: this.boundFormId,
                batch_id: this.activeBatchId,
                awb,
                reservation_id: reservationId,
                error_code: itemErr.code || "PRE_SUBMIT_ERROR",
                reason: msg,
              })
              .catch(() => {});
          } else {
            await queueController
              .updateQueueItem(profileUuid, {
                batch_id: this.activeBatchId,
                awb,
                status: "FAILED",
                error_code: itemErr.code || "PRE_SUBMIT_ERROR",
                error_message: msg,
              })
              .catch(() => {});
          }

          this.lastError = msg;
          this.pauseRequested = true;
          await loggingService.log(profileUuid, {
            level: "ERROR",
            stage: "ERROR",
            batchId: this.activeBatchId,
            awb,
            message: `Paused on AWB ${awb}: ${msg}`,
          });
          await this._checkBoundaryControl(profileUuid);
          break;
        }
      }
    } finally {
      this.running = false;
      this.currentAwb = null;
      this._notifyUi();
      await queueController.releaseLease(profileUuid, this.leaseToken).catch(() => {});
    }
  }
}
