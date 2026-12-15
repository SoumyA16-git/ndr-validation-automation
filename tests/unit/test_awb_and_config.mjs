import assert from "node:assert/strict";
import test from "node:test";

import { generateUniqueSampleAwbs, parseBulkAwbs } from "../../extension/services/duplicate-service.js";
import {
  configurationService,
  getLocalTodayIso,
  resolveConfiguredDate,
} from "../../extension/services/configuration-service.js";
import { STATES, StateMachine } from "../../extension/automation/state-machine.js";
import { AdaptiveTiming, MAX_ADAPTIVE_TIMEOUT_MS } from "../../extension/automation/adaptive-timing.js";

test("parseBulkAwbs preserves leading zeros and handles all separators", () => {
  const input = "000123456\n00987654, 000123456\tABC0001;  XYZ-99  \r\n00000000000000000000000000000001234567890123456789";
  const res = parseBulkAwbs(input);
  assert.equal(res.totalImported, 6);
  assert.equal(res.uniqueCount, 5);
  assert.equal(res.inInputDuplicateCount, 1);
  assert.equal(res.invalidCount, 0);
  assert.deepEqual(res.uniqueAwbs, [
    "000123456",
    "00987654",
    "ABC0001",
    "XYZ-99",
    "00000000000000000000000000000001234567890123456789",
  ].filter((v, i, a) => a.indexOf(v) === i));
  assert.equal(res.uniqueAwbs[0], "000123456");
});

test("parseBulkAwbs rejects scientific notation, formulas, empty input, and >128 chars", () => {
  assert.equal(parseBulkAwbs("").totalImported, 0);
  assert.equal(parseBulkAwbs("   \n\t ").totalImported, 0);

  const longInvalid = "A".repeat(129);
  const res = parseBulkAwbs(`1.23E+11\n9.87e12\n=HYPERLINK("x")\n@SUM\n${longInvalid}\n0042`);
  assert.equal(res.uniqueCount, 1);
  assert.equal(res.uniqueAwbs[0], "0042");
  assert.equal(res.invalidCount, 5);
});

test("StateMachine enforces valid transitions across all 22 states", () => {
  const fsm = new StateMachine(STATES.IDLE);
  fsm.transition(STATES.FORM_DETECTING);
  fsm.transition(STATES.CONFIG_VALIDATING);
  fsm.transition(STATES.QUEUE_PREPARING);
  fsm.transition(STATES.DUPLICATE_CHECKING);
  fsm.transition(STATES.PROOF_VALIDATING);
  fsm.transition(STATES.AWB_RESERVED);
  fsm.transition(STATES.SHIPMENT_SELECTING);
  fsm.transition(STATES.SECTION_LOADING);
  fsm.transition(STATES.FIELDS_FILLING);
  fsm.transition(STATES.PROOF_VALIDATING);
  fsm.transition(STATES.FILE_UPLOADING);
  fsm.transition(STATES.PRE_SUBMISSION_VALIDATION);
  fsm.transition(STATES.READY_TO_SUBMIT);
  fsm.transition(STATES.SUBMITTING);
  fsm.transition(STATES.VERIFYING_SUBMISSION);
  fsm.transition(STATES.SUBMITTED);
  fsm.transition(STATES.LOADING_NEXT_RESPONSE);
  fsm.transition(STATES.COMPLETED);

  // Also verify Step-2-already-open path
  const fsmStep2 = new StateMachine(STATES.AWB_RESERVED);
  fsmStep2.transition(STATES.FIELDS_FILLING);
  fsmStep2.transition(STATES.FILE_UPLOADING);

  assert.throws(() => {
    const s = new StateMachine(STATES.SUBMITTING);
    s.transition(STATES.IDLE);
  }, /Illegal state transition/);
});

test("ConfigurationService resolves local date, rejects Reverse Pickup, and validates schema", () => {
  const today = getLocalTodayIso(new Date(2026, 11, 9, 23, 55, 0));
  assert.equal(today, "2026-12-09");
  assert.equal(resolveConfiguredDate({ dateMode: "custom", customDate: "2026-12-01" }), "2026-12-01");

  const revCheck = configurationService.validateAgainstFormSchema(
    { global: { activeShipmentType: "Reverse Pickup" }, "Reverse Pickup": {} },
    { supported: true }
  );
  assert.equal(revCheck.valid, false);
  assert.match(revCheck.errors[0], /Reverse Pickup/i);

  const missingDcCheck = configurationService.validateAgainstFormSchema(
    {
      global: { activeShipmentType: "Forward Shipment" },
      "Forward Shipment": {
        dcCode: "DC_MISSING",
        dateMode: "today",
        failedReason: "Fake Order",
        proofMode: "single_file",
        proofFilePath: "C:\\proof.jpg",
      },
    },
    {
      supported: true,
      dcOptions: ["DC_BLR_01", "DC_DEL_02"],
      failedReasonOptions: ["Fake Order", "Misroute"],
    }
  );
  assert.equal(missingDcCheck.valid, false);
  assert.match(missingDcCheck.errors[0], /DC_MISSING/);
});

test("AdaptiveTiming stretches timeouts for slow PCs and caps at 120000ms", () => {
  const t = new AdaptiveTiming();
  assert.equal(t.getElementTimeout(12000), 12000);
  // Slow navigation taking 8s vs 2s baseline -> 4x multiplier
  t.recordSample(8000, 2000);
  assert.equal(t.getElementTimeout(12000), 48000);
  assert.equal(t.getUploadTimeout(45000), MAX_ADAPTIVE_TIMEOUT_MS);
  assert.equal(t.getConfirmTimeout(30000), MAX_ADAPTIVE_TIMEOUT_MS);
});

test("generateUniqueSampleAwbs produces 10 non-repeating AWBs across calls", () => {
  const all = new Set();
  let seq = 1;
  for (let round = 0; round < 50; round++) {
    const res = generateUniqueSampleAwbs(seq, 10, 1700000000000);
    assert.equal(res.awbs.length, 10);
    for (const a of res.awbs) {
      assert.equal(a.length, 12);
      assert.equal(all.has(a), false);
      all.add(a);
    }
    seq = res.nextSeq;
  }
  assert.equal(all.size, 500);
});
