function sendBg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function openPage(page) {
  window.location.href = chrome.runtime.getURL(`ui/${page}`);
}

function showAlert(msg, kind = "ok") {
  const el = document.getElementById("settingsAlert");
  if (!msg) {
    el.className = "notice hidden";
    return;
  }
  el.textContent = msg;
  el.className = `notice notice-${kind}`;
}

async function loadSettingsPage() {
  const res = await sendBg({ type: "UI_GET_STATE" });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Failed loading settings.", "error");
    return;
  }
  document.getElementById("profileBadge").textContent = res.profile.profileUuid
    ? `Profile ID: ${res.profile.profileUuid}`
    : "Profile Unbound";

  const g = (res.config && res.config.global) || {};
  document.getElementById("pacingMsInput").value = g.pacingMs ?? 4000;
  document.getElementById("elementTimeoutInput").value = g.elementTimeoutMs ?? 12000;
  document.getElementById("uploadTimeoutInput").value = g.uploadTimeoutMs ?? 45000;
  document.getElementById("safeRetryInput").value = g.safeRetryCount ?? 2;

  await loadBackups();
}

async function loadBackups() {
  const res = await sendBg({ type: "UI_BACKUP_LIST" });
  const tbody = document.getElementById("backupsTableBody");
  tbody.innerHTML = "";
  if (!res || !res.ok) return;

  const list = res.backups || [];
  if (list.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="4">No backups created yet.</td>';
    tbody.appendChild(tr);
    return;
  }

  for (const b of list) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.className = "mono";
    tdName.textContent = b.filename;

    const tdSize = document.createElement("td");
    tdSize.textContent = String(b.size_bytes);

    const tdTime = document.createElement("td");
    tdTime.textContent = b.modified_at;

    const tdAct = document.createElement("td");
    const restoreBtn = document.createElement("button");
    restoreBtn.className = "btn-compact";
    restoreBtn.textContent = "Restore";
    restoreBtn.addEventListener("click", async () => {
      const r = await sendBg({ type: "UI_BACKUP_RESTORE", filename: b.filename });
      if (!r || !r.ok) {
        showAlert((r && r.error) || "Restore failed.", "error");
      } else {
        showAlert(`Restored database from ${r.restored_from}.`, "ok");
        await loadBackups();
      }
    });
    tdAct.appendChild(restoreBtn);

    tr.append(tdName, tdSize, tdTime, tdAct);
    tbody.appendChild(tr);
  }
}

document.getElementById("saveGlobalBtn").addEventListener("click", async () => {
  const values = {
    pacingMs: Number(document.getElementById("pacingMsInput").value) || 4000,
    elementTimeoutMs: Number(document.getElementById("elementTimeoutInput").value) || 12000,
    uploadTimeoutMs: Number(document.getElementById("uploadTimeoutInput").value) || 45000,
    safeRetryCount: Number(document.getElementById("safeRetryInput").value) ?? 2,
  };
  const res = await sendBg({ type: "UI_SAVE_SETTINGS", scope: "global", values });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Failed saving settings.", "error");
  } else {
    showAlert("Timing settings saved to profile SQLite database.", "ok");
  }
});

document.getElementById("importCsvFileBtn").addEventListener("click", async () => {
  const browse = await sendBg({ type: "UI_BROWSE_FILE", mode: "csv" });
  if (!browse || !browse.ok || browse.cancelled || !browse.path) return;
  const res = await sendBg({ type: "UI_IMPORT_CSV", csvPath: browse.path });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "CSV import failed.", "error");
  } else {
    showAlert(
      `Imported ${res.imported_count} AWB(s), reconciled ${res.reconciled_count} uncertain AWB(s), skipped ${res.skipped_existing} existing.`,
      "ok"
    );
  }
});

document.getElementById("createBackupBtn").addEventListener("click", async () => {
  const res = await sendBg({ type: "UI_BACKUP_CREATE", label: "manual" });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Backup failed.", "error");
  } else {
    showAlert(`Backup created: ${res.filename}`, "ok");
    await loadBackups();
  }
});

document.getElementById("runHealthCheckBtn").addEventListener("click", async () => {
  const tbody = document.getElementById("healthTableBody");
  tbody.innerHTML = '<tr><td colspan="3">Running checks...</td></tr>';
  const res = await sendBg({ type: "UI_RUN_HEALTH_CHECK" });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Health check failed.", "error");
    return;
  }
  tbody.innerHTML = "";
  for (const item of res.checks || []) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.textContent = item.name;
    const tdStatus = document.createElement("td");
    tdStatus.textContent = item.status;
    tdStatus.className =
      item.status === "PASS"
        ? "status-ok"
        : item.status === "WARN"
          ? "status-warn"
          : "status-err";
    const tdDetail = document.createElement("td");
    tdDetail.textContent = item.detail || "";
    tr.append(tdName, tdStatus, tdDetail);
    tbody.appendChild(tr);
  }
});

document.getElementById("refreshBackupsBtn").addEventListener("click", loadBackups);
document.getElementById("navHistory").addEventListener("click", () => openPage("history.html"));
document.getElementById("navRecovery").addEventListener("click", () => openPage("recovery.html"));

loadSettingsPage();
