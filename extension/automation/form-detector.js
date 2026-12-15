/**
 * Form detector communicating with the bound tab's content script and persisting
 * verified form schemas in SQLite.
 */

import { nativeClient } from "../services/native-messaging.js";

const SUPPORTED_URL_RE = /^https:\/\/docs\.google\.com\/forms\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i;

export function isSupportedFormUrl(url) {
  return typeof url === "string" && SUPPORTED_URL_RE.test(url);
}

export async function sendTabCommand(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    // Attempt one-time content script injection if tab was opened before extension reload
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [
        "content/dom-utils.js",
        "content/google-forms-adapter.js",
        "content/content-script.js",
      ],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

export class FormDetector {
  constructor(client = nativeClient) {
    this.client = client;
  }

  async detectOnTab(tabId, profileUuid) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isSupportedFormUrl(tab.url)) {
      return {
        supported: false,
        tabId,
        url: tab ? tab.url : null,
        error: "Active tab is not an open Google Form (or local test form).",
      };
    }

    const resp = await sendTabCommand(tabId, { type: "CS_DETECT_FORM" });
    if (!resp || !resp.ok) {
      return {
        supported: false,
        tabId,
        url: tab.url,
        error: (resp && resp.error) || "Failed to inspect form DOM.",
      };
    }

    const detected = { ...resp.state, tabId, url: tab.url };

    // Merge or persist verified Step 2 schema options in SQLite form_profiles
    if (detected.supported && detected.canonicalFormId && profileUuid) {
      if (detected.pageType === "STEP_2_FWD") {
        // Extract full dropdown options if not already expanded in DOM
        if (!detected.dcOptions || detected.dcOptions.length === 0) {
          const optResp = await sendTabCommand(tabId, { type: "CS_EXTRACT_STEP2_OPTIONS" });
          if (optResp && optResp.ok && optResp.state) {
            Object.assign(detected, optResp.state);
          }
        }
        await this.client.request("form_profile.save", profileUuid, {
          canonical_form_id: detected.canonicalFormId,
          title: detected.title || "",
          section_name: detected.sectionName || "FWD",
          schema: {
            dcOptions: detected.dcOptions || [],
            failedReasonOptions: detected.failedReasonOptions || [],
            maxFileBytes: detected.maxFileBytes || 10 * 1024 * 1024,
          },
          schema_hash: detected.schemaHash || "",
        });
      } else if (detected.pageType === "STEP_1") {
        const saved = await this.client.request("form_profile.get", profileUuid, {
          canonical_form_id: detected.canonicalFormId,
        });
        if (saved && saved.form_profile && saved.form_profile.schema) {
          detected.dcOptions = saved.form_profile.schema.dcOptions || [];
          detected.failedReasonOptions = saved.form_profile.schema.failedReasonOptions || [];
          detected.maxFileBytes = saved.form_profile.schema.maxFileBytes || 10 * 1024 * 1024;
          detected.step2SchemaDiscovered = detected.dcOptions.length > 0;
        } else {
          detected.dcOptions = [];
          detected.failedReasonOptions = [];
          detected.step2SchemaDiscovered = false;
        }
      }
    }

    return detected;
  }

  async waitForPage(tabId, targetPageType, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const resp = await sendTabCommand(tabId, { type: "CS_DETECT_FORM" });
        if (resp && resp.ok && resp.state && resp.state.pageType === targetPageType) {
          return resp.state;
        }
      } catch (_) {
        // Transient navigation port closure
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Timed out waiting for form page ${targetPageType}.`);
  }

  async scanStep2FromStep1(tabId, profileUuid) {
    const first = await this.detectOnTab(tabId, profileUuid);
    if (!first.supported) {
      throw new Error(first.error || "Form not detected.");
    }
    if (first.pageType === "STEP_1") {
      try {
        await sendTabCommand(tabId, {
          type: "CS_SELECT_SHIPMENT_AND_NEXT",
          shipmentType: "Forward Shipment",
          timeoutMs: 5000,
        });
      } catch (_) {
        // Port may close during page navigation
      }
      await this.waitForPage(tabId, "STEP_2_FWD", 20000);
      const scanned = await this.detectOnTab(tabId, profileUuid);
      try {
        await sendTabCommand(tabId, { type: "CS_CLICK_BACK" });
      } catch (_) {
        // Port may close during page navigation
      }
      await this.waitForPage(tabId, "STEP_1", 20000).catch(() => {});
      const backState = await this.detectOnTab(tabId, profileUuid);
      return { ...backState, dcOptions: scanned.dcOptions, failedReasonOptions: scanned.failedReasonOptions };
    }
    return first;
  }
}

export const formDetector = new FormDetector();
