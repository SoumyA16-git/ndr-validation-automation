/**
 * Bounded, idempotent form-filling actions before submission.
 */

import { dispatchTrustedClickAt } from "./cdp-helper.js";
import { sendTabCommand } from "./form-detector.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function retryIdempotent(fn, maxRetries = 2, baseDelayMs = 400) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * (attempt + 1));
      }
    }
  }
  throw lastError;
}

async function waitForPageType(tabId, targetTypes, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await sendTabCommand(tabId, { type: "CS_DETECT_FORM" });
      if (resp && resp.ok && resp.state) {
        if (targetTypes.includes(resp.state.pageType)) {
          return resp.state;
        }
        if (resp.state.pageType === "AUTH_OR_CAPTCHA") {
          throw new Error(resp.state.error || "Authentication or CAPTCHA challenge detected.");
        }
      }
    } catch (err) {
      if (/Authentication or CAPTCHA/i.test(err.message)) {
        throw err;
      }
      // Transient error while Google Forms navigates between pages
    }
    await sleep(250);
  }
  return null;
}

export async function selectForwardShipmentAndAdvance(tabId, timeoutMs = 20000, maxRetries = 1) {
  return retryIdempotent(async () => {
    try {
      const resp = await sendTabCommand(tabId, {
        type: "CS_SELECT_SHIPMENT_AND_NEXT",
        shipmentType: "Forward Shipment",
        timeoutMs: Math.min(timeoutMs, 10000),
      });
      if (resp && resp.ok && resp.state) {
        return resp.state;
      }
      if (resp && resp.error && !/message port closed/i.test(resp.error)) {
        throw new Error(resp.error);
      }
    } catch (err) {
      // If Next triggered a page navigation that closed the old content-script port,
      // wait on the tab for STEP_2_FWD to finish loading.
      const navigatedState = await waitForPageType(tabId, ["STEP_2_FWD"], timeoutMs);
      if (navigatedState) {
        return navigatedState;
      }
      throw err;
    }

    const stateAfter = await waitForPageType(tabId, ["STEP_2_FWD"], timeoutMs);
    if (stateAfter) {
      return stateAfter;
    }
    throw new Error("Timed out waiting for Forward Shipment Step 2 section to load.");
  }, maxRetries);
}

async function selectDropdownWithTrustedFallback(tabId, fieldKey, targetValue, elementTimeoutMs = 12000) {
  const synth = await sendTabCommand(tabId, {
    type: "CS_SELECT_DROPDOWN_ONLY",
    fieldKey,
    value: targetValue,
    timeoutMs: Math.min(2500, Math.max(1200, Math.round(elementTimeoutMs * 0.15))),
  });
  if (synth && synth.ok) {
    return synth.selected;
  }
  if (!synth || !synth.needsTrustedClick) {
    throw new Error((synth && synth.error) || `Failed selecting dropdown '${fieldKey}'.`);
  }

  // Google Forms listbox ignored synthetic MouseEvent; use CDP Input.dispatchMouseEvent
  const stage1 = await sendTabCommand(tabId, {
    type: "CS_GET_DROPDOWN_STAGE",
    fieldKey,
    value: targetValue,
  });
  if (!stage1 || !stage1.ok) {
    throw new Error((stage1 && stage1.error) || "Could not locate dropdown bounding box.");
  }
  if (stage1.info.status === "selected") {
    return stage1.info.value;
  }
  if (stage1.info.status === "closed") {
    await dispatchTrustedClickAt(tabId, stage1.info.rect.x, stage1.info.rect.y);
    await sleep(350);
  } else if (stage1.info.status === "opening") {
    // Already expanded; wait briefly without toggling it closed
    await sleep(350);
  }

  // Stretch floating menu wait proportionally on slow PCs (up to elementTimeoutMs)
  const menuDeadline = Date.now() + Math.max(4000, Math.min(elementTimeoutMs, 25000));
  let optRect = null;
  let reclicked = false;
  while (Date.now() < menuDeadline) {
    const stage2 = await sendTabCommand(tabId, {
      type: "CS_GET_DROPDOWN_STAGE",
      fieldKey,
      value: targetValue,
    });
    if (stage2 && stage2.ok && stage2.info.status === "selected") {
      return stage2.info.value;
    }
    if (stage2 && stage2.ok && stage2.info.status === "option_visible") {
      optRect = stage2.info.rect;
      break;
    }
    // If somehow collapsed mid-wait, click once to reopen
    if (stage2 && stage2.ok && stage2.info.status === "closed" && !reclicked) {
      reclicked = true;
      await dispatchTrustedClickAt(tabId, stage2.info.rect.x, stage2.info.rect.y);
    }
    await sleep(250);
  }

  if (!optRect) {
    throw new Error(`Dropdown option '${targetValue}' did not appear after clicking '${fieldKey}'.`);
  }

  await dispatchTrustedClickAt(tabId, optRect.x, optRect.y);

  // Allow slow low-spec DOM to commit aria-selected update
  const verifyDeadline = Date.now() + 4000;
  while (Date.now() < verifyDeadline) {
    await sleep(250);
    const stage3 = await sendTabCommand(tabId, {
      type: "CS_GET_DROPDOWN_STAGE",
      fieldKey,
      value: targetValue,
    });
    if (stage3 && stage3.ok && stage3.info.status === "selected") {
      return stage3.info.value;
    }
  }

  throw new Error(
    `Dropdown '${fieldKey}' selection could not be verified after trusted click (expected '${targetValue}').`
  );
}

export async function fillForwardSectionFields(tabId, snapshot, awb, maxRetries = 1, elementTimeoutMs = 12000) {
  return retryIdempotent(async () => {
    await selectDropdownWithTrustedFallback(tabId, "dc_code", snapshot.dc_code, elementTimeoutMs);
    const resp = await sendTabCommand(tabId, {
      type: "CS_FILL_DATE_AWB_REASON",
      resolvedDate: snapshot.resolved_date,
      awb: String(awb),
      failedReason: snapshot.failed_reason,
    });
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || "Failed filling Date / AWB / Failed Reason.");
    }
    return true;
  }, maxRetries);
}
