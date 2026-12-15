/**
 * Exactly-once Submit click, Google Forms confirmation verification,
 * and "Submit another response" navigation.
 */

import { sendTabCommand } from "./form-detector.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pollTabForPageType(tabId, targetPageType, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastSeenError = null;
  while (Date.now() < deadline) {
    try {
      const resp = await sendTabCommand(tabId, { type: "CS_DETECT_FORM" });
      if (resp && resp.ok && resp.state) {
        if (resp.state.pageType === targetPageType) {
          return resp.state;
        }
        if (resp.state.pageType === "AUTH_OR_CAPTCHA") {
          throw new Error(resp.state.error || "Authentication or CAPTCHA challenge detected.");
        }
      }
    } catch (err) {
      lastSeenError = err;
      if (/Authentication or CAPTCHA/i.test(err.message)) {
        throw err;
      }
      // Transient port closure during Google Forms navigation is expected
    }
    await sleep(300);
  }
  throw new Error(
    `Timed out waiting for ${targetPageType} page${lastSeenError ? ` (${lastSeenError.message})` : ""}.`
  );
}

export async function submitOnceAndConfirm(tabId, timeoutMs = 20000) {
  try {
    const clickResp = await sendTabCommand(tabId, { type: "CS_CLICK_SUBMIT" });
    if (clickResp && !clickResp.ok) {
      throw new Error(clickResp.error || "Failed to click Submit button.");
    }
  } catch (err) {
    // If Submit immediately triggered navigation and closed the port, still verify confirmation page
    if (!/message port closed|Receiving end does not exist/i.test(err.message || "")) {
      throw err;
    }
  }

  try {
    const state = await pollTabForPageType(tabId, "CONFIRMATION", timeoutMs);
    return state.confirmation || { isConfirmation: true };
  } catch (err) {
    err.isUncertain = true;
    throw err;
  }
}

export async function navigateToNextResponse(tabId, timeoutMs = 15000) {
  try {
    const resp = await sendTabCommand(tabId, { type: "CS_CLICK_SUBMIT_ANOTHER" });
    if (resp && !resp.ok) {
      throw new Error(resp.error || "Failed clicking 'Submit another response'.");
    }
  } catch (err) {
    if (!/message port closed|Receiving end does not exist/i.test(err.message || "")) {
      throw err;
    }
  }
  return pollTabForPageType(tabId, "STEP_1", timeoutMs);
}
