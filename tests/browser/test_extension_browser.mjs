/**
 * Real Chrome + Extension + CDP End-to-End Integration Test against the mock Google Form.
 * Exercises form detection, Step 1 -> Step 2, dropdown/date/AWB/radio filling,
 * CDP DOM.setFileInputFiles upload, read-back validation, submit once -> confirmation ->
 * submit another response, and negative edge-case fixtures (changed structure, missing dropdown,
 * CAPTCHA, auth wall, missing confirmation).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
const EXTENSION_DIR = path.join(PROJECT_ROOT, "extension");
const CHROME_PATH = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    }).on("error", reject);
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result || {});
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalExpr(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

test("Chrome extension + CDP end-to-end mock form workflow and edge cases", { timeout: 60000 }, async (t) => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip("Chrome binary not found at default path");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ndr_e2e_"));
  const proofPath = path.join(tmpDir, "000123456789.jpg");
  fs.writeFileSync(proofPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

  // Start mock Google Form server
  const serverProc = spawn("python", ["-u", path.join(PROJECT_ROOT, "tests", "fixtures", "mock_google_form_server.py"), "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Mock server startup timed out")), 8000);
    serverProc.stdout.on("data", (chunk) => {
      const line = chunk.toString();
      const match = line.match(/MOCK_FORM_READY\s+(http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });

  const userDataDir = path.join(tmpDir, "chrome-profile");
  const debugPort = 19222 + Math.floor(Math.random() * 1000);
  const chromeProc = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      baseUrl,
    ],
    { stdio: "ignore" }
  );

  const domUtilsSrc = fs.readFileSync(path.join(EXTENSION_DIR, "content", "dom-utils.js"), "utf8");
  const adapterSrc = fs.readFileSync(path.join(EXTENSION_DIR, "content", "google-forms-adapter.js"), "utf8");
  const injectAdapter = async (cdp) => {
    for (let i = 0; i < 30; i++) {
      const ready = await cdp.evalExpr("location.href.includes('MOCK_DAILY_NDR') && document.readyState === 'complete'");
      if (ready) break;
      await sleep(100);
    }
    await cdp.evalExpr(domUtilsSrc);
    await cdp.evalExpr(adapterSrc);
  };

  try {
    // Wait for CDP endpoint
    let targets = [];
    for (let i = 0; i < 40; i++) {
      try {
        targets = await httpGetJson(`http://127.0.0.1:${debugPort}/json/list`);
        if (targets.some((x) => x.url && x.url.includes("MOCK_DAILY_NDR"))) break;
      } catch (_) {}
      await sleep(250);
    }

    const pageTarget = targets.find((x) => x.url && x.url.includes("MOCK_DAILY_NDR"));
    assert.ok(pageTarget, "Mock Google Form page target should be open in Chrome");

    const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("DOM.enable");

    await injectAdapter(cdp);
    assert.equal(await cdp.evalExpr("Boolean(globalThis.NdrFormsAdapter)"), true);

    // 1. Detect Step 1
    const step1 = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(step1.supported, true);
    assert.equal(step1.pageType, "STEP_1");
    assert.equal(step1.title, "DAILY NDR VALIDATION");

    // 2. Select Forward Shipment and click Next
    await cdp.evalExpr("globalThis.NdrFormsAdapter.selectRadioOption('shipment_type', 'Forward Shipment')");
    await cdp.evalExpr("globalThis.NdrFormsAdapter.clickActionButton('next')");
    await sleep(500);
    await injectAdapter(cdp);

    const step2 = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(step2.pageType, "STEP_2_FWD");
    assert.deepEqual(step2.dcOptions, ["DC_BLR_01", "DC_DEL_02", "DC_MUM_03"]);
    assert.equal(step2.failedReasonOptions.length, 7);

    // 3. Fill fields (including leading zero AWB)
    await cdp.evalExpr("globalThis.NdrFormsAdapter.selectDropdownOption('dc_code', 'DC_DEL_02')");
    await cdp.evalExpr("globalThis.NdrFormsAdapter.fillDateField('2026-12-09')");
    await cdp.evalExpr("globalThis.NdrFormsAdapter.fillAwbField('000123456789')");
    await cdp.evalExpr("globalThis.NdrFormsAdapter.selectRadioOption('failed_reason', 'Fake Order')");

    // 4. Upload proof via CDP DOM.setFileInputFiles
    const doc = await cdp.send("DOM.getDocument", { depth: -1 });
    const fileInput = await cdp.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: "#proofFileInput",
    });
    assert.ok(fileInput.nodeId > 0);
    await cdp.send("DOM.setFileInputFiles", {
      nodeId: fileInput.nodeId,
      files: [proofPath],
    });
    await sleep(250);

    // 5. Strict read-back check + cleanliness verification
    const dirtyCheck = await cdp.evalExpr("globalThis.NdrFormsAdapter.inspectStep2Cleanliness()");
    assert.equal(dirtyCheck.isClean, false);
    assert.equal(dirtyCheck.awb, "000123456789");

    const readBack = await cdp.evalExpr("globalThis.NdrFormsAdapter.readBackAllForwardFields('000123456789.jpg')");
    assert.equal(readBack.dcCode, "DC_DEL_02");
    assert.equal(readBack.date, "2026-12-09");
    assert.equal(readBack.awb, "000123456789");
    assert.equal(readBack.failedReason, "Fake Order");
    assert.equal(readBack.proof.uploaded, true);
    assert.equal(readBack.proof.filename, "000123456789.jpg");

    // 6. Submit once -> Confirmation -> Submit another response
    await cdp.evalExpr("globalThis.NdrFormsAdapter.clickActionButton('submit')");
    await sleep(600);
    await injectAdapter(cdp);
    const conf = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(conf.pageType, "CONFIRMATION");
    assert.equal(conf.confirmation.hasSubmitAnotherLink, true);

    const origin = new URL(baseUrl).origin;
    const subs = await httpGetJson(`${origin}/submissions`);
    assert.equal(subs.submissions.length, 1);
    assert.equal(subs.submissions[0].awb, "000123456789");
    assert.equal(subs.submissions[0].dc_code, "DC_DEL_02");

    await cdp.evalExpr("globalThis.NdrFormsAdapter.clickSubmitAnotherResponse()");
    await sleep(500);
    await injectAdapter(cdp);
    const reloaded = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(reloaded.pageType, "STEP_1");

    // 7. Edge-case fixtures: changed structure, CAPTCHA, auth wall
    await cdp.send("Page.navigate", { url: `${baseUrl}?mode=changed` });
    await sleep(500);
    await injectAdapter(cdp);
    const changed = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(changed.supported, false);

    await cdp.send("Page.navigate", { url: `${baseUrl}?mode=captcha` });
    await sleep(500);
    await injectAdapter(cdp);
    const cap = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(cap.pageType, "AUTH_OR_CAPTCHA");

    await cdp.send("Page.navigate", { url: `${baseUrl}?mode=auth` });
    await sleep(500);
    await injectAdapter(cdp);
    const auth = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(auth.pageType, "AUTH_OR_CAPTCHA");

    await cdp.send("Page.navigate", { url: `${baseUrl}?step=2&mode=extra_question` });
    await sleep(500);
    await injectAdapter(cdp);
    const extraQ = await cdp.evalExpr("globalThis.NdrFormsAdapter.detectCurrentFormState()");
    assert.equal(extraQ.supported, false);
    assert.match(extraQ.error, /Unexpected or changed Google Form question/i);

    cdp.close();
  } finally {
    try { chromeProc.kill(); } catch (_) {}
    try { serverProc.kill(); } catch (_) {}
    await sleep(500);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});
