/**
 * Content script bridge executing semantic form inspection, filling, and confirmation detection.
 */

(function initContentScript() {
  if (globalThis.__ndrContentScriptInitialized) {
    return;
  }
  globalThis.__ndrContentScriptInitialized = true;

  const U = globalThis.NdrDomUtils;
  const A = globalThis.NdrFormsAdapter;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type || !message.type.startsWith("CS_")) {
      return false;
    }

    (async () => {
      try {
        switch (message.type) {
          case "CS_DETECT_FORM": {
            const state = A.detectCurrentFormState();
            return {
              ok: true,
              state,
              online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
              readyState: typeof document !== "undefined" ? document.readyState : "complete",
            };
          }

          case "CS_ENSURE_CLEAN_STEP2": {
            const check = A.inspectStep2Cleanliness();
            if (check.isClean) {
              return { ok: true, clean: true };
            }
            const cleared = await A.clearStaleFormState();
            return { ok: true, clean: cleared.cleared, needsReload: cleared.needsReload };
          }

          case "CS_EXTRACT_STEP2_OPTIONS": {
            const state = A.detectCurrentFormState();
            if (!state.supported || state.pageType !== "STEP_2_FWD") {
              return { ok: false, error: "Form is not currently on Forward Shipment Step 2." };
            }
            const dcOptions = await A.extractDropdownOptionsLive("dc_code", message.timeoutMs || 8000);
            const updated = A.detectCurrentFormState();
            updated.dcOptions = dcOptions;
            updated.schemaHash = `${updated.canonicalFormId}|FWD|${dcOptions.join(",")}|${updated.failedReasonOptions.join(",")}`;
            return { ok: true, state: updated };
          }

          case "CS_SELECT_SHIPMENT_AND_NEXT": {
            const state = A.detectCurrentFormState();
            if (state.supported && state.pageType === "STEP_2_FWD") {
              return { ok: true, state };
            }
            if (!state.supported || state.pageType !== "STEP_1") {
              return { ok: false, error: `Expected Step 1 page, found ${state.pageType}.` };
            }
            await A.selectRadioOption("shipment_type", message.shipmentType);
            A.clickActionButton("next");
            const nextState = await U.waitForCondition(() => {
              const s = A.detectCurrentFormState();
              return s.pageType === "STEP_2_FWD" || s.pageType === "AUTH_OR_CAPTCHA" ? s : null;
            }, message.timeoutMs || 12000);
            if (!nextState.supported) {
              return { ok: false, error: nextState.error, state: nextState };
            }
            return { ok: true, state: nextState };
          }

          case "CS_SELECT_DROPDOWN_ONLY": {
            try {
              const selected = await A.selectDropdownOption(
                message.fieldKey || "dc_code",
                message.value,
                message.timeoutMs || 1500
              );
              return { ok: true, selected };
            } catch (err) {
              return {
                ok: false,
                needsTrustedClick: Boolean(err && err.needsTrustedDropdownClick),
                error: err && err.message ? err.message : String(err),
              };
            }
          }

          case "CS_GET_DROPDOWN_STAGE": {
            const info = A.getDropdownStageInfo(message.fieldKey || "dc_code", message.value);
            return { ok: true, info };
          }

          case "CS_FILL_DATE_AWB_REASON": {
            const { resolvedDate, awb, failedReason } = message;
            await A.fillDateField(resolvedDate);
            await A.fillAwbField(awb);
            await A.selectRadioOption("failed_reason", failedReason);
            return { ok: true };
          }

          case "CS_FILL_FORWARD_FIELDS": {
            const { dcCode, resolvedDate, awb, failedReason, timeoutMs } = message;
            await A.selectDropdownOption("dc_code", dcCode, timeoutMs || 10000);
            await A.fillDateField(resolvedDate);
            await A.fillAwbField(awb);
            await A.selectRadioOption("failed_reason", failedReason);
            return { ok: true };
          }

          case "CS_OPEN_FILE_PICKER": {
            const res = A.clickAddFileButton();
            return { ok: true, ...res };
          }

          case "CS_WAIT_PROOF_UPLOADED": {
            const { expectedFilename, timeoutMs } = message;
            const status = await U.waitForCondition(() => {
              const s = A.readBackProofStatus(expectedFilename);
              if (s.uploaded) return s;
              if (s.error && /upload failed|couldn'?t upload|file is too large|exceeds/i.test(s.error)) {
                return s;
              }
              return null;
            }, timeoutMs || 45000, 250);
            return { ok: Boolean(status.uploaded), ...status };
          }

          case "CS_READ_BACK_FORWARD": {
            const readBack = A.readBackAllForwardFields(message.expectedFilename);
            return { ok: true, readBack };
          }

          case "CS_CLICK_SUBMIT": {
            A.clickActionButton("submit");
            return { ok: true };
          }

          case "CS_WAIT_CONFIRMATION": {
            const state = await U.waitForCondition(() => {
              const s = A.detectCurrentFormState();
              if (s.pageType === "CONFIRMATION" || s.pageType === "AUTH_OR_CAPTCHA") {
                return s;
              }
              return null;
            }, message.timeoutMs || 20000, 200);
            if (state.pageType === "CONFIRMATION") {
              return { ok: true, state };
            }
            return { ok: false, error: state.error || "Unexpected state after submit.", state };
          }

          case "CS_CLICK_SUBMIT_ANOTHER": {
            A.clickSubmitAnotherResponse();
            return { ok: true };
          }

          case "CS_CLICK_BACK": {
            A.clickActionButton("back");
            return { ok: true };
          }

          default:
            return { ok: false, error: `Unknown content script command: ${message.type}` };
        }
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    })().then(sendResponse);

    return true;
  });
})();
