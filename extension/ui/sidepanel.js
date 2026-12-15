import { getLocalTodayIso } from "../services/configuration-service.js";
import { generateUniqueSampleAwbs, parseBulkAwbs } from "../services/duplicate-service.js";

const DEFAULT_KNOWN_FAILED_REASONS = [
  "Customer refused to give the OTP",
  "Customer requested for future delivery",
  "Customer unavailable / not reachable",
  "Fake Order",
  "Misroute",
  "Out of delivery area",
  "Payment amount dispute",
];

let appState = null;
let elapsedTimer = null;
let refreshSeq = 0;
let refreshPending = null;

function sendBg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function openPage(name) {
  chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${name}`) });
}

function showNotice(text, kind = "warn") {
  const el = document.getElementById("globalAlert");
  if (!text) {
    el.className = "notice hidden";
    el.textContent = "";
    return;
  }
  el.textContent = text;
  el.className = `notice notice-${kind}`;
}

function populateSelectOptions(selectEl, options, currentVal, placeholder) {
  const prev = currentVal || "";
  selectEl.innerHTML = "";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = placeholder;
  selectEl.appendChild(defaultOpt);

  const unique = Array.from(new Set(options || []));
  if (prev && !unique.includes(prev)) {
    const missingOpt = document.createElement("option");
    missingOpt.value = prev;
    missingOpt.textContent = `${prev} (Not in form)`;
    selectEl.appendChild(missingOpt);
  }
  for (const opt of unique) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    selectEl.appendChild(o);
  }
  selectEl.value = prev;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function renderLogs(logs) {
  const box = document.getElementById("activityLogBox");
  box.innerHTML = "";
  for (const item of logs || []) {
    const line = document.createElement("div");
    line.className = `log-line-${item.level || "INFO"}`;
    const ts = item.created_at || item.timestamp || "";
    const shortTs = ts.length >= 19 ? ts.slice(11, 19) : ts;
    line.textContent = `[${shortTs}] ${item.message}`;
    box.appendChild(line);
  }
  box.scrollTop = box.scrollHeight;
}

function updateInputStats() {
  const raw = document.getElementById("bulkAwbInput").value;
  const parsed = parseBulkAwbs(raw);
  document.getElementById("inputStatsLeft").textContent =
    `Total: ${parsed.totalImported} | Unique: ${parsed.uniqueCount}`;
  document.getElementById("inputStatsRight").textContent =
    `Duplicates: ${parsed.inInputDuplicateCount} | Invalid: ${parsed.invalidCount}`;
}

function renderProgress(progress) {
  if (!progress) {
    document.getElementById("progressLabel").textContent = "Progress: 0 / 0";
    document.getElementById("progressBarFill").style.width = "0%";
    document.getElementById("cntPending").textContent = "0";
    document.getElementById("cntSuccess").textContent = "0";
    document.getElementById("cntDuplicate").textContent = "0";
    document.getElementById("cntFailed").textContent = "0";
    document.getElementById("cntUncertain").textContent = "0";
    document.getElementById("cntInvalid").textContent = "0";
    document.getElementById("progressEta").textContent = "Elapsed: 00:00";
    return;
  }

  const total = progress.eligible_total || 0;
  const done = progress.successful || 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  document.getElementById("progressLabel").textContent =
    `Progress: ${done} / ${total} (${pct}%)${progress.is_dry_run ? " [DRY RUN]" : ""}`;
  document.getElementById("progressBarFill").style.width = `${pct}%`;
  document.getElementById("cntPending").textContent = String(progress.pending || 0);
  document.getElementById("cntSuccess").textContent = String(progress.successful || 0);
  document.getElementById("cntDuplicate").textContent = String(progress.total_duplicate_count || 0);
  document.getElementById("cntFailed").textContent = String(progress.failed || 0);
  document.getElementById("cntUncertain").textContent = String(progress.uncertain || 0);
  document.getElementById("cntInvalid").textContent = String(progress.invalid_count || 0);

  if (progress.started_at) {
    const startMs = Date.parse(progress.started_at);
    const endMs = progress.completed_at ? Date.parse(progress.completed_at) : Date.now();
    const elapsedMs = Math.max(0, endMs - startMs);
    let etaText = `Elapsed: ${formatDuration(elapsedMs)}`;
    if (done >= 2 && progress.pending > 0 && !progress.completed_at) {
      const avgMs = elapsedMs / done;
      etaText += ` | ETA: ${formatDuration(avgMs * progress.pending)}`;
    }
    document.getElementById("progressEta").textContent = etaText;
  }
}

function renderControls(state) {
  const { profile, detectedForm, engine, progress, uncertainCount } = state;
  const isReady = profile.status === "READY";
  const running = Boolean(engine && engine.running);
  const shipmentType = document.getElementById("shipmentTypeSelect").value;
  const formOk = Boolean(detectedForm && detectedForm.supported);

  document.getElementById("startBtn").disabled =
    !isReady || running || !formOk || shipmentType === "Reverse Pickup";
  document.getElementById("pauseBtn").disabled = !running;
  document.getElementById("stopBtn").disabled = !running;

  const canResume =
    isReady &&
    !running &&
    formOk &&
    progress &&
    progress.pending > 0 &&
    ["PAUSED", "STOPPED"].includes(progress.status);
  document.getElementById("resumeBtn").disabled = !canResume;

  // Lock form configuration inputs while a batch is actively running so UI stays consistent with frozen snapshot
  for (const fieldId of [
    "shipmentTypeSelect",
    "dcCodeSelect",
    "dateModeSelect",
    "customDateInput",
    "failedReasonSelect",
    "proofModeSelect",
    "proofPathInput",
    "browseProofBtn",
    "bulkAwbInput",
    "dryRunCheckbox",
  ]) {
    const el = document.getElementById(fieldId);
    if (el) el.disabled = running;
  }

  const setupBox = document.getElementById("profileSetupBox");
  if (profile.status === "RECOVERY_REQUIRED") {
    setupBox.classList.remove("hidden");
  } else {
    setupBox.classList.add("hidden");
  }

  if (profile.status === "HOST_UNAVAILABLE") {
    showNotice(profile.errorMessage, "error");
  } else if (profile.status === "RECOVERY_REQUIRED") {
    showNotice("Select 'Create New Isolated Profile' if this is a separate Chrome profile, or 'Recover Existing Profile' if reinstalling.", "warn");
  } else if (uncertainCount > 0) {
    showNotice(`${uncertainCount} UNCERTAIN submission(s) pending reconciliation in Recovery.`, "warn");
  } else if (shipmentType === "Reverse Pickup") {
    showNotice(
      "Reverse Pickup automation is disabled until its exact form structure is verified.",
      "warn"
    );
  } else if (engine && engine.lastError) {
    showNotice(engine.lastError, "error");
  } else if (detectedForm && !detectedForm.supported) {
    showNotice(detectedForm.error || "Open the DAILY NDR VALIDATION Google Form.", "warn");
  } else {
    showNotice(null);
  }
}

async function refreshState() {
  const mySeq = ++refreshSeq;
  const res = await sendBg({ type: "UI_GET_STATE" });
  if (mySeq !== refreshSeq) {
    // Discard stale out-of-order response
    return;
  }
  if (!res || !res.ok) {
    showNotice((res && res.error) || "Failed loading extension state.", "error");
    return;
  }
  appState = res;
  const { profile, config, detectedForm, engine, progress, logs } = res;

  const dbEl = document.getElementById("dbStatusText");
  if (profile.status === "READY") {
    dbEl.textContent = "Connected";
    dbEl.className = "kv-value status-ok";
  } else {
    dbEl.textContent = profile.status;
    dbEl.className = "kv-value status-err";
  }

  const formEl = document.getElementById("formStatusText");
  const scanRow = document.getElementById("scanStep2Row");
  if (detectedForm && detectedForm.supported) {
    formEl.textContent = `${detectedForm.title || "DAILY NDR VALIDATION"} [${detectedForm.pageType}]`;
    formEl.className = "kv-value status-ok";
    if (detectedForm.pageType === "STEP_1" && !detectedForm.step2SchemaDiscovered) {
      scanRow.classList.remove("hidden");
    } else {
      scanRow.classList.add("hidden");
    }
  } else {
    formEl.textContent = "Not Detected";
    formEl.className = "kv-value status-warn";
    scanRow.classList.add("hidden");
  }

  document.getElementById("engineStatusText").textContent = engine ? engine.engineState : "IDLE";
  document.getElementById("currentAwbText").textContent = (engine && engine.currentAwb) || "-";
  document.getElementById("currentStageText").textContent = engine ? engine.engineState : "IDLE";

  if (config) {
    const activeShipment = config.global.activeShipmentType || "Forward Shipment";
    document.getElementById("shipmentTypeSelect").value = activeShipment;
    const shipCfg = config[activeShipment] || {};

    const dcOptions = (detectedForm && detectedForm.dcOptions) || [];
    const reasonOptions =
      detectedForm && detectedForm.failedReasonOptions && detectedForm.failedReasonOptions.length > 0
        ? detectedForm.failedReasonOptions
        : DEFAULT_KNOWN_FAILED_REASONS;

    populateSelectOptions(
      document.getElementById("dcCodeSelect"),
      dcOptions,
      shipCfg.dcCode,
      "Select DC Code"
    );
    populateSelectOptions(
      document.getElementById("failedReasonSelect"),
      reasonOptions,
      shipCfg.failedReason,
      "Select Reason"
    );

    const dateMode = shipCfg.dateMode || "today";
    document.getElementById("dateModeSelect").value = dateMode;
    const customDateEl = document.getElementById("customDateInput");
    customDateEl.value = shipCfg.customDate || getLocalTodayIso();
    customDateEl.classList.toggle("hidden", dateMode !== "custom");

    const proofMode = shipCfg.proofMode || "single_file";
    document.getElementById("proofModeSelect").value = proofMode;
    document.getElementById("proofPathInput").value =
      proofMode === "single_file" ? shipCfg.proofFilePath || "" : shipCfg.proofFolderPath || "";
  }

  renderProgress(progress);
  renderLogs(logs);
  renderControls(res);
}

async function saveCurrentShipmentSettings() {
  if (!appState || appState.profile.status !== "READY") return;
  const activeShipment = document.getElementById("shipmentTypeSelect").value;
  await sendBg({
    type: "UI_SAVE_SETTINGS",
    scope: "global",
    values: { activeShipmentType: activeShipment },
  });

  const proofMode = document.getElementById("proofModeSelect").value;
  const proofPath = document.getElementById("proofPathInput").value.trim();
  const existingCfg = (appState.config && appState.config[activeShipment]) || {};

  const values = {
    dcCode: document.getElementById("dcCodeSelect").value,
    dateMode: document.getElementById("dateModeSelect").value,
    customDate: document.getElementById("customDateInput").value,
    failedReason: document.getElementById("failedReasonSelect").value,
    proofMode,
    proofFilePath: proofMode === "single_file" ? proofPath : existingCfg.proofFilePath || "",
    proofFolderPath: proofMode === "awb_folder" ? proofPath : existingCfg.proofFolderPath || "",
  };

  const saved = await sendBg({
    type: "UI_SAVE_SETTINGS",
    scope: activeShipment,
    values,
  });
  if (saved && saved.ok) {
    appState.config = saved.config;
  }
  renderControls(appState);
}

document.getElementById("refreshBtn").addEventListener("click", refreshState);

document.getElementById("spNewProfileBtn").addEventListener("click", async () => {
  const res = await sendBg({ type: "UI_RECOVER_NEW_PROFILE" });
  if (!res || !res.ok) {
    showNotice((res && res.error) || "Failed creating new profile.", "error");
    return;
  }
  await refreshState();
});

document.getElementById("spRecoverProfileBtn").addEventListener("click", () => openPage("recovery.html"));

document.getElementById("scanStep2Btn").addEventListener("click", async () => {
  const btn = document.getElementById("scanStep2Btn");
  btn.disabled = true;
  showNotice("Scanning Forward Shipment options from Google Form...", "ok");
  try {
    const res = await sendBg({ type: "UI_SCAN_STEP2" });
    if (!res || !res.ok) {
      showNotice((res && res.error) || "Failed scanning Step 2 options.", "error");
      return;
    }
    await refreshState();
  } finally {
    btn.disabled = false;
  }
});

for (const id of [
  "shipmentTypeSelect",
  "dcCodeSelect",
  "dateModeSelect",
  "customDateInput",
  "failedReasonSelect",
  "proofModeSelect",
  "proofPathInput",
]) {
  document.getElementById(id).addEventListener("change", async () => {
    if (id === "dateModeSelect") {
      document
        .getElementById("customDateInput")
        .classList.toggle("hidden", document.getElementById("dateModeSelect").value !== "custom");
    }
    if (id === "proofModeSelect" && appState && appState.config) {
      const shipment = document.getElementById("shipmentTypeSelect").value;
      const cfg = appState.config[shipment] || {};
      const mode = document.getElementById("proofModeSelect").value;
      document.getElementById("proofPathInput").value =
        mode === "single_file" ? cfg.proofFilePath || "" : cfg.proofFolderPath || "";
    }
    await saveCurrentShipmentSettings();
    if (id === "shipmentTypeSelect") {
      await refreshState();
    }
  });
}

document.getElementById("browseProofBtn").addEventListener("click", async () => {
  const proofMode = document.getElementById("proofModeSelect").value;
  const browseMode = proofMode === "awb_folder" ? "folder" : "file";
  const res = await sendBg({ type: "UI_BROWSE_FILE", mode: browseMode });
  if (!res || !res.ok) {
    showNotice((res && res.error) || "Failed opening file browser.", "error");
    return;
  }
  if (!res.cancelled && res.path) {
    document.getElementById("proofPathInput").value = res.path;
    await saveCurrentShipmentSettings();
  }
});

document.getElementById("bulkAwbInput").addEventListener("input", updateInputStats);

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  return ok;
}

document.getElementById("copySampleBtn").addEventListener("click", async () => {
  const btn = document.getElementById("copySampleBtn");
  const key = "ndrSampleSeq";
  const stored = await chrome.storage.local.get([key]);
  const startSeq = Number(stored[key]) > 0 ? Number(stored[key]) : 1;
  const { awbs, nextSeq } = generateUniqueSampleAwbs(startSeq, 10);
  await chrome.storage.local.set({ [key]: nextSeq });
  await copyTextToClipboard(awbs.join("\n"));
  btn.style.color = "#9aa5b5";
  setTimeout(() => {
    btn.style.color = "";
  }, 600);
});

document.getElementById("startBtn").addEventListener("click", async () => {
  const startBtn = document.getElementById("startBtn");
  startBtn.disabled = true;
  try {
    await saveCurrentShipmentSettings();
    const rawText = document.getElementById("bulkAwbInput").value;
    const isDryRun = document.getElementById("dryRunCheckbox").checked;

    const check = await sendBg({ type: "UI_PRECHECK_BATCH", rawText });
    if (!check || !check.ok) {
      showNotice((check && check.error) || "Precheck failed.", "error");
      return;
    }
    if (!check.validation.valid) {
      showNotice(check.validation.errors.join(" "), "error");
      return;
    }
    if (check.parsed.uniqueCount === 0) {
      showNotice("Enter at least one valid AWB number.", "error");
      return;
    }
    if (!check.precheck || check.precheck.eligible_count === 0) {
      showNotice("All entered AWBs are already duplicates.", "warn");
      return;
    }

    const pr = check.precheck.proof_report || {};
    const badProofs = (pr.missing_count || 0) + (pr.ambiguous_count || 0) + (pr.invalid_count || 0);
    const snap = check.snapshot;
    const summaryEl = document.getElementById("batchPreviewSummary");
    summaryEl.innerHTML = "";
    const lines = [
      ["Mode:", isDryRun ? "DRY RUN (no submit)" : "LIVE SUBMISSION"],
      ["Valid Eligible AWBs:", String(check.precheck.eligible_count)],
      [
        "Duplicates (Input / Profile / Cross-Profile):",
        `${check.parsed.inInputDuplicateCount} / ${check.precheck.profile_duplicate_count} / ${check.precheck.cross_duplicate_count}`,
      ],
      ["Invalid AWBs:", String(check.parsed.invalidCount)],
      ["Missing / Invalid Proofs:", String(badProofs)],
      ["Config:", `${snap.shipment_type} | ${snap.dc_code} | ${snap.resolved_date} | ${snap.failed_reason}`],
      ["Proof Mode:", String(snap.proof_mode)],
    ];
    for (const [label, value] of lines) {
      const row = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = label + " ";
      row.appendChild(strong);
      row.appendChild(document.createTextNode(value));
      summaryEl.appendChild(row);
    }

    document.getElementById("confirmProofApplicable").checked = isDryRun;
    document.getElementById("confirmStartBtn").disabled = badProofs > 0;
    if (badProofs > 0) {
      showNotice(`Fix ${badProofs} missing/ambiguous/invalid proof file(s) before starting.`, "error");
    }
    document.getElementById("batchPreviewBox").classList.remove("hidden");
  } finally {
    if (appState) renderControls(appState);
  }
});

document.getElementById("cancelPreviewBtn").addEventListener("click", () => {
  document.getElementById("batchPreviewBox").classList.add("hidden");
});

document.getElementById("confirmStartBtn").addEventListener("click", async () => {
  const confirmBtn = document.getElementById("confirmStartBtn");
  const isDryRun = document.getElementById("dryRunCheckbox").checked;
  const confirmed = document.getElementById("confirmProofApplicable").checked;
  if (!isDryRun && !confirmed) {
    showNotice("Confirm that the proof and failed reason apply to all AWBs.", "error");
    return;
  }

  confirmBtn.disabled = true;
  try {
    const rawText = document.getElementById("bulkAwbInput").value;
    const res = await sendBg({
      type: "UI_START_BATCH",
      rawText,
      isDryRun,
      operatorConfirmed: confirmed,
    });
    if (!res || !res.ok) {
      showNotice((res && res.error) || "Failed starting batch.", "error");
      return;
    }
    document.getElementById("batchPreviewBox").classList.add("hidden");
    await refreshState();
  } finally {
    confirmBtn.disabled = false;
  }
});

document.getElementById("pauseBtn").addEventListener("click", async () => {
  document.getElementById("pauseBtn").disabled = true;
  await sendBg({ type: "UI_PAUSE_BATCH" });
  await refreshState();
});

document.getElementById("resumeBtn").addEventListener("click", async () => {
  const resumeBtn = document.getElementById("resumeBtn");
  resumeBtn.disabled = true;
  try {
    const res = await sendBg({ type: "UI_RESUME_BATCH" });
    if (!res || !res.ok) {
      showNotice((res && res.error) || "Failed resuming batch.", "error");
    }
    await refreshState();
  } finally {
    if (appState) renderControls(appState);
  }
});

document.getElementById("stopBtn").addEventListener("click", async () => {
  document.getElementById("stopBtn").disabled = true;
  await sendBg({ type: "UI_STOP_BATCH" });
  await refreshState();
});

document.getElementById("historyNavBtn").addEventListener("click", () => openPage("history.html"));
document.getElementById("settingsNavBtn").addEventListener("click", () => openPage("settings.html"));
document.getElementById("recoveryNavBtn").addEventListener("click", () => openPage("recovery.html"));
document.getElementById("exportNavBtn").addEventListener("click", async () => {
  const res = await sendBg({ type: "UI_EXPORT_CSV", filters: {} });
  if (!res || !res.ok) {
    showNotice((res && res.error) || "Export failed.", "error");
  } else if (!res.cancelled) {
    showNotice(`Exported ${res.row_count} record(s) to ${res.file_path}`, "ok");
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === "NDR_ENGINE_STATE" || message.type === "NDR_ACTIVITY_LOG") {
    if (!refreshPending) {
      refreshPending = setTimeout(() => {
        refreshPending = null;
        refreshState();
      }, 80);
    }
  }
});

refreshState();
elapsedTimer = setInterval(() => {
  if (appState && appState.engine && appState.engine.running) {
    refreshState();
  }
}, 2000);
