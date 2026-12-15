/**
 * Session manager binding profile state, detected form tab, and AutomationEngine.
 */

import { AutomationEngine } from "../automation/automation-engine.js";
import { formDetector, isSupportedFormUrl } from "../automation/form-detector.js";
import { configurationService } from "../services/configuration-service.js";
import { profileManager } from "../services/profile-manager.js";

export class SessionManager {
  constructor() {
    this.engine = new AutomationEngine(this);
    this.detectedForm = null;
    this.lastBoundTabId = null;
    this.config = null;
    this.initialized = false;
  }

  async ensureInitialized() {
    if (!this.initialized || profileManager.status !== "READY") {
      await profileManager.initialize();
      if (profileManager.status === "READY") {
        this.config = await configurationService.loadAll(profileManager.profileUuid);
        this.initialized = true;
      }
    }
    return profileManager.getSummary();
  }

  async refreshConfig() {
    if (profileManager.status === "READY" && profileManager.profileUuid) {
      this.config = await configurationService.loadAll(profileManager.profileUuid);
    }
    return this.config;
  }

  async detectActiveOrBoundTab(preferBound = true) {
    await this.ensureInitialized();
    const profileUuid = profileManager.profileUuid;

    let targetTabId = null;
    if (preferBound && this.engine.running && this.engine.boundTabId) {
      targetTabId = this.engine.boundTabId;
    } else {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab && isSupportedFormUrl(activeTab.url)) {
        targetTabId = activeTab.id;
      } else if (this.lastBoundTabId) {
        try {
          const prev = await chrome.tabs.get(this.lastBoundTabId);
          if (prev && isSupportedFormUrl(prev.url)) {
            targetTabId = prev.id;
          }
        } catch (_) {
          this.lastBoundTabId = null;
        }
      } else if (activeTab) {
        targetTabId = activeTab.id;
      }
    }

    if (!targetTabId) {
      this.detectedForm = { supported: false, error: "No active browser tab found." };
      return this.detectedForm;
    }

    const detected = await formDetector.detectOnTab(targetTabId, profileUuid);
    if (detected.supported) {
      this.lastBoundTabId = targetTabId;
    }
    this.detectedForm = detected;
    return detected;
  }

  onTabRemoved(tabId) {
    if (this.engine.running && this.engine.boundTabId === tabId) {
      this.engine.handleBoundTabInterrupted("Bound Google Form tab was closed.");
    }
    if (this.lastBoundTabId === tabId) {
      this.lastBoundTabId = null;
    }
  }

  onTabUpdated(tabId, changeInfo) {
    if (!this.engine.running || this.engine.boundTabId !== tabId) {
      return;
    }
    if (changeInfo.url) {
      if (!isSupportedFormUrl(changeInfo.url)) {
        this.engine.handleBoundTabInterrupted(
          "Bound tab navigated away from Google Forms."
        );
      }
    }
  }
}

export const sessionManager = new SessionManager();
