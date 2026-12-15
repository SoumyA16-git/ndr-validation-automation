"""Persistent batch, queue, lease, and progress counter management."""

from __future__ import annotations

import json
import sqlite3
import uuid
from typing import Any, Dict, List, Optional

from database import immediate_transaction
from duplicate_guard import classify_awbs_against_registries
from migrations import utc_now_iso


def acquire_worker_lease(
    conn: sqlite3.Connection, lease_token: str, window_id: Optional[int] = None, stale_seconds: int = 120
) -> bool:
    """Acquire or renew the single-worker lease for this Chrome profile."""
    now = utc_now_iso()
    with immediate_transaction(conn):
        row = conn.execute(
            "SELECT lease_token, heartbeat_at FROM worker_leases WHERE id = 1"
        ).fetchone()
        if row:
            existing_token = str(row["lease_token"])
            if existing_token != lease_token:
                # Check if stale (e.g. abrupt browser crash)
                stale_row = conn.execute(
                    """
                    SELECT (julianday(?) - julianday(heartbeat_at)) * 86400.0 AS age_sec
                    FROM worker_leases WHERE id = 1
                    """,
                    (now,),
                ).fetchone()
                age_sec = float(stale_row["age_sec"]) if stale_row and stale_row["age_sec"] is not None else 999999.0
                if age_sec < stale_seconds:
                    return False
        conn.execute(
            """
            INSERT INTO worker_leases (id, lease_token, window_id, acquired_at, heartbeat_at)
            VALUES (1, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                lease_token = excluded.lease_token,
                window_id = excluded.window_id,
                heartbeat_at = excluded.heartbeat_at
            """,
            (lease_token, window_id, now, now),
        )
    return True


def release_worker_lease(conn: sqlite3.Connection, lease_token: str) -> None:
    """Release the profile worker lease if held by lease_token."""
    with immediate_transaction(conn):
        conn.execute(
            "DELETE FROM worker_leases WHERE id = 1 AND lease_token = ?",
            (lease_token,),
        )


def create_batch(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    shipment_type: str,
    config_snapshot: Dict[str, Any],
    awb_entries: List[str],
    total_imported: int,
    in_input_duplicate_count: int,
    invalid_count: int,
    is_dry_run: bool = False,
) -> Dict[str, Any]:
    """
    Create a batch with an immutable config snapshot and persist queue rows atomically.
    Supports 10,000+ AWBs cleanly via executemany.
    """
    batch_id = str(uuid.uuid4())
    now = utc_now_iso()

    if is_dry_run:
        classified = classify_awbs_against_registries(
            profile_conn, guard_conn, canonical_form_id, awb_entries, profile_uuid
        )
    else:
        classified = classify_awbs_against_registries(
            profile_conn, guard_conn, canonical_form_id, awb_entries, profile_uuid
        )

    eligible_set = set(classified["eligible"])
    profile_dups = classified["profile_duplicates"]
    cross_dups = classified["cross_profile_duplicates"]

    total_dup_count = in_input_duplicate_count + len(profile_dups)
    cross_dup_count = len(cross_dups)

    queue_rows = []
    for idx, awb in enumerate(awb_entries, start=1):
        if awb in eligible_set:
            status = "PENDING"
            err_code = None
            err_msg = None
        elif awb in profile_dups:
            status = "SKIPPED_DUPLICATE"
            err_code = "PROFILE_DUPLICATE"
            err_msg = f"Already {profile_dups[awb]} in this Chrome profile."
        else:
            status = "SKIPPED_CROSS_PROFILE"
            info = cross_dups[awb]
            err_code = "CROSS_PROFILE_DUPLICATE"
            err_msg = f"Already {info['state']} in another Chrome profile."
        queue_rows.append((batch_id, idx, awb, status, err_code, err_msg, now, now))

    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            INSERT INTO batches (
                batch_id, canonical_form_id, shipment_type, config_snapshot_json,
                is_dry_run, status, total_imported, unique_count, duplicate_count,
                cross_duplicate_count, invalid_count, started_at
            ) VALUES (?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?)
            """,
            (
                batch_id,
                canonical_form_id,
                shipment_type,
                json.dumps(config_snapshot, ensure_ascii=False),
                1 if is_dry_run else 0,
                total_imported,
                len(awb_entries),
                total_dup_count,
                cross_dup_count,
                invalid_count,
                now,
            ),
        )
        profile_conn.executemany(
            """
            INSERT INTO processing_queue (
                batch_id, seq_no, awb, status, error_code, error_message, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            queue_rows,
        )

    return {
        "batch_id": batch_id,
        "is_dry_run": is_dry_run,
        "total_imported": total_imported,
        "unique_count": len(awb_entries),
        "eligible_count": len(classified["eligible"]),
        "profile_duplicate_count": len(profile_dups),
        "in_input_duplicate_count": in_input_duplicate_count,
        "cross_duplicate_count": cross_dup_count,
        "invalid_count": invalid_count,
        "counts": get_batch_progress(profile_conn, batch_id),
    }


def get_next_pending_awb(profile_conn: sqlite3.Connection, batch_id: str) -> Optional[Dict[str, Any]]:
    """Return the next PENDING queue item ordered by seq_no."""
    row = profile_conn.execute(
        """
        SELECT id, seq_no, awb, status
        FROM processing_queue
        WHERE batch_id = ? AND status = 'PENDING'
        ORDER BY seq_no ASC
        LIMIT 1
        """,
        (batch_id,),
    ).fetchone()
    return dict(row) if row else None


def update_queue_item(
    profile_conn: sqlite3.Connection,
    batch_id: str,
    awb: str,
    status: str,
    proof_path: Optional[str] = None,
    proof_sha256: Optional[str] = None,
    error_code: Optional[str] = None,
    error_message: Optional[str] = None,
) -> None:
    """Update a single queue item's status and metadata."""
    now = utc_now_iso()
    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            UPDATE processing_queue
            SET status = ?,
                proof_path = COALESCE(?, proof_path),
                proof_sha256 = COALESCE(?, proof_sha256),
                error_code = ?,
                error_message = ?,
                updated_at = ?
            WHERE batch_id = ? AND awb = ?
            """,
            (status, proof_path, proof_sha256, error_code, error_message, now, batch_id, awb),
        )


def update_batch_status(profile_conn: sqlite3.Connection, batch_id: str, status: str) -> None:
    """Update batch status (RUNNING, PAUSED, STOPPED, COMPLETED, FAILED)."""
    now = utc_now_iso()
    completed_at = now if status in ("COMPLETED", "STOPPED", "FAILED") else None
    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            UPDATE batches
            SET status = ?, completed_at = COALESCE(?, completed_at)
            WHERE batch_id = ?
            """,
            (status, completed_at, batch_id),
        )


def get_batch_progress(profile_conn: sqlite3.Connection, batch_id: str) -> Dict[str, Any]:
    """Compute authoritative progress counters directly from SQLite."""
    batch_row = profile_conn.execute(
        """
        SELECT batch_id, canonical_form_id, shipment_type, config_snapshot_json,
               is_dry_run, status, total_imported, unique_count, duplicate_count,
               cross_duplicate_count, invalid_count, started_at, completed_at
        FROM batches WHERE batch_id = ?
        """,
        (batch_id,),
    ).fetchone()
    if not batch_row:
        raise ValueError(f"Batch '{batch_id}' not found.")

    rows = profile_conn.execute(
        """
        SELECT status, COUNT(*) AS cnt
        FROM processing_queue
        WHERE batch_id = ?
        GROUP BY status
        """,
        (batch_id,),
    ).fetchall()
    counts = {str(r["status"]): int(r["cnt"]) for r in rows}

    pending = counts.get("PENDING", 0) + counts.get("RESERVED", 0) + counts.get("PROCESSING", 0)
    successful = counts.get("SUBMITTED", 0) + counts.get("DRY_RUN_OK", 0)
    failed = counts.get("FAILED", 0)
    uncertain = counts.get("UNCERTAIN", 0)
    skipped_profile = counts.get("SKIPPED_DUPLICATE", 0)
    skipped_cross = counts.get("SKIPPED_CROSS_PROFILE", 0)
    eligible_total = pending + successful + failed + uncertain

    return {
        "batch_id": batch_id,
        "status": str(batch_row["status"]),
        "is_dry_run": bool(batch_row["is_dry_run"]),
        "shipment_type": str(batch_row["shipment_type"]),
        "config_snapshot": json.loads(str(batch_row["config_snapshot_json"])),
        "started_at": batch_row["started_at"],
        "completed_at": batch_row["completed_at"],
        "total_imported": int(batch_row["total_imported"]),
        "unique_count": int(batch_row["unique_count"]),
        "invalid_count": int(batch_row["invalid_count"]),
        "in_input_duplicate_count": int(batch_row["duplicate_count"]) - skipped_profile,
        "profile_duplicate_count": skipped_profile,
        "cross_duplicate_count": int(batch_row["cross_duplicate_count"]),
        "total_duplicate_count": int(batch_row["duplicate_count"]) + int(batch_row["cross_duplicate_count"]),
        "pending": pending,
        "successful": successful,
        "failed": failed,
        "uncertain": uncertain,
        "eligible_total": eligible_total,
    }


def append_activity_log(
    profile_conn: sqlite3.Connection,
    level: str,
    stage: str,
    message: str,
    batch_id: Optional[str] = None,
    awb: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
) -> int:
    """Persist an authoritative activity log entry in SQLite."""
    now = utc_now_iso()
    details_json = json.dumps(details, ensure_ascii=False) if details is not None else None
    with immediate_transaction(profile_conn):
        cur = profile_conn.execute(
            """
            INSERT INTO activity_logs (batch_id, awb, level, stage, message, details_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (batch_id, awb, level, stage, message, details_json, now),
        )
        return int(cur.lastrowid)
