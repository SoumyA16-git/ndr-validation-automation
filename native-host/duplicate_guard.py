"""Atomic profile and cross-profile duplicate protection."""

from __future__ import annotations

import sqlite3
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from database import DatabaseError, immediate_transaction, open_sqlite
from migrations import migrate_guard_db, utc_now_iso
from profile_manager import ensure_root_layout, validate_profile_uuid

BLOCKING_STATES = ("RESERVED", "SUBMITTED", "UNCERTAIN")


class DuplicateGuardUnavailableError(Exception):
    """Raised when the shared cross-profile duplicate guard cannot be accessed safely."""


class DuplicateConflictError(Exception):
    """Raised when an AWB is already reserved, submitted, or uncertain."""

    def __init__(self, message: str, scope: str, state: str) -> None:
        super().__init__(message)
        self.scope = scope  # 'profile' or 'cross_profile'
        self.state = state


def open_shared_guard_db() -> sqlite3.Connection:
    """Open and verify the minimal cross-profile duplicate guard SQLite database."""
    try:
        layout = ensure_root_layout()
        guard_path: Path = layout["shared_safety"] / "guard.sqlite"
        is_new = not guard_path.exists()
        conn = open_sqlite(guard_path, verify_integrity=not is_new)
        migrate_guard_db(conn)
        return conn
    except Exception as exc:
        raise DuplicateGuardUnavailableError(
            f"Shared duplicate guard is unavailable: {exc}"
        ) from exc


def classify_awbs_against_registries(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    canonical_form_id: str,
    awbs: Iterable[str],
    profile_uuid: str,
) -> Dict[str, Any]:
    """
    Classify a list of unique AWBs into:
    - eligible
    - profile_duplicates
    - cross_profile_duplicates
    """
    normalized_uuid = validate_profile_uuid(profile_uuid)
    awb_list = list(awbs)
    profile_dups: Dict[str, str] = {}
    cross_dups: Dict[str, Dict[str, str]] = {}

    chunk_size = 500
    for i in range(0, len(awb_list), chunk_size):
        chunk = awb_list[i : i + chunk_size]
        placeholders = ",".join("?" for _ in chunk)

        p_rows = profile_conn.execute(
            f"""
            SELECT awb, status FROM awb_registry
            WHERE canonical_form_id = ? AND awb IN ({placeholders})
              AND status IN ('RESERVED', 'SUBMITTED', 'UNCERTAIN')
            """,
            [canonical_form_id, *chunk],
        ).fetchall()
        for row in p_rows:
            profile_dups[str(row["awb"])] = str(row["status"])

        g_rows = guard_conn.execute(
            f"""
            SELECT awb, state, owning_profile_uuid FROM guard_registry
            WHERE canonical_form_id = ? AND awb IN ({placeholders})
              AND state IN ('RESERVED', 'SUBMITTED', 'UNCERTAIN')
            """,
            [canonical_form_id, *chunk],
        ).fetchall()
        for row in g_rows:
            awb_val = str(row["awb"])
            if awb_val in profile_dups:
                continue
            if str(row["owning_profile_uuid"]).lower() != normalized_uuid:
                cross_dups[awb_val] = {
                    "state": str(row["state"]),
                    "owning_profile_uuid": str(row["owning_profile_uuid"]),
                }
            else:
                # Same profile already holds a lock in shared guard
                profile_dups[awb_val] = str(row["state"])

    eligible = [a for a in awb_list if a not in profile_dups and a not in cross_dups]
    return {
        "eligible": eligible,
        "profile_duplicates": profile_dups,
        "cross_profile_duplicates": cross_dups,
    }


def reserve_awb(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    batch_id: str,
    awb: str,
    proof_sha256: Optional[str] = None,
) -> str:
    """
    Atomically reserve an AWB across both the shared duplicate guard and the profile DB.
    Returns reservation_id if successful; raises DuplicateConflictError otherwise.
    """
    normalized_uuid = validate_profile_uuid(profile_uuid)
    reservation_id = str(uuid.uuid4())
    now = utc_now_iso()

    # Step 1: Acquire cross-profile guard reservation first inside BEGIN IMMEDIATE
    with immediate_transaction(guard_conn):
        existing_g = guard_conn.execute(
            """
            SELECT state, owning_profile_uuid, reservation_id
            FROM guard_registry
            WHERE canonical_form_id = ? AND awb = ?
            """,
            (canonical_form_id, awb),
        ).fetchone()
        if existing_g:
            state = str(existing_g["state"])
            owner = str(existing_g["owning_profile_uuid"]).lower()
            if state in BLOCKING_STATES:
                scope = "profile" if owner == normalized_uuid else "cross_profile"
                raise DuplicateConflictError(
                    f"AWB '{awb}' is already {state} ({scope}).",
                    scope=scope,
                    state=state,
                )
            guard_conn.execute(
                """
                UPDATE guard_registry
                SET reservation_id = ?, state = 'RESERVED', owning_profile_uuid = ?, updated_at = ?
                WHERE canonical_form_id = ? AND awb = ?
                """,
                (reservation_id, normalized_uuid, now, canonical_form_id, awb),
            )
        else:
            guard_conn.execute(
                """
                INSERT INTO guard_registry (
                    canonical_form_id, awb, reservation_id, state,
                    owning_profile_uuid, created_at, updated_at
                ) VALUES (?, ?, ?, 'RESERVED', ?, ?, ?)
                """,
                (canonical_form_id, awb, reservation_id, normalized_uuid, now, now),
            )

    # Step 2: Acquire profile-level awb_registry reservation; roll back guard on conflict
    try:
        with immediate_transaction(profile_conn):
            existing_p = profile_conn.execute(
                """
                SELECT status FROM awb_registry
                WHERE canonical_form_id = ? AND awb = ?
                """,
                (canonical_form_id, awb),
            ).fetchone()
            if existing_p:
                p_state = str(existing_p["status"])
                if p_state in BLOCKING_STATES:
                    raise DuplicateConflictError(
                        f"AWB '{awb}' is already {p_state} in this profile.",
                        scope="profile",
                        state=p_state,
                    )
                profile_conn.execute(
                    """
                    UPDATE awb_registry
                    SET status = 'RESERVED', first_batch_id = ?, reservation_id = ?,
                        proof_sha256 = ?, updated_at = ?
                    WHERE canonical_form_id = ? AND awb = ?
                    """,
                    (batch_id, reservation_id, proof_sha256, now, canonical_form_id, awb),
                )
            else:
                profile_conn.execute(
                    """
                    INSERT INTO awb_registry (
                        canonical_form_id, awb, status, first_batch_id,
                        reservation_id, proof_sha256, created_at, updated_at
                    ) VALUES (?, ?, 'RESERVED', ?, ?, ?, ?, ?)
                    """,
                    (canonical_form_id, awb, batch_id, reservation_id, proof_sha256, now, now),
                )
    except Exception:
        # Roll back our newly created guard reservation if profile DB rejected it
        try:
            with immediate_transaction(guard_conn):
                guard_conn.execute(
                    """
                    DELETE FROM guard_registry
                    WHERE canonical_form_id = ? AND awb = ? AND reservation_id = ? AND state = 'RESERVED'
                    """,
                    (canonical_form_id, awb, reservation_id),
                )
        except sqlite3.Error:
            pass
        raise

    return reservation_id


def verify_pre_submit_reservation(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    awb: str,
    reservation_id: str,
) -> None:
    """Verify right before clicking Submit that this worker still owns an active reservation."""
    normalized_uuid = validate_profile_uuid(profile_uuid)
    p_row = profile_conn.execute(
        """
        SELECT status, reservation_id FROM awb_registry
        WHERE canonical_form_id = ? AND awb = ?
        """,
        (canonical_form_id, awb),
    ).fetchone()
    if not p_row:
        raise DuplicateConflictError(
            f"Missing reservation for AWB '{awb}' in profile DB.", scope="profile", state="MISSING"
        )
    if str(p_row["status"]) != "RESERVED" or str(p_row["reservation_id"]) != reservation_id:
        raise DuplicateConflictError(
            f"Profile reservation mismatch for '{awb}' (status={p_row['status']}).",
            scope="profile",
            state=str(p_row["status"]),
        )

    g_row = guard_conn.execute(
        """
        SELECT state, owning_profile_uuid, reservation_id FROM guard_registry
        WHERE canonical_form_id = ? AND awb = ?
        """,
        (canonical_form_id, awb),
    ).fetchone()
    if not g_row:
        raise DuplicateConflictError(
            f"Missing reservation for AWB '{awb}' in shared duplicate guard.",
            scope="cross_profile",
            state="MISSING",
        )
    if (
        str(g_row["state"]) != "RESERVED"
        or str(g_row["owning_profile_uuid"]).lower() != normalized_uuid
        or str(g_row["reservation_id"]) != reservation_id
    ):
        raise DuplicateConflictError(
            f"Shared guard reservation mismatch for '{awb}' (state={g_row['state']}).",
            scope="cross_profile",
            state=str(g_row["state"]),
        )


def transition_reservation_state(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    awb: str,
    reservation_id: str,
    new_state: str,
    note: Optional[str] = None,
) -> None:
    """
    Transition a reserved AWB to SUBMITTED, UNCERTAIN, or FAILED (pre-submit only).
    If FAILED pre-submit, releases the shared guard row so a safe retry can happen later.
    UNCERTAIN and SUBMITTED are permanent until explicit operator reconciliation.
    """
    if new_state not in ("SUBMITTED", "UNCERTAIN", "FAILED"):
        raise ValueError(f"Unsupported reservation transition state: {new_state}")
    normalized_uuid = validate_profile_uuid(profile_uuid)
    now = utc_now_iso()

    with immediate_transaction(guard_conn):
        if new_state == "FAILED":
            guard_conn.execute(
                """
                DELETE FROM guard_registry
                WHERE canonical_form_id = ? AND awb = ? AND reservation_id = ?
                  AND owning_profile_uuid = ? AND state = 'RESERVED'
                """,
                (canonical_form_id, awb, reservation_id, normalized_uuid),
            )
        else:
            guard_conn.execute(
                """
                UPDATE guard_registry
                SET state = ?, updated_at = ?
                WHERE canonical_form_id = ? AND awb = ? AND reservation_id = ?
                  AND owning_profile_uuid = ?
                """,
                (new_state, now, canonical_form_id, awb, reservation_id, normalized_uuid),
            )

    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            UPDATE awb_registry
            SET status = ?, reconciliation_note = COALESCE(?, reconciliation_note), updated_at = ?
            WHERE canonical_form_id = ? AND awb = ? AND reservation_id = ?
            """,
            (new_state, note, now, canonical_form_id, awb, reservation_id),
        )


def reconcile_uncertain_awb(
    profile_conn: sqlite3.Connection,
    guard_conn: sqlite3.Connection,
    profile_uuid: str,
    canonical_form_id: str,
    awb: str,
    resolution: str,
    evidence_note: str,
) -> Dict[str, Any]:
    """
    Explicitly reconcile an UNCERTAIN AWB after operator verification against form responses.
    resolution: 'CONFIRMED_SUBMITTED' or 'CONFIRMED_NOT_SUBMITTED'
    """
    if resolution not in ("CONFIRMED_SUBMITTED", "CONFIRMED_NOT_SUBMITTED"):
        raise ValueError("Resolution must be CONFIRMED_SUBMITTED or CONFIRMED_NOT_SUBMITTED.")
    if not evidence_note or not evidence_note.strip():
        raise ValueError("Reconciliation requires verification evidence note.")

    normalized_uuid = validate_profile_uuid(profile_uuid)
    now = utc_now_iso()

    row = profile_conn.execute(
        """
        SELECT status, reservation_id FROM awb_registry
        WHERE canonical_form_id = ? AND awb = ?
        """,
        (canonical_form_id, awb),
    ).fetchone()
    if not row or str(row["status"]) != "UNCERTAIN":
        raise ValueError(f"AWB '{awb}' is not in UNCERTAIN state.")

    res_id = str(row["reservation_id"] or "")
    target_profile_state = (
        "SUBMITTED" if resolution == "CONFIRMED_SUBMITTED" else "RECONCILED_NOT_SUBMITTED"
    )

    with immediate_transaction(guard_conn):
        if resolution == "CONFIRMED_SUBMITTED":
            guard_conn.execute(
                """
                UPDATE guard_registry
                SET state = 'SUBMITTED', updated_at = ?
                WHERE canonical_form_id = ? AND awb = ? AND owning_profile_uuid = ?
                """,
                (now, canonical_form_id, awb, normalized_uuid),
            )
        else:
            guard_conn.execute(
                """
                DELETE FROM guard_registry
                WHERE canonical_form_id = ? AND awb = ? AND owning_profile_uuid = ? AND state = 'UNCERTAIN'
                """,
                (canonical_form_id, awb, normalized_uuid),
            )

    with immediate_transaction(profile_conn):
        profile_conn.execute(
            """
            UPDATE awb_registry
            SET status = ?, reconciliation_note = ?, updated_at = ?
            WHERE canonical_form_id = ? AND awb = ?
            """,
            (target_profile_state, evidence_note.strip(), now, canonical_form_id, awb),
        )
        profile_conn.execute(
            """
            UPDATE processing_queue
            SET status = ?, error_message = ?, updated_at = ?
            WHERE awb = ? AND status = 'UNCERTAIN'
            """,
            (target_profile_state, evidence_note.strip(), now, awb),
        )
        profile_conn.execute(
            """
            UPDATE submission_attempts
            SET state = ?, error_details = ?, finished_at = COALESCE(finished_at, ?)
            WHERE awb = ? AND state = 'UNCERTAIN'
            """,
            (target_profile_state, evidence_note.strip(), now, awb),
        )

    return {
        "awb": awb,
        "resolution": resolution,
        "new_status": target_profile_state,
        "reservation_id": res_id,
    }
