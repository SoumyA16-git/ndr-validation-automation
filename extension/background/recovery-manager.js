/**
 * Startup & service-worker-wake crash recovery manager.
 */

import { nativeClient } from "../services/native-messaging.js";
import { profileManager } from "../services/profile-manager.js";

export class RecoveryManager {
  constructor(client = nativeClient) {
    this.client = client;
    this.lastRecoveryReport = null;
  }

  async runStartupRecovery() {
    if (profileManager.status !== "READY" || !profileManager.profileUuid) {
      return { action: "SKIPPED", reason: profileManager.status };
    }
    const report = await this.client.request("recovery.run_startup", profileManager.profileUuid, {});
    this.lastRecoveryReport = report;
    return report;
  }

  async getPersistedState() {
    if (profileManager.status !== "READY" || !profileManager.profileUuid) {
      return null;
    }
    const res = await this.client.request("recovery.get_state", profileManager.profileUuid, {});
    return res.state || null;
  }
}

export const recoveryManager = new RecoveryManager();
