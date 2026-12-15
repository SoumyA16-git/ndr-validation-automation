/**
 * Validates that discovered form fields match the expected DAILY NDR VALIDATION
 * Forward Shipment structure and detects unexpected form schema mutations.
 */

export function validateForwardFormStructure(detectedState) {
  if (!detectedState || !detectedState.supported) {
    return {
      valid: false,
      error: (detectedState && detectedState.error) || "Form is not supported.",
    };
  }

  if (detectedState.pageType === "STEP_1") {
    const opts = detectedState.shipmentOptions || [];
    if (!opts.includes("Forward Shipment")) {
      return { valid: false, error: "Step 1 is missing 'Forward Shipment' option." };
    }
    return { valid: true };
  }

  if (detectedState.pageType === "STEP_2_FWD") {
    const fieldKeys = new Set((detectedState.fields || []).map((f) => f.key));
    const requiredKeys = ["dc_code", "date", "awb", "failed_reason", "ndr_proof"];
    const missing = requiredKeys.filter((k) => !fieldKeys.has(k));
    if (missing.length > 0) {
      return {
        valid: false,
        error: `Forward Shipment section changed; missing fields: ${missing.join(", ")}`,
      };
    }
    if (!detectedState.hasSubmitButton) {
      return { valid: false, error: "Submit button not found on Forward Shipment section." };
    }
    return { valid: true };
  }

  return {
    valid: false,
    error: `Unexpected form page type: ${detectedState.pageType}`,
  };
}
