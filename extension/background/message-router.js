/**
 * Central background message router handling UI -> Background RPCs.
 */

import { formDetector } from "../automation/form-detector.js";
import { queueController } from "../automation/queue-controller.js";
import { configurationService } from "../services/configuration-service.js";
import { parseBulkAwbs } from "../services/duplicate-service.js";
import { loggingService } from "../services/logging-service.js";
import { nativeClient } from "../services/native-messaging.js";
import { profileManager } from "../services/profile-manager.js";
import { recoveryManager } from "./recovery-manager.js";
import { sessionManager } from "./session-manager.js";

async function handleAction(msg) {
  switch (msg.type) {
    case "UI_GET_STATE": {
      const profile = await sessionManager.ensureInitialized();
      const detectedForm =
        profile.status === "READY" || profile.status === "RECOVERY_REQUIRED"
          ? await sessionManager.detectActiveOrBoundTab(true).catch(() => null)
          : null;

      let progress = null;
      let logs = [];
      let uncertainCount = 0;
      let recoveryState = null;

      if (profile.status === "READY" && profile.profileUuid) {
        recoveryState = await recoveryManager.getPersistedState();
        const activeBatchId =
          sessionManager.engine.activeBatchId || (recoveryState && recoveryState.batch_id);
        if (activeBatchId) {
          try {
            progress = await queueController.getProgress(profile.profileUuid, activeBatchId);
          } catch (_) {
            progress = null;
          }
        }
        const logsRes = await nativeClient
          .request("logs.list", profile.profileUuid, {
            batch_id: activeBatchId || null,
            limit: 60,
          })
          .catch(() => ({ logs: [] }));
        logs = logsRes.logs || [];

        const uncRes = await nativeClient
          .request("recovery.list_uncertain", profile.profileUuid, {})
          .catch(() => ({ items: [] }));
        uncertainCount = (uncRes.items || []).length;
      }

      return {
        ok: true,
        profile,
        config: sessionManager.config,
        detectedForm,
        engine: sessionManager.engine.getSnapshot(),
        progress,
        logs,
        uncertainCount,
        recoveryState,
        lastRecoveryReport: recoveryManager.lastRecoveryReport,
      };
    }

    case "UI_DETECT_FORM": {
      await sessionManager.ensureInitialized();
      const detectedForm = await sessionManager.detectActiveOrBoundTab(false);
      return { ok: true, detectedForm };
    }

    case "UI_SCAN_STEP2": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const tabId =
        (sessionManager.detectedForm && sessionManager.detectedForm.tabId) ||
        sessionManager.lastBoundTabId;
      if (!tabId) throw new Error("No Google Form tab detected.");
      const detectedForm = await formDetector.scanStep2FromStep1(tabId, profile.profileUuid);
      sessionManager.detectedForm = detectedForm;
      return { ok: true, detectedForm };
    }

    case "UI_SAVE_SETTINGS": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      await configurationService.saveScope(profile.profileUuid, msg.scope, msg.values);
      const config = await sessionManager.refreshConfig();
      return { ok: true, config };
    }

    case "UI_BROWSE_FILE": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const res = await nativeClient.request("file.browse", profile.profileUuid, {
        mode: msg.mode || "file",
        initial_dir: msg.initialDir || null,
      });
      return { ok: true, ...res };
    }

    case "UI_PRECHECK_BATCH": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const config = await sessionManager.refreshConfig();
      const detectedForm = await sessionManager.detectActiveOrBoundTab(false);
      const parsed = parseBulkAwbs(msg.rawText || "");
      const validation = configurationService.validateAgainstFormSchema(config, detectedForm);

      const snapshot = configurationService.buildImmutableBatchSnapshot(config, detectedForm);
      let precheck = null;
      if (parsed.uniqueAwbs.length > 0 && detectedForm && detectedForm.canonicalFormId) {
        precheck = await nativeClient.request("batch.precheck", profile.profileUuid, {
          canonical_form_id: detectedForm.canonicalFormId,
          awbs: parsed.uniqueAwbs,
          proof_mode: snapshot.proof_mode,
          proof_file_path: snapshot.proof_file_path,
          proof_folder_path: snapshot.proof_folder_path,
          max_file_bytes: detectedForm.maxFileBytes || 10 * 1024 * 1024,
        });
      }

      return {
        ok: true,
        parsed,
        validation,
        snapshot,
        detectedForm,
        precheck,
      };
    }

    case "UI_START_BATCH": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      if (sessionManager.engine.running) {
        throw new Error("A batch is already running.");
      }
      if (!msg.isDryRun && !msg.operatorConfirmed) {
        throw new Error(
          "Operator confirmation is required verifying proof & reason apply to the batch."
        );
      }

      const config = await sessionManager.refreshConfig();
      const detectedForm = await sessionManager.detectActiveOrBoundTab(false);
      const validation = configurationService.validateAgainstFormSchema(config, detectedForm);
      if (!validation.valid) {
        throw new Error(validation.errors.join(" "));
      }

      const parsed = parseBulkAwbs(msg.rawText || "");
      if (parsed.uniqueAwbs.length === 0) {
        throw new Error("No valid unique AWB numbers provided.");
      }

      const snapshot = configurationService.buildImmutableBatchSnapshot(config, detectedForm);

      // Pre-flight check proofs & shared duplicate guard before batch creation
      const precheck = await nativeClient.request("batch.precheck", profile.profileUuid, {
        canonical_form_id: detectedForm.canonicalFormId,
        awbs: parsed.uniqueAwbs,
        proof_mode: snapshot.proof_mode,
        proof_file_path: snapshot.proof_file_path,
        proof_folder_path: snapshot.proof_folder_path,
        max_file_bytes: detectedForm.maxFileBytes || 10 * 1024 * 1024,
      });

      if (precheck.eligible_count === 0) {
        throw new Error("All entered AWBs are already duplicates in this profile or another profile.");
      }
      if (!precheck.proof_report || !precheck.proof_report.valid) {
        const pr = precheck.proof_report || {};
        throw new Error(
          `Proof validation failed (missing=${pr.missing_count || 0}, ambiguous=${pr.ambiguous_count || 0}, invalid=${pr.invalid_count || 0}).`
        );
      }

      const created = await queueController.createBatch(profile.profileUuid, {
        canonical_form_id: detectedForm.canonicalFormId,
        shipment_type: snapshot.shipment_type,
        config_snapshot: snapshot,
        awbs: parsed.uniqueAwbs,
        total_imported: parsed.totalImported,
        in_input_duplicate_count: parsed.inInputDuplicateCount,
        invalid_count: parsed.invalidCount,
        is_dry_run: Boolean(msg.isDryRun),
      });

      await sessionManager.engine.startBatch({
        profileUuid: profile.profileUuid,
        tabId: detectedForm.tabId,
        detectedForm,
        batchId: created.batch_id,
      });

      return { ok: true, batch: created, engine: sessionManager.engine.getSnapshot() };
    }

    case "UI_PAUSE_BATCH": {
      sessionManager.engine.requestPause("Paused by operator.");
      return { ok: true, engine: sessionManager.engine.getSnapshot() };
    }

    case "UI_STOP_BATCH": {
      sessionManager.engine.requestStop("Stopped by operator.");
      return { ok: true, engine: sessionManager.engine.getSnapshot() };
    }

    case "UI_RESUME_BATCH": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      if (sessionManager.engine.running) {
        throw new Error("Automation engine is already running.");
      }

      const recoveryState = await recoveryManager.getPersistedState();
      const batchId =
        msg.batchId ||
        sessionManager.engine.activeBatchId ||
        (recoveryState && recoveryState.batch_id);
      if (!batchId) {
        throw new Error("No paused or stopped batch found to resume.");
      }

      const detectedForm = await sessionManager.detectActiveOrBoundTab(false);
      if (!detectedForm.supported) {
        throw new Error(detectedForm.error || "Open the DAILY NDR VALIDATION Google Form first.");
      }

      const progress = await queueController.getProgress(profile.profileUuid, batchId);
      if (progress.pending === 0) {
        throw new Error("This batch has no remaining pending AWBs.");
      }

      await loggingService.log(profile.profileUuid, {
        level: "INFO",
        stage: "CONTROL",
        batchId,
        message: "Resuming persisted batch.",
      });

      await sessionManager.engine.resumeBatch({
        profileUuid: profile.profileUuid,
        tabId: detectedForm.tabId,
        detectedForm,
        batchId,
      });

      return { ok: true, engine: sessionManager.engine.getSnapshot() };
    }

    case "UI_QUERY_HISTORY": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("history.query", profile.profileUuid, msg.filters || {});
      return { ok: true, ...data };
    }

    case "UI_LIST_BATCHES": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("batch.list", profile.profileUuid, {});
      return { ok: true, ...data };
    }

    case "UI_EXPORT_CSV": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("history.save_export_csv", profile.profileUuid, msg.filters || {});
      return { ok: true, ...data };
    }

    case "UI_IMPORT_CSV": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const detectedForm = await sessionManager.detectActiveOrBoundTab(false);
      const canonicalFormId =
        msg.canonicalFormId || (detectedForm && detectedForm.canonicalFormId);
      if (!canonicalFormId) {
        throw new Error("Open the Google Form first so the canonical form ID is known.");
      }
      const data = await nativeClient.request("history.import_csv", profile.profileUuid, {
        canonical_form_id: canonicalFormId,
        csv_path: msg.csvPath || null,
        csv_text: msg.csvText || null,
        reconcile_uncertain: true,
      });
      return { ok: true, ...data };
    }

    case "UI_LIST_UNCERTAIN": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("recovery.list_uncertain", profile.profileUuid, {});
      return { ok: true, ...data };
    }

    case "UI_RECONCILE_UNCERTAIN": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("recovery.reconcile_uncertain", profile.profileUuid, {
        canonical_form_id: msg.canonicalFormId,
        awb: msg.awb,
        resolution: msg.resolution,
        evidence_note: msg.evidenceNote,
      });
      return { ok: true, ...data };
    }

    case "UI_RECOVER_REBIND_PROFILE": {
      const summary = await profileManager.rebindExistingProfile(msg.profileUuid);
      await sessionManager.refreshConfig();
      await recoveryManager.runStartupRecovery();
      return { ok: true, profile: summary };
    }

    case "UI_RECOVER_NEW_PROFILE": {
      const summary = await profileManager.bindNewProfile();
      await sessionManager.refreshConfig();
      return { ok: true, profile: summary };
    }

    case "UI_BACKUP_LIST": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("backup.list", profile.profileUuid, {});
      return { ok: true, ...data };
    }

    case "UI_BACKUP_CREATE": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      const data = await nativeClient.request("backup.create", profile.profileUuid, {
        label: msg.label || "manual",
      });
      return { ok: true, ...data };
    }

    case "UI_BACKUP_RESTORE": {
      const profile = await sessionManager.ensureInitialized();
      if (profile.status !== "READY") throw new Error("Profile is not ready.");
      if (sessionManager.engine.running) {
        throw new Error("Stop or pause automation before restoring a database backup.");
      }
      const data = await nativeClient.request("backup.restore", profile.profileUuid, {
        filename: msg.filename,
      });
      await sessionManager.refreshConfig();
      return { ok: true, ...data };
    }

    case "UI_RUN_HEALTH_CHECK": {
      const checks = [];
      let pingOk = false;
      try {
        const ping = await nativeClient.request("ping", null, {});
        pingOk = Boolean(ping && ping.status === "ok");
        checks.push({
          name: "Native Messaging Host",
          status: pingOk ? "PASS" : "FAIL",
          detail: pingOk ? `v${ping.host_version} (${ping.data_root})` : "Host unreachable",
        });
      } catch (err) {
        checks.push({
          name: "Native Messaging Host",
          status: "FAIL",
          detail: err.message,
        });
      }

      const profile = await sessionManager.ensureInitialized();
      if (profile.status === "READY" && profile.profileUuid) {
        try {
          const hc = await nativeClient.request("profile.health_check", profile.profileUuid, {});
          checks.push({
            name: "Profile SQLite & Shared Duplicate Guard",
            status: hc.profile_db_ok && hc.shared_guard_ok ? "PASS" : "FAIL",
            detail: `Profile UUID ${profile.profileUuid}`,
          });
        } catch (err) {
          checks.push({
            name: "Profile SQLite & Shared Duplicate Guard",
            status: "FAIL",
            detail: err.message,
          });
        }
      } else {
        checks.push({
          name: "Profile SQLite & Shared Duplicate Guard",
          status: "WARN",
          detail: `Profile state: ${profile.status}`,
        });
      }

      try {
        await new Promise((resolve) => chrome.debugger.getTargets(resolve));
        checks.push({
          name: "Chrome Debugger API",
          status: "PASS",
          detail: "Debugger target API available",
        });
      } catch (err) {
        checks.push({
          name: "Chrome Debugger API",
          status: "FAIL",
          detail: err.message,
        });
      }

      const detected = await sessionManager.detectActiveOrBoundTab(true).catch(() => null);
      checks.push({
        name: "Google Form Detection",
        status: detected && detected.supported ? "PASS" : "WARN",
        detail:
          detected && detected.supported
            ? `${detected.title || "DAILY NDR VALIDATION"} [${detected.pageType}]`
            : (detected && detected.error) || "Open DAILY NDR VALIDATION form tab to verify",
      });

      const cfg = sessionManager.config && sessionManager.config["Forward Shipment"];
      if (cfg && cfg.proofMode === "single_file" && cfg.proofFilePath) {
        try {
          const meta = await nativeClient.request("file.validate", profile.profileUuid, {
            file_path: cfg.proofFilePath,
            max_file_bytes: (detected && detected.maxFileBytes) || 10 * 1024 * 1024,
          });
          checks.push({
            name: "Configured Single Proof File",
            status: "PASS",
            detail: `${meta.filename} (${meta.size_bytes} bytes)`,
          });
        } catch (err) {
          checks.push({
            name: "Configured Single Proof File",
            status: "FAIL",
            detail: err.message,
          });
        }
      } else {
        checks.push({
          name: "Configured Proof Source",
          status: cfg && cfg.proofFolderPath ? "PASS" : "WARN",
          detail:
            cfg && cfg.proofMode === "awb_folder"
              ? cfg.proofFolderPath || "Proof folder not set"
              : "Single proof file path not set yet",
        });
      }

      return { ok: true, checks };
    }

    case "UI_OPEN_SIDEPANEL": {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab && chrome.sidePanel && chrome.sidePanel.open) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown UI action: ${msg.type}` };
  }
}

export function registerMessageRouter() {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type || !message.type.startsWith("UI_")) {
      return false;
    }
    handleAction(message)
      .then(sendResponse)
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      });
    return true;
  });
}
