"""Crash recovery state persistence and uncertain submission handling."""

from __future__ import annotations

import sqlite3
from typing import Any, Dict, List, Optional

from database import immediate_transaction
from duplicate_guard import transition_reservation_state
from migrations import utc_now_iso
from queue_manager import append_activity_log, update_batch_status, update_queue_item


def save_recovery_state(
    profile_conn: sqlite3.Connection,
    engine_state: str,
    batch_id: Optional[str] = None,
    tab_id: Optional[int] = None,
    canonical_form_id: Optional[str] = None,
    current_awb: Optional[str] = None,
    current_attempt_id: Optional[str] = None,
) -> None:
    """Persist the current automation state atomically for crash/SW-suspension recovery."""
    now = utc_now_iso()
    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            INSERT INTO recovery_state (
                id, batch_id, tab_id, canonical_form_id, engine_state,
                current_awb, current_attempt_id, updated_at
            ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                batch_id = excluded.batch_id,
                tab_id = excluded.tab_id,
                canonical_form_id = excluded.canonical_form_id,
                engine_state = excluded.engine_state,
                current_awb = excluded.current_awb,
                current_attempt_id = excluded.current_attempt_id,
                updated_at = excluded.updated_at
            """,
            (batch_id, tab_id, canonical_form_id, engine_state, current_awb, current_attempt_id, now),
        )


def get_recovery_state(profile_conn: sqlite3.Connection) -> Optional[Dict[str, Any]]:
    """Read the persisted recovery_state row if any."""
    row = profile_conn.execute(
        """
        SELECT batch_id, tab_id, canonical_form_id, engine_state,
               current_awb, current_attempt_id, updated_at
        FROM recovery_state WHERE id = 1
        """
    ).fetchone()
    return dict(row) if row else None


def perform_crash_recovery(
    profile_conn: sqlite3.Connection,
    guard_conn: Optional[sqlite3.Connection],
    profile_uuid: str,
) -> Dict[str, Any]:
    """
    Inspect recovery_state after startup or service-worker restart.
    - If an attempt was in SUBMITTING or VERIFYING_SUBMISSION, mark it UNCERTAIN
      and pause the batch so it is NEVER automatically retried.
    - If interrupted safely before SUBMITTING (e.g. FIELDS_FILLING, FILE_UPLOADING),
      release the pre-submit reservation back to PENDING so Resume can reprocess cleanly.
    """
    state = get_recovery_state(profile_conn)
    if not state:
        return {"action": "NONE", "state": None}

    engine_state = str(state["engine_state"])
    batch_id = state.get("batch_id")
    awb = state.get("current_awb")
    attempt_id = state.get("current_attempt_id")
    form_id = state.get("canonical_form_id")

    if engine_state in ("IDLE", "COMPLETED", "STOPPED", "PAUSED", "UNCERTAIN"):
        return {"action": "NO_OP", "state": state}

    if engine_state in ("SUBMITTING", "VERIFYING_SUBMISSION"):
        now = utc_now_iso()
        if awb and form_id and attempt_id:
            att = profile_conn.execute(
                "SELECT reservation_id, state FROM submission_attempts WHERE attempt_id = ?",
                (attempt_id,),
            ).fetchone()
            if att and str(att["state"]) not in ("SUBMITTED", "UNCERTAIN"):
                res_id = str(att["reservation_id"] or "")
                if guard_conn is not None and res_id:
                    transition_reservation_state(
                        profile_conn,
                        guard_conn,
                        profile_uuid,
                        form_id,
                        awb,
                        res_id,
                        "UNCERTAIN",
                        note="Interrupted after submit initiation; manual reconciliation required.",
                    )
                with immediate_transaction(profile_conn):
                    profile_conn.execute(
                        """
                        UPDATE submission_attempts
                        SET state = 'UNCERTAIN',
                            error_details = 'Browser/service worker interrupted during submission verification.',
                            finished_at = COALESCE(finished_at, ?)
                        WHERE attempt_id = ?
                        """,
                        (now, attempt_id),
                    )
            if batch_id:
                update_queue_item(
                    profile_conn,
                    batch_id,
                    awb,
                    "UNCERTAIN",
                    error_code="CRASH_DURING_SUBMIT",
                    error_message="Interrupted during submit; reconcile against Google Form responses.",
                )
        if batch_id:
            update_batch_status(profile_conn, batch_id, "PAUSED")
        save_recovery_state(
            profile_conn,
            "PAUSED",
            batch_id=batch_id,
            tab_id=state.get("tab_id"),
            canonical_form_id=form_id,
            current_awb=awb,
            current_attempt_id=attempt_id,
        )
        append_activity_log(
            profile_conn,
            "WARN",
            "RECOVERY",
            f"Recovered interrupted submission for AWB {awb or 'unknown'} as UNCERTAIN.",
            batch_id=batch_id,
            awb=awb,
        )
        return {"action": "MARKED_UNCERTAIN", "awb": awb, "batch_id": batch_id}

    # Interrupted safely before Submit was clicked
    if awb and form_id and batch_id:
        att = (
            profile_conn.execute(
                "SELECT reservation_id, state FROM submission_attempts WHERE attempt_id = ?",
                (attempt_id,),
            ).fetchone()
            if attempt_id
            else None
        )
        res_id = str(att["reservation_id"] or "") if att else ""
        if not res_id:
            reg = profile_conn.execute(
                "SELECT reservation_id, status FROM awb_registry WHERE canonical_form_id = ? AND awb = ?",
                (form_id, awb),
            ).fetchone()
            if reg and str(reg["status"]) == "RESERVED":
                res_id = str(reg["reservation_id"] or "")

        if res_id and guard_conn is not None:
            transition_reservation_state(
                profile_conn,
                guard_conn,
                profile_uuid,
                form_id,
                awb,
                res_id,
                "FAILED",
                note="Released pre-submit reservation after interruption.",
            )
        if attempt_id:
            with immediate_transaction(profile_conn):
                profile_conn.execute(
                    """
                    UPDATE submission_attempts
                    SET state = 'INTERRUPTED_PRE_SUBMIT',
                        error_details = 'Interrupted before Submit; returned to PENDING.',
                        finished_at = COALESCE(finished_at, ?)
                    WHERE attempt_id = ? AND state NOT IN ('SUBMITTED', 'UNCERTAIN')
                    """,
                    (utc_now_iso(), attempt_id),
                )
        update_queue_item(profile_conn, batch_id, awb, "PENDING")

    if batch_id:
        update_batch_status(profile_conn, batch_id, "PAUSED")
    save_recovery_state(
        profile_conn,
        "PAUSED",
        batch_id=batch_id,
        tab_id=state.get("tab_id"),
        canonical_form_id=form_id,
        current_awb=None,
        current_attempt_id=None,
    )
    append_activity_log(
        profile_conn,
        "INFO",
        "RECOVERY",
        "Recovered interrupted pre-submit state safely to PAUSED.",
        batch_id=batch_id,
        awb=awb,
    )
    return {"action": "PAUSED_SAFELY", "awb": awb, "batch_id": batch_id}


def list_uncertain_items(profile_conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    """Return all UNCERTAIN AWBs awaiting operator reconciliation."""
    rows = profile_conn.execute(
        """
        SELECT r.canonical_form_id, r.awb, r.first_batch_id AS batch_id,
               r.reservation_id, r.updated_at, r.reconciliation_note,
               a.shipment_type, a.dc_code, a.validation_date, a.failed_reason,
               a.proof_filename, a.started_at, a.error_details
        FROM awb_registry r
        LEFT JOIN submission_attempts a
          ON a.awb = r.awb AND a.reservation_id = r.reservation_id
        WHERE r.status = 'UNCERTAIN'
        ORDER BY r.updated_at DESC
        """
    ).fetchall()
    return [dict(r) for r in rows]
