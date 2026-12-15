/**
 * Profile-scoped configuration management, local date resolution, and form validation.
 */

import { nativeClient } from "./native-messaging.js";

export const DEFAULT_GLOBAL_SETTINGS = {
  activeShipmentType: "Forward Shipment",
  pacingMs: 4000,
  elementTimeoutMs: 12000,
  uploadTimeoutMs: 45000,
  safeRetryCount: 2,
  batchVerificationRequired: true,
};

export const DEFAULT_SHIPMENT_SETTINGS = {
  dcCode: "",
  dateMode: "today", // 'today' | 'custom'
  customDate: "", // YYYY-MM-DD
  failedReason: "",
  proofMode: "single_file", // 'single_file' | 'awb_folder'
  proofFilePath: "",
  proofFolderPath: "",
};

/**
 * Resolve YYYY-MM-DD in the local system timezone (never UTC shift).
 */
export function getLocalTodayIso(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function resolveConfiguredDate(shipmentSettings, now = new Date()) {
  if (!shipmentSettings || shipmentSettings.dateMode !== "custom") {
    return getLocalTodayIso(now);
  }
  const val = String(shipmentSettings.customDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
    throw new Error("Custom date must be in YYYY-MM-DD format.");
  }
  return val;
}

export class ConfigurationService {
  constructor(client = nativeClient) {
    this.client = client;
  }

  async loadAll(profileUuid) {
    const res = await this.client.request("settings.get_all", profileUuid, {});
    const raw = res.settings || {};
    return {
      global: { ...DEFAULT_GLOBAL_SETTINGS, ...(raw.global || {}) },
      "Forward Shipment": {
        ...DEFAULT_SHIPMENT_SETTINGS,
        ...(raw["Forward Shipment"] || {}),
      },
      "Reverse Pickup": {
        ...DEFAULT_SHIPMENT_SETTINGS,
        ...(raw["Reverse Pickup"] || {}),
      },
    };
  }

  async saveScope(profileUuid, shipmentType, values) {
    await this.client.request("settings.save", profileUuid, {
      shipment_type: shipmentType,
      values,
    });
    return true;
  }

  buildImmutableBatchSnapshot(allConfig, formSchema) {
    const shipmentType = allConfig.global.activeShipmentType;
    const shipCfg = allConfig[shipmentType] || DEFAULT_SHIPMENT_SETTINGS;
    const resolvedDate = resolveConfiguredDate(shipCfg);

    return {
      shipment_type: shipmentType,
      dc_code: shipCfg.dcCode,
      date_mode: shipCfg.dateMode,
      custom_date: shipCfg.customDate,
      resolved_date: resolvedDate,
      failed_reason: shipCfg.failedReason,
      proof_mode: shipCfg.proofMode,
      proof_file_path: shipCfg.proofFilePath,
      proof_folder_path: shipCfg.proofFolderPath,
      pacing_ms: Number(allConfig.global.pacingMs) || 4000,
      element_timeout_ms: Number(allConfig.global.elementTimeoutMs) || 12000,
      upload_timeout_ms: Number(allConfig.global.uploadTimeoutMs) || 45000,
      safe_retry_count: Number(allConfig.global.safeRetryCount) ?? 2,
      form_schema_hash: formSchema ? formSchema.schemaHash : "",
      snapshot_created_at: new Date().toISOString(),
    };
  }

  validateAgainstFormSchema(allConfig, detectedForm) {
    const errors = [];
    const shipmentType = allConfig.global.activeShipmentType;
    const shipCfg = allConfig[shipmentType] || DEFAULT_SHIPMENT_SETTINGS;

    if (shipmentType === "Reverse Pickup") {
      errors.push(
        "Reverse Pickup automation is disabled until its exact form structure is provided and verified."
      );
      return { valid: false, errors };
    }

    if (!detectedForm || !detectedForm.supported) {
      errors.push(
        (detectedForm && detectedForm.error) || "Supported DAILY NDR VALIDATION Google Form not detected."
      );
      return { valid: false, errors };
    }

    if (!shipCfg.dcCode) {
      errors.push("DC Code is required.");
    } else if (
      Array.isArray(detectedForm.dcOptions) &&
      detectedForm.dcOptions.length > 0 &&
      !detectedForm.dcOptions.includes(shipCfg.dcCode)
    ) {
      errors.push(`Saved DC Code '${shipCfg.dcCode}' is not available in the open Google Form.`);
    }

    try {
      resolveConfiguredDate(shipCfg);
    } catch (err) {
      errors.push(err.message);
    }

    if (!shipCfg.failedReason) {
      errors.push("Failed Reason is required.");
    } else if (
      Array.isArray(detectedForm.failedReasonOptions) &&
      detectedForm.failedReasonOptions.length > 0 &&
      !detectedForm.failedReasonOptions.includes(shipCfg.failedReason)
    ) {
      errors.push(
        `Saved Failed Reason '${shipCfg.failedReason}' is not available in the open Google Form.`
      );
    }

    if (shipCfg.proofMode === "single_file") {
      if (!shipCfg.proofFilePath) {
        errors.push("Proof file path is required for Single File mode.");
      }
    } else if (shipCfg.proofMode === "awb_folder") {
      if (!shipCfg.proofFolderPath) {
        errors.push("Proof folder path is required for AWB-Based Folder mode.");
      }
    } else {
      errors.push(`Unsupported proof mode: ${shipCfg.proofMode}`);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}

export const configurationService = new ConfigurationService();
