/**
 * Manifest V3 Background Service Worker entrypoint.
 */

import { registerMessageRouter } from "./message-router.js";
import { recoveryManager } from "./recovery-manager.js";
import { sessionManager } from "./session-manager.js";

registerMessageRouter();

async function bootstrap() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    } catch (_) {
      // Ignore if unsupported
    }
  }
  const summary = await sessionManager.ensureInitialized();
  if (summary.status === "READY") {
    await recoveryManager.runStartupRecovery().catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  bootstrap();
  chrome.alarms.create("ndr-watchdog", { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  bootstrap();
  chrome.alarms.create("ndr-watchdog", { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "ndr-watchdog") {
    sessionManager.ensureInitialized().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  sessionManager.onTabRemoved(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  sessionManager.onTabUpdated(tabId, changeInfo);
});
