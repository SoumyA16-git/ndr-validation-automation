function sendBg(message) {
  return chrome.runtime.sendMessage(message);
}

function openExtensionPage(page) {
  chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${page}`) });
}

async function loadSummary() {
  const res = await sendBg({ type: "UI_GET_STATE" });
  if (!res || !res.ok) {
    document.getElementById("popupDb").textContent = "Error";
    document.getElementById("popupStateBadge").textContent = "Error";
    return;
  }

  const { profile, detectedForm, engine, progress, uncertainCount } = res;
  const dbEl = document.getElementById("popupDb");
  if (profile.status === "READY") {
    dbEl.textContent = "Connected";
    dbEl.className = "kv-value status-ok";
  } else {
    dbEl.textContent = profile.status;
    dbEl.className = "kv-value status-err";
  }

  const formEl = document.getElementById("popupForm");
  formEl.textContent =
    detectedForm && detectedForm.supported
      ? `${detectedForm.title || "DAILY NDR VALIDATION"} (${detectedForm.pageType})`
      : "Not detected";

  document.getElementById("popupStateBadge").textContent = engine ? engine.engineState : "IDLE";
  document.getElementById("popupAwb").textContent = (engine && engine.currentAwb) || "-";

  if (progress) {
    document.getElementById("popupProgress").textContent =
      `${progress.successful} / ${progress.eligible_total}`;
  }

  const alertBox = document.getElementById("popupAlert");
  const setupActions = document.getElementById("popupSetupActions");
  if (profile.status === "RECOVERY_REQUIRED") {
    alertBox.textContent =
      "New Chrome profile detected (or extension reinstalled). Create a new isolated profile DB or recover an existing one.";
    alertBox.className = "notice notice-warn";
    setupActions.classList.remove("hidden");
  } else if (profile.status === "HOST_UNAVAILABLE" || profile.status === "DB_ERROR") {
    alertBox.textContent = profile.errorMessage || "Host error.";
    alertBox.className = "notice notice-error";
    setupActions.classList.add("hidden");
  } else if (uncertainCount > 0) {
    alertBox.textContent = `${uncertainCount} uncertain submission(s) require manual reconciliation.`;
    alertBox.className = "notice notice-warn";
    setupActions.classList.add("hidden");
  } else {
    alertBox.classList.add("hidden");
    setupActions.classList.add("hidden");
  }
}

let cachedWindowId = null;

chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (tab) {
    cachedWindowId = tab.windowId;
  }
});

document.getElementById("openPanelBtn").addEventListener("click", () => {
  const showErr = (err) => {
    const alertBox = document.getElementById("popupAlert");
    alertBox.textContent = `Could not open Side Panel: ${err && err.message ? err.message : err}`;
    alertBox.className = "notice notice-error";
  };

  if (!chrome.sidePanel || !chrome.sidePanel.open) {
    openExtensionPage("sidepanel.html");
    return;
  }

  if (cachedWindowId !== null) {
    chrome.sidePanel
      .open({ windowId: cachedWindowId })
      .then(() => window.close())
      .catch(showErr);
    return;
  }

  chrome.windows.getCurrent((win) => {
    if (win && win.id !== undefined) {
      chrome.sidePanel
        .open({ windowId: win.id })
        .then(() => window.close())
        .catch(showErr);
    } else {
      openExtensionPage("sidepanel.html");
    }
  });
});

document.getElementById("popupNewProfileBtn").addEventListener("click", async () => {
  const btn = document.getElementById("popupNewProfileBtn");
  btn.disabled = true;
  const res = await sendBg({ type: "UI_RECOVER_NEW_PROFILE" });
  btn.disabled = false;
  if (res && res.ok) {
    await loadSummary();
  } else {
    const alertBox = document.getElementById("popupAlert");
    alertBox.textContent = (res && res.error) || "Failed creating profile.";
    alertBox.className = "notice notice-error";
  }
});

document.getElementById("popupRecoverBtn").addEventListener("click", () => openExtensionPage("recovery.html"));
document.getElementById("openHistoryBtn").addEventListener("click", () => openExtensionPage("history.html"));
document.getElementById("openSettingsBtn").addEventListener("click", () => openExtensionPage("settings.html"));
document.getElementById("openRecoveryBtn").addEventListener("click", () => openExtensionPage("recovery.html"));

loadSummary();
