"""History querying, formula-safe CSV export, and authorized CSV reconciliation import."""

from __future__ import annotations

import csv
import io
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional

from database import immediate_transaction
from duplicate_guard import reconcile_uncertain_awb
from file_manager import sanitize_local_path
from migrations import utc_now_iso

FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def sanitize_csv_cell(value: Any, preserve_text: bool = False) -> str:
    """
    Protect exported CSV cells against Excel/Sheets formula injection while
    keeping exact string representation and leading zeros intact.
    """
    if value is None:
        return ""
    text = str(value)
    if not text:
        return ""
    if text[0] in FORMULA_PREFIXES:
        return "'" + text
    return text


def query_history(
    profile_conn: sqlite3.Connection,
    search: str = "",
    status: str = "",
    batch_id: str = "",
    date_from: str = "",
    date_to: str = "",
    page: int = 1,
    page_size: int = 50,
) -> Dict[str, Any]:
    """Query paginated submission/queue history joined with batch config snapshots."""
    where_clauses = ["1=1"]
    params: List[Any] = []

    if search.strip():
        where_clauses.append("q.awb LIKE ?")
        params.append(f"%{search.strip()}%")
    if status.strip():
        where_clauses.append("q.status = ?")
        params.append(status.strip())
    if batch_id.strip():
        where_clauses.append("q.batch_id = ?")
        params.append(batch_id.strip())
    if date_from.strip():
        where_clauses.append("substr(q.updated_at, 1, 10) >= ?")
        params.append(date_from.strip())
    if date_to.strip():
        where_clauses.append("substr(q.updated_at, 1, 10) <= ?")
        params.append(date_to.strip())

    where_sql = " AND ".join(where_clauses)
    total_row = profile_conn.execute(
        f"SELECT COUNT(*) AS cnt FROM processing_queue q WHERE {where_sql}",
        params,
    ).fetchone()
    total = int(total_row["cnt"]) if total_row else 0

    safe_page_size = max(1, min(page_size, 500))
    safe_page = max(1, page)
    offset = (safe_page - 1) * safe_page_size

    rows = profile_conn.execute(
        f"""
        SELECT
            q.id AS serial_id,
            q.seq_no,
            q.awb,
            q.status,
            q.batch_id,
            q.proof_path,
            q.error_code,
            q.error_message,
            q.updated_at,
            b.shipment_type,
            b.is_dry_run,
            b.config_snapshot_json,
            (
                SELECT a.finished_at
                FROM submission_attempts a
                WHERE a.batch_id = q.batch_id AND a.awb = q.awb
                ORDER BY a.started_at DESC LIMIT 1
            ) AS attempt_finished_at,
            (
                SELECT a.proof_filename
                FROM submission_attempts a
                WHERE a.batch_id = q.batch_id AND a.awb = q.awb
                ORDER BY a.started_at DESC LIMIT 1
            ) AS attempt_proof_filename,
            (
                SELECT a.error_details
                FROM submission_attempts a
                WHERE a.batch_id = q.batch_id AND a.awb = q.awb
                ORDER BY a.started_at DESC LIMIT 1
            ) AS attempt_error_details
        FROM processing_queue q
        JOIN batches b ON b.batch_id = q.batch_id
        WHERE {where_sql}
        ORDER BY q.updated_at DESC, q.id DESC
        LIMIT ? OFFSET ?
        """,
        [*params, safe_page_size, offset],
    ).fetchall()

    import json

    items: List[Dict[str, Any]] = []
    for idx, row in enumerate(rows, start=offset + 1):
        snap = json.loads(str(row["config_snapshot_json"]))
        proof_name = row["attempt_proof_filename"] or (
            Path(row["proof_path"]).name if row["proof_path"] else (
                Path(snap["proof_file_path"]).name if snap.get("proof_file_path") else ""
            )
        )
        items.append(
            {
                "serial_no": idx,
                "awb": str(row["awb"]),
                "shipment_type": str(row["shipment_type"]),
                "dc_code": str(snap.get("dc_code", "")),
                "validation_date": str(snap.get("resolved_date", "")),
                "failed_reason": str(snap.get("failed_reason", "")),
                "proof_filename": str(proof_name or ""),
                "status": str(row["status"]),
                "is_dry_run": bool(row["is_dry_run"]),
                "submission_timestamp": row["attempt_finished_at"] or row["updated_at"],
                "batch_id": str(row["batch_id"]),
                "error_details": row["attempt_error_details"] or row["error_message"] or "",
            }
        )

    return {
        "total": total,
        "page": safe_page,
        "page_size": safe_page_size,
        "items": items,
    }


def export_history_csv(
    profile_conn: sqlite3.Connection,
    status_filter: str = "",
    batch_id: str = "",
    search: str = "",
    date_from: str = "",
    date_to: str = "",
) -> Dict[str, Any]:
    """Generate formula-safe CSV text preserving AWB strings and leading zeros."""
    all_items: List[Dict[str, Any]] = []
    page = 1
    while True:
        chunk = query_history(
            profile_conn,
            search=search,
            status=status_filter,
            batch_id=batch_id,
            date_from=date_from,
            date_to=date_to,
            page=page,
            page_size=500,
        )
        items = chunk["items"]
        all_items.extend(items)
        if len(all_items) >= chunk["total"] or not items:
            break
        page += 1

    output = io.StringIO()
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(
        [
            "Serial Number",
            "AWB",
            "Shipment Type",
            "DC Code",
            "Validation Date",
            "Failed Reason",
            "Proof Filename",
            "Status",
            "Submission Timestamp",
            "Batch ID",
            "Error Details",
        ]
    )
    for item in all_items:
        writer.writerow(
            [
                item["serial_no"],
                sanitize_csv_cell(item["awb"], preserve_text=True),
                sanitize_csv_cell(item["shipment_type"]),
                sanitize_csv_cell(item["dc_code"]),
                sanitize_csv_cell(item["validation_date"]),
                sanitize_csv_cell(item["failed_reason"]),
                sanitize_csv_cell(item["proof_filename"]),
                sanitize_csv_cell(item["status"]),
                sanitize_csv_cell(item["submission_timestamp"]),
                sanitize_csv_cell(item["batch_id"]),
                sanitize_csv_cell(item["error_details"]),
            ]
        )

    return {
        "row_count": len(all_items),
        "csv_content": output.getvalue(),
    }


def save_export_csv_to_file(
    profile_conn: sqlite3.Connection,
    status_filter: str = "",
    batch_id: str = "",
    search: str = "",
    date_from: str = "",
    date_to: str = "",
) -> Dict[str, Any]:
    """Export history directly to a user-chosen local CSV file (supports 10,000+ rows)."""
    import tkinter as tk
    from tkinter import filedialog

    exported = export_history_csv(
        profile_conn,
        status_filter=status_filter,
        batch_id=batch_id,
        search=search,
        date_from=date_from,
        date_to=date_to,
    )

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        selected = filedialog.asksaveasfilename(
            parent=root,
            title="Save NDR Submission History CSV",
            defaultextension=".csv",
            initialfile="ndr_history_export.csv",
            filetypes=[("CSV files", "*.csv"), ("All files", "*.*")],
        )
    finally:
        root.destroy()

    if not selected:
        return {"cancelled": True, "row_count": exported["row_count"], "file_path": None}

    out_path = Path(selected).resolve()
    out_path.write_text(exported["csv_content"], encoding="utf-8-sig")
    return {
        "cancelled": False,
        "row_count": exported["row_count"],
        "file_path": str(out_path),
    }


def import_authorized_csv_records(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    csv_text: Optional[str] = None,
    csv_path: Optional[str] = None,
    reconcile_uncertain: bool = True,
) -> Dict[str, Any]:
    """
    Import previously submitted AWB records from an authorized CSV (single-column AWB list
    or Google Forms response CSV containing an 'AWB' header column).
    Also reconciles matching UNCERTAIN AWBs as CONFIRMED_SUBMITTED when reconcile_uncertain=True.
    """
    if csv_path:
        path = sanitize_local_path(csv_path)
        raw_text = path.read_text(encoding="utf-8-sig")
    elif csv_text is not None:
        raw_text = csv_text
    else:
        raise ValueError("Provide either csv_text or csv_path.")

    reader = csv.reader(io.StringIO(raw_text))
    rows = [r for r in reader if any(cell.strip() for cell in r)]
    if not rows:
        return {"imported_count": 0, "reconciled_count": 0, "skipped_existing": 0}

    header = [h.strip() for h in rows[0]]
    awb_col_idx = 0
    has_header = False
    for idx, col in enumerate(header):
        if col.lower() in ("awb", "awb number", "awb_number", "waybill"):
            awb_col_idx = idx
            has_header = True
            break
    if not has_header and len(header) == 1 and header[0].lower() in ("awb", "awb number"):
        has_header = True

    data_rows = rows[1:] if has_header else rows
    imported = 0
    reconciled = 0
    skipped = 0
    now = utc_now_iso()

    seen: set[str] = set()
    for row in data_rows:
        if awb_col_idx >= len(row):
            continue
        awb = row[awb_col_idx].strip()
        if not awb or awb in seen:
            continue
        seen.add(awb)

        existing = profile_conn.execute(
            "SELECT status FROM awb_registry WHERE canonical_form_id = ? AND awb = ?",
            (canonical_form_id, awb),
        ).fetchone()

        if existing:
            st = str(existing["status"])
            if st == "UNCERTAIN" and reconcile_uncertain:
                reconcile_uncertain_awb(
                    profile_conn,
                    guard_conn,
                    profile_uuid,
                    canonical_form_id,
                    awb,
                    "CONFIRMED_SUBMITTED",
                    "Reconciled from authorized CSV response record.",
                )
                reconciled += 1
            else:
                skipped += 1
            continue

        with immediate_transaction(guard_conn):
            guard_conn.execute(
                """
                INSERT OR IGNORE INTO guard_registry (
                    canonical_form_id, awb, reservation_id, state,
                    owning_profile_uuid, created_at, updated_at
                ) VALUES (?, ?, 'csv-import', 'SUBMITTED', ?, ?, ?)
                """,
                (canonical_form_id, awb, profile_uuid, now, now),
            )
        with immediate_transaction(profile_conn):
            profile_conn.execute(
                """
                INSERT OR IGNORE INTO awb_registry (
                    canonical_form_id, awb, status, first_batch_id,
                    reservation_id, reconciliation_note, created_at, updated_at
                ) VALUES (?, ?, 'SUBMITTED', NULL, 'csv-import', 'Imported from authorized CSV', ?, ?)
                """,
                (canonical_form_id, awb, now, now),
            )
        imported += 1

    return {
        "imported_count": imported,
        "reconciled_count": reconciled,
        "skipped_existing": skipped,
    }
