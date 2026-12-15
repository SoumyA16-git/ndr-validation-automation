let currentPage = 1;
const pageSize = 50;
let totalRows = 0;

function sendBg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function openPage(page) {
  window.location.href = chrome.runtime.getURL(`ui/${page}`);
}

function showAlert(msg, kind = "ok") {
  const el = document.getElementById("historyAlert");
  if (!msg) {
    el.className = "notice hidden";
    return;
  }
  el.textContent = msg;
  el.className = `notice notice-${kind}`;
}

function getFilters() {
  return {
    search: document.getElementById("searchAwbInput").value.trim(),
    status: document.getElementById("statusFilterSelect").value,
    batch_id: document.getElementById("batchFilterSelect").value,
    date_from: document.getElementById("dateFromInput").value,
    date_to: document.getElementById("dateToInput").value,
    page: currentPage,
    page_size: pageSize,
  };
}

async function loadBatches() {
  const res = await sendBg({ type: "UI_LIST_BATCHES" });
  if (!res || !res.ok) return;
  const sel = document.getElementById("batchFilterSelect");
  for (const b of res.batches || []) {
    const opt = document.createElement("option");
    opt.value = b.batch_id;
    opt.textContent = `${b.started_at.slice(0, 16)} (${b.shipment_type}${b.is_dry_run ? " DRY" : ""})`;
    sel.appendChild(opt);
  }
}

async function loadHistory() {
  const res = await sendBg({ type: "UI_QUERY_HISTORY", filters: getFilters() });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Failed loading history.", "error");
    return;
  }
  totalRows = res.total || 0;
  document.getElementById("historyCount").textContent = `${totalRows} record(s)`;
  const maxPage = Math.max(1, Math.ceil(totalRows / pageSize));
  document.getElementById("pageLabel").textContent = `Page ${currentPage} of ${maxPage}`;
  document.getElementById("prevPageBtn").disabled = currentPage <= 1;
  document.getElementById("nextPageBtn").disabled = currentPage >= maxPage;

  const tbody = document.getElementById("historyTableBody");
  tbody.innerHTML = "";
  const items = res.items || [];
  if (items.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="11">No matching submission records.</td>';
    tbody.appendChild(tr);
    return;
  }

  for (const item of items) {
    const tr = document.createElement("tr");
    const cells = [
      String(item.serial_no),
      item.awb,
      item.shipment_type,
      item.dc_code,
      item.validation_date,
      item.failed_reason,
      item.proof_filename,
      item.is_dry_run ? `${item.status} (DRY)` : item.status,
      item.submission_timestamp,
      item.batch_id.slice(0, 8),
      item.error_details,
    ];
    cells.forEach((val, idx) => {
      const td = document.createElement("td");
      if (idx === 1 || idx === 9) td.className = "mono";
      td.textContent = val || "";
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
}

async function runExport(statusOverride = null) {
  const filters = getFilters();
  if (statusOverride !== null) {
    filters.status = statusOverride;
  }
  const res = await sendBg({ type: "UI_EXPORT_CSV", filters });
  if (!res || !res.ok) {
    showAlert((res && res.error) || "Export failed.", "error");
  } else if (!res.cancelled) {
    showAlert(`Exported ${res.row_count} row(s) to ${res.file_path}`, "ok");
  }
}

document.getElementById("applyFiltersBtn").addEventListener("click", () => {
  currentPage = 1;
  loadHistory();
});
document.getElementById("prevPageBtn").addEventListener("click", () => {
  if (currentPage > 1) {
    currentPage -= 1;
    loadHistory();
  }
});
document.getElementById("nextPageBtn").addEventListener("click", () => {
  currentPage += 1;
  loadHistory();
});

document.getElementById("exportAllBtn").addEventListener("click", () => runExport(null));
document.getElementById("exportSuccessBtn").addEventListener("click", () => runExport("SUBMITTED"));
document.getElementById("exportDupBtn").addEventListener("click", () => runExport("SKIPPED_DUPLICATE"));
document.getElementById("exportFailedBtn").addEventListener("click", () => runExport("FAILED"));
document.getElementById("exportUncertainBtn").addEventListener("click", () => runExport("UNCERTAIN"));

document.getElementById("navSettings").addEventListener("click", () => openPage("settings.html"));
document.getElementById("navRecovery").addEventListener("click", () => openPage("recovery.html"));

loadBatches().then(loadHistory);
