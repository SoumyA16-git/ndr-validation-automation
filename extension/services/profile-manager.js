/**
 * Chrome profile UUID identity management and safe recovery detection.
 */

import { nativeClient } from "./native-messaging.js";

const STORAGE_KEY_UUID = "ndrProfileUuid";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuidV4(value) {
  return typeof value === "string" && UUID_V4_RE.test(value.trim());
}

export class ProfileManager {
  constructor(client = nativeClient) {
    this.client = client;
    this.profileUuid = null;
    this.status = "UNINITIALIZED"; // READY | RECOVERY_REQUIRED | DB_ERROR | HOST_UNAVAILABLE
    this.recoveryCandidates = [];
    this.errorMessage = null;
  }

  async initialize() {
    this.errorMessage = null;
    this.recoveryCandidates = [];

    const stored = await chrome.storage.local.get([STORAGE_KEY_UUID]);
    const rawUuid = stored[STORAGE_KEY_UUID];

    // Verify native host connectivity first
    try {
      await this.client.request("ping", null, {});
    } catch (err) {
      this.status = "HOST_UNAVAILABLE";
      this.errorMessage = `Native Messaging Host unreachable: ${err.message}. Run INSTALL.bat or REPAIR.bat.`;
      return this.getSummary();
    }

    if (rawUuid !== undefined && !isValidUuidV4(rawUuid)) {
      // Corrupted UUID stored in chrome.storage.local
      const listed = await this.client.request("profile.list_existing", null, {});
      this.recoveryCandidates = listed.profiles || [];
      this.status = "RECOVERY_REQUIRED";
      this.errorMessage = "Stored Chrome profile UUID is corrupted. Select an existing profile or initialize a new one.";
      return this.getSummary();
    }

    if (!rawUuid) {
      // Check if existing profile databases exist on disk before creating a new one
      const listed = await this.client.request("profile.list_existing", null, {});
      const existing = listed.profiles || [];
      if (existing.length > 0) {
        this.recoveryCandidates = existing;
        this.status = "RECOVERY_REQUIRED";
        this.errorMessage =
          "No profile UUID is bound in this browser extension, but existing profile databases were found on disk. Recover an existing profile or create a separate new profile.";
        return this.getSummary();
      }

      // First clean install on this machine
      const freshUuid = crypto.randomUUID().toLowerCase();
      return await this.bindNewProfile(freshUuid);
    }

    // Existing UUID found in chrome.storage.local
    const normalized = rawUuid.trim().toLowerCase();
    try {
      await this.client.request("profile.init", normalized, { allow_create: false });
      await this.client.request("profile.health_check", normalized, {});
      this.profileUuid = normalized;
      this.status = "READY";
      return this.getSummary();
    } catch (err) {
      if (err.code === "PROFILE_MISSING" || err.code === "DB_CORRUPTED") {
        const listed = await this.client.request("profile.list_existing", null, {});
        this.recoveryCandidates = listed.profiles || [];
        this.status = "RECOVERY_REQUIRED";
        this.errorMessage = err.message;
        return this.getSummary();
      }
      this.status = "DB_ERROR";
      this.errorMessage = err.message;
      return this.getSummary();
    }
  }

  async bindNewProfile(customUuid = null) {
    const newUuid = (customUuid || crypto.randomUUID()).toLowerCase();
    await this.client.request("profile.init", newUuid, { allow_create: true });
    await chrome.storage.local.set({ [STORAGE_KEY_UUID]: newUuid });
    this.profileUuid = newUuid;
    this.status = "READY";
    this.errorMessage = null;
    this.recoveryCandidates = [];
    return this.getSummary();
  }

  async rebindExistingProfile(existingUuid) {
    if (!isValidUuidV4(existingUuid)) {
      throw new Error("Invalid profile UUID selected for recovery.");
    }
    const normalized = existingUuid.trim().toLowerCase();
    await this.client.request("profile.init", normalized, { allow_create: false });
    await this.client.request("profile.health_check", normalized, {});
    await chrome.storage.local.set({ [STORAGE_KEY_UUID]: normalized });
    this.profileUuid = normalized;
    this.status = "READY";
    this.errorMessage = null;
    this.recoveryCandidates = [];
    return this.getSummary();
  }

  getSummary() {
    return {
      profileUuid: this.profileUuid,
      status: this.status,
      errorMessage: this.errorMessage,
      recoveryCandidates: this.recoveryCandidates,
    };
  }
}

export const profileManager = new ProfileManager();
