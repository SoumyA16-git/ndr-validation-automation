/**
 * Strict double-read-back pre-submission verification against the immutable batch configuration.
 * Performs two consecutive read-backs separated by 200ms to guard against low-spec lag or autofill revert.
 */

import { sendTabCommand } from "./form-detector.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assertReadBackMatches(rb, expectedFormId, snapshot, awb, proofMeta) {
  const mismatches = [];

  if (rb.canonicalFormId !== expectedFormId) {
    mismatches.push(`Form identity changed (${rb.canonicalFormId} != ${expectedFormId})`);
  }
  if (rb.dcCode !== snapshot.dc_code) {
    mismatches.push(`DC Code mismatch (got '${rb.dcCode}', expected '${snapshot.dc_code}')`);
  }
  if (rb.date !== snapshot.resolved_date) {
    mismatches.push(`Date mismatch (got '${rb.date}', expected '${snapshot.resolved_date}')`);
  }
  if (String(rb.awb) !== String(awb)) {
    mismatches.push(`AWB mismatch (got '${rb.awb}', expected '${awb}')`);
  }
  if (rb.failedReason !== snapshot.failed_reason) {
    mismatches.push(
      `Failed Reason mismatch (got '${rb.failedReason}', expected '${snapshot.failed_reason}')`
    );
  }
  if (!rb.proof || !rb.proof.uploaded || rb.proof.filename !== proofMeta.filename) {
    mismatches.push(
      `Proof verification failed (${(rb.proof && rb.proof.error) || "missing attachment"})`
    );
  }
  if (Array.isArray(rb.validationErrors) && rb.validationErrors.length > 0) {
    mismatches.push(`Form validation alerts present: ${rb.validationErrors.join("; ")}`);
  }

  if (mismatches.length > 0) {
    throw new Error(`Pre-submission verification blocked submit: ${mismatches.join(" | ")}`);
  }
}

export async function verifyPreSubmissionForm(tabId, expectedFormId, snapshot, awb, proofMeta) {
  const resp1 = await sendTabCommand(tabId, {
    type: "CS_READ_BACK_FORWARD",
    expectedFilename: proofMeta.filename,
  });
  if (!resp1 || !resp1.ok || !resp1.readBack) {
    throw new Error((resp1 && resp1.error) || "Pre-submission form read-back #1 failed.");
  }
  assertReadBackMatches(resp1.readBack, expectedFormId, snapshot, awb, proofMeta);

  // Brief settle pause + second independent read-back to ensure values didn't revert on laggy PCs
  await sleep(200);
  const resp2 = await sendTabCommand(tabId, {
    type: "CS_READ_BACK_FORWARD",
    expectedFilename: proofMeta.filename,
  });
  if (!resp2 || !resp2.ok || !resp2.readBack) {
    throw new Error((resp2 && resp2.error) || "Pre-submission form read-back #2 failed.");
  }
  assertReadBackMatches(resp2.readBack, expectedFormId, snapshot, awb, proofMeta);

  return resp2.readBack;
}
