function sendBg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function openPage(page) {
  window.location.href = chrome.runtime.getURL(`ui/${page}`);
}

function showAlert(msg, kind = "ok") {
  const el = document.getElementById("recoveryAlert");
  if (!msg) {
    el.className = "notice hidden";
    return;
  }
  el.textContent = msg;
  el.className = `notice notice-${kind}`;
}

async function loadRecovery() {
  const state = await sendBg({ type: "UI_GET_STATE" });
  if (!state || !state.ok) {
    showAlert((state && state.error) || "Failed loading recovery state.", "error");
    return;
  }

  const profile = state.profile;
  const profSec = document.getElementById("profileRecoverySection");
  if (profile.status === "RECOVERY_REQUIRED") {
    profSec.classList.remove("hidden");
    const tbody = document.getElementById("profileCandidatesBody");
    tbody.innerHTML = "";
    for (const c of profile.recoveryCandidates || []) {
      const tr = document.createElement("tr");
      const values = [
        c.profile_uuid,
        c.db_healthy ? "Healthy" : "Missing/Corrupt",
        String(c.awb_count),
        String(c.submitted_count),
        String(c.backup_count),
        c.last_activity || "-",
      ];
      values.forEach((val, idx) => {
        const td = document.createElement("td");
        if (idx === 0) td.className = "mono";
        td.textContent = val;
        tr.appendChild(td);
      });
      const tdAct = document.createElement("td");
      const btn = document.createElement("button");
      btn.className = "btn-primary btn-compact";
      btn.textContent = "Re-bind Profile";
      btn.disabled = !c.db_healthy;
      btn.addEventListener("click", async () => {
        const res = await sendBg({
          type: "UI_RECOVER_REBIND_PROFILE",
          profileUuid: c.profile_uuid,
        });
        if (!res || !res.ok) {
          showAlert((res && res.error) || "Re-bind failed.", "error");
        } else {
          showAlert(`Re-bound profile ${c.profile_uuid}.`, "ok");
          await loadRecovery();
        }
      });
      tdAct.appendChild(btn);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  } else {
    profSec.classList.add("hidden");
  }

  if (profile.status !== "READY") {
    return;
  }

  const uncRes = await sendBg({ type: "UI_LIST_UNCERTAIN" });
  const tbody = document.getElementById("uncertainTableBody");
  tbody.innerHTML = "";
  const items = (uncRes && uncRes.items) || [];
  if (items.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="8">No uncertain submissions pending reconciliation.</td>';
    tbody.appendChild(tr);
    return;
  }

  for (const item of items) {
    const tr = document.createElement("tr");
    for (const val of [
      item.awb,
      item.shipment_type || "",
      item.dc_code || "",
      item.validation_date || "",
      item.failed_reason || "",
      item.proof_filename || "",
      item.error_details || item.reconciliation_note || "",
    ]) {
      const td = document.createElement("td");
      if (val === item.awb) td.className = "mono";
      td.textContent = val;
      tr.appendChild(td);
    }

    const tdAction = document.createElement("td");
    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.placeholder = "Verified against Google Form response row...";
    noteInput.style.marginBottom = "4px";

    const btnRow = document.createElement("div");
    btnRow.className = "btn-row";

    const btnConfirmSub = document.createElement("button");
    btnConfirmSub.className = "btn-compact";
    btnConfirmSub.textContent = "Confirm Submitted";
    btnConfirmSub.addEventListener("click", async () => {
      const note = noteInput.value.trim();
      if (!note) {
        showAlert("Enter verification evidence before resolving.", "error");
        return;
      }
      const r = await sendBg({
        type: "UI_RECONCILE_UNCERTAIN",
        canonicalFormId: item.canonical_form_id,
        awb: item.awb,
        resolution: "CONFIRMED_SUBMITTED",
        evidenceNote: note,
      });
      if (!r || !r.ok) {
        showAlert((r && r.error) || "Reconciliation failed.", "error");
      } else {
        showAlert(`AWB ${item.awb} marked CONFIRMED_SUBMITTED.`, "ok");
        await loadRecovery();
      }
    });

    const btnNotSub = document.createElement("button");
    btnNotSub.className = "btn-compact btn-danger";
    btnNotSub.textContent = "Confirm NOT Submitted";
    btnNotSub.addEventListener("click", async () => {
      const note = noteInput.value.trim();
      if (!note) {
        showAlert("Enter verification evidence before releasing duplicate lock.", "error");
        return;
      }
      const r = await sendBg({
        type: "UI_RECONCILE_UNCERTAIN",
        canonicalFormId: item.canonical_form_id,
        awb: item.awb,
        resolution: "CONFIRMED_NOT_SUBMITTED",
        evidenceNote: note,
      });
      if (!r || !r.ok) {
        showAlert((r && r.error) || "Reconciliation failed.", "error");
      } else {
        showAlert(`AWB ${item.awb} released for future submission.`, "ok");
        await loadRecovery();
      }
    });

    btnRow.append(btnConfirmSub, btnNotSub);
    tdAction.append(noteInput, btnRow);
    tr.appendChild(tdAction);
    tbody.appendChild(tr);
  }
}

document.getElementById("createNewProfileBtn").addEventListener("click", async () => {
  const res = await sendBg({ type: "UI_RECOVER_NEW_PROFILE" });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Failed creating new profile.", "error");
  } else {
    showAlert(`Initialized new isolated profile ${res.profile.profileUuid}.`, "ok");
    await loadRecovery();
  }
});

document.getElementById("refreshRecoveryBtn").addEventListener("click", loadRecovery);
document.getElementById("navHistory").addEventListener("click", () => openPage("history.html"));
document.getElementById("navSettings").addEventListener("click", () => openPage("settings.html"));

loadRecovery();
