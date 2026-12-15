/**
 * Centralized activity logger persisted to profile SQLite and broadcast to UI views.
 */

import { nativeClient } from "./native-messaging.js";

export class LoggingService {
  constructor(client = nativeClient) {
    this.client = client;
  }

  async log(profileUuid, { level = "INFO", stage = "ENGINE", message, batchId = null, awb = null, details = null }) {
    const entry = {
      level,
      stage,
      message,
      batch_id: batchId,
      awb,
      details,
      timestamp: new Date().toISOString(),
    };
    try {
      chrome.runtime.sendMessage({ type: "NDR_ACTIVITY_LOG", entry }).catch(() => {});
    } catch (_) {
      // Ignore when no UI listeners are open
    }
    if (!profileUuid) {
      return;
    }
    try {
      await this.client.request("logs.append", profileUuid, entry);
    } catch (_) {
      // Never throw from logging path
    }
  }
}

export const loggingService = new LoggingService();
