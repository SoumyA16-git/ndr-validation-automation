"""Chrome Native Messaging Host main entrypoint and allowlisted RPC dispatcher."""

from __future__ import annotations

import json
import logging
import os
import sys
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Optional

# Ensure module imports resolve cleanly regardless of current working directory
HOST_DIR = Path(__file__).resolve().parent
if str(HOST_DIR) not in sys.path:
    sys.path.insert(0, str(HOST_DIR))

from backup_manager import create_profile_backup, list_profile_backups, restore_profile_backup
from csv_exporter import (
    export_history_csv,
    import_authorized_csv_records,
    query_history,
    save_export_csv_to_file,
)
from database import DatabaseCorruptionError, DatabaseError, check_integrity, immediate_transaction
from duplicate_guard import (
    DuplicateConflictError,
    DuplicateGuardUnavailableError,
    classify_awbs_against_registries,
    open_shared_guard_db,
    reconcile_uncertain_awb,
    reserve_awb,
    transition_reservation_state,
    verify_pre_submit_reservation,
)
from file_manager import (
    DEFAULT_MAX_FILE_BYTES,
    FileValidationError,
    check_batch_proofs,
    open_native_browse_dialog,
    resolve_awb_proof_in_folder,
    validate_proof_file,
)
from migrations import utc_now_iso
from profile_manager import (
    ProfileError,
    ProfileMissingError,
    ensure_root_layout,
    init_profile,
    list_existing_profiles,
    open_existing_profile_db,
    validate_profile_uuid,
)
from protocol import (
    ProtocolError,
    make_error_response,
    make_success_response,
    read_message,
    write_message,
)
from queue_manager import (
    acquire_worker_lease,
    append_activity_log,
    create_batch,
    get_batch_progress,
    get_next_pending_awb,
    release_worker_lease,
    update_batch_status,
    update_queue_item,
)
from recovery_manager import (
    get_recovery_state,
    list_uncertain_items,
    perform_crash_recovery,
    save_recovery_state,
)


def configure_binary_stdio() -> None:
    """Configure stdin/stdout binary mode on Windows to preserve 4-byte framing."""
    if sys.platform == "win32":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


def setup_logger() -> logging.Logger:
    """Log diagnostic errors strictly to file, never to stdout."""
    layout = ensure_root_layout()
    log_file = layout["native_host"] / "host.log"
    logger = logging.getLogger("ndr_native_host")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        handler = logging.FileHandler(log_file, encoding="utf-8")
        formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
        handler.setFormatter(formatter)
        logger.addHandler(handler)
    return logger


class HostDispatcher:
    """Allowlisted RPC handler for Chrome Extension Native Messaging requests."""

    def __init__(self, logger: logging.Logger) -> None:
        self.logger = logger
        self.actions: Dict[str, Callable[[Optional[str], Dict[str, Any]], Dict[str, Any]]] = {
            "ping": self._ping,
            "profile.list_existing": self._profile_list_existing,
            "profile.init": self._profile_init,
            "profile.health_check": self._profile_health_check,
            "settings.get_all": self._settings_get_all,
            "settings.save": self._settings_save,
            "form_profile.save": self._form_profile_save,
            "form_profile.get": self._form_profile_get,
            "lease.acquire": self._lease_acquire,
            "lease.release": self._lease_release,
            "batch.precheck": self._batch_precheck,
            "batch.create": self._batch_create,
            "batch.progress": self._batch_progress,
            "batch.update_status": self._batch_update_status,
            "batch.list": self._batch_list,
            "queue.next_pending": self._queue_next_pending,
            "queue.update_item": self._queue_update_item,
            "awb.reserve": self._awb_reserve,
            "awb.verify_pre_submit": self._awb_verify_pre_submit,
            "attempt.start_submit": self._attempt_start_submit,
            "attempt.confirm_submitted": self._attempt_confirm_submitted,
            "attempt.mark_uncertain": self._attempt_mark_uncertain,
            "attempt.mark_failed_pre_submit": self._attempt_mark_failed_pre_submit,
            "file.browse": self._file_browse,
            "file.validate": self._file_validate,
            "file.resolve_awb": self._file_resolve_awb,
            "logs.append": self._logs_append,
            "logs.list": self._logs_list,
            "history.query": self._history_query,
            "history.export_csv": self._history_export_csv,
            "history.save_export_csv": self._history_save_export_csv,
            "history.import_csv": self._history_import_csv,
            "recovery.get_state": self._recovery_get_state,
            "recovery.save_state": self._recovery_save_state,
            "recovery.run_startup": self._recovery_run_startup,
            "recovery.list_uncertain": self._recovery_list_uncertain,
            "recovery.reconcile_uncertain": self._recovery_reconcile_uncertain,
            "backup.create": self._backup_create,
            "backup.list": self._backup_list,
            "backup.restore": self._backup_restore,
        }

    def dispatch(self, message: Dict[str, Any]) -> Dict[str, Any]:
        request_id = str(message.get("request_id") or "")
        action = message.get("action")
        profile_uuid = message.get("profile_uuid")
        payload = message.get("payload")

        if not request_id:
            return make_error_response("unknown", "INVALID_REQUEST", "Missing request_id.")
        if not isinstance(action, str) or action not in self.actions:
            return make_error_response(request_id, "UNKNOWN_ACTION", f"Unsupported action: {action!r}")
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            return make_error_response(request_id, "INVALID_PAYLOAD", "Payload must be a JSON object.")

        try:
            data = self.actions[action](profile_uuid, payload)
            return make_success_response(request_id, data)
        except DuplicateConflictError as exc:
            return make_error_response(
                request_id,
                "DUPLICATE_CONFLICT",
                str(exc),
                {"scope": exc.scope, "state": exc.state},
            )
        except DuplicateGuardUnavailableError as exc:
            return make_error_response(request_id, "GUARD_UNAVAILABLE", str(exc))
        except FileValidationError as exc:
            return make_error_response(request_id, exc.code, str(exc))
        except ProfileMissingError as exc:
            return make_error_response(request_id, "PROFILE_MISSING", str(exc))
        except ProfileError as exc:
            return make_error_response(request_id, "PROFILE_ERROR", str(exc))
        except DatabaseCorruptionError as exc:
            return make_error_response(request_id, "DB_CORRUPTED", str(exc))
        except DatabaseError as exc:
            return make_error_response(request_id, "DB_ERROR", str(exc))
        except ValueError as exc:
            return make_error_response(request_id, "VALIDATION_ERROR", str(exc))
        except Exception as exc:
            self.logger.exception("Unhandled error in action=%s", action)
            return make_error_response(request_id, "INTERNAL_ERROR", str(exc))

    def _require_profile_uuid(self, profile_uuid: Optional[str]) -> str:
        if not profile_uuid:
            raise ProfileError("profile_uuid is required for this action.")
        return validate_profile_uuid(profile_uuid)

    def _ping(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        layout = ensure_root_layout()
        return {
            "status": "ok",
            "host_version": "1.0.0",
            "data_root": str(layout["root"]),
            "pid": os.getpid(),
        }

    def _profile_list_existing(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        return {"profiles": list_existing_profiles()}

    def _profile_init(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        allow_create = bool(payload.get("allow_create", True))
        result = init_profile(uid, allow_create=allow_create)
        # Ensure shared guard DB is also reachable on startup
        guard_conn = open_shared_guard_db()
        guard_conn.close()
        result["guard_ok"] = True
        return result

    def _profile_health_check(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            check_integrity(conn, quick=False)
        finally:
            conn.close()
        guard_conn = open_shared_guard_db()
        try:
            check_integrity(guard_conn, quick=True)
        finally:
            guard_conn.close()
        return {"profile_db_ok": True, "shared_guard_ok": True}

    def _settings_get_all(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            rows = conn.execute("SELECT key, shipment_type, value_json FROM settings").fetchall()
            grouped: Dict[str, Dict[str, Any]] = {}
            for row in rows:
                st = str(row["shipment_type"])
                grouped.setdefault(st, {})[str(row["key"])] = json.loads(str(row["value_json"]))
            return {"settings": grouped}
        finally:
            conn.close()

    def _settings_save(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        shipment_type = str(payload.get("shipment_type") or "global")
        entries = payload.get("values")
        if not isinstance(entries, dict):
            raise ValueError("settings.save requires payload.values object.")
        now = utc_now_iso()
        conn = open_existing_profile_db(uid)
        try:
            with immediate_transaction(conn):
                for key, val in entries.items():
                    conn.execute(
                        """
                        INSERT INTO settings (key, shipment_type, value_json, updated_at)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(key, shipment_type) DO UPDATE SET
                            value_json = excluded.value_json,
                            updated_at = excluded.updated_at
                        """,
                        (str(key), shipment_type, json.dumps(val, ensure_ascii=False), now),
                    )
            return {"saved": True}
        finally:
            conn.close()

    def _form_profile_save(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "").strip()
        if not canonical_form_id:
            raise ValueError("canonical_form_id is required.")
        title = str(payload.get("title") or "")
        section_name = str(payload.get("section_name") or "")
        schema_obj = payload.get("schema") or {}
        schema_hash = str(payload.get("schema_hash") or "")
        now = utc_now_iso()
        conn = open_existing_profile_db(uid)
        try:
            with immediate_transaction(conn):
                conn.execute(
                    """
                    INSERT INTO form_profiles (
                        canonical_form_id, title, section_name, schema_json, schema_hash, verified_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(canonical_form_id) DO UPDATE SET
                        title = excluded.title,
                        section_name = excluded.section_name,
                        schema_json = excluded.schema_json,
                        schema_hash = excluded.schema_hash,
                        verified_at = excluded.verified_at
                    """,
                    (
                        canonical_form_id,
                        title,
                        section_name,
                        json.dumps(schema_obj, ensure_ascii=False),
                        schema_hash,
                        now,
                    ),
                )
            return {"saved": True}
        finally:
            conn.close()

    def _form_profile_get(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "").strip()
        conn = open_existing_profile_db(uid)
        try:
            row = conn.execute(
                "SELECT * FROM form_profiles WHERE canonical_form_id = ?",
                (canonical_form_id,),
            ).fetchone()
            if not row:
                return {"form_profile": None}
            data = dict(row)
            data["schema"] = json.loads(data.pop("schema_json"))
            return {"form_profile": data}
        finally:
            conn.close()

    def _lease_acquire(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        lease_token = str(payload.get("lease_token") or "")
        if not lease_token:
            raise ValueError("lease_token is required.")
        window_id = payload.get("window_id")
        conn = open_existing_profile_db(uid)
        try:
            acquired = acquire_worker_lease(conn, lease_token, window_id=window_id)
            return {"acquired": acquired}
        finally:
            conn.close()

    def _lease_release(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        lease_token = str(payload.get("lease_token") or "")
        conn = open_existing_profile_db(uid)
        try:
            release_worker_lease(conn, lease_token)
            return {"released": True}
        finally:
            conn.close()

    def _batch_precheck(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        awbs = list(payload.get("awbs") or [])
        proof_mode = str(payload.get("proof_mode") or "single_file")
        proof_file_path = payload.get("proof_file_path")
        proof_folder_path = payload.get("proof_folder_path")
        max_bytes = int(payload.get("max_file_bytes") or DEFAULT_MAX_FILE_BYTES)

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            classified = classify_awbs_against_registries(
                conn, guard_conn, canonical_form_id, awbs, uid
            )
            proof_report = check_batch_proofs(
                proof_mode, proof_file_path, proof_folder_path, classified["eligible"], max_bytes
            )
            return {
                "eligible_count": len(classified["eligible"]),
                "profile_duplicate_count": len(classified["profile_duplicates"]),
                "cross_duplicate_count": len(classified["cross_profile_duplicates"]),
                "proof_report": proof_report,
            }
        finally:
            conn.close()
            guard_conn.close()

    def _batch_create(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        shipment_type = str(payload.get("shipment_type") or "")
        config_snapshot = dict(payload.get("config_snapshot") or {})
        awbs = [str(a) for a in (payload.get("awbs") or [])]
        total_imported = int(payload.get("total_imported") or len(awbs))
        in_input_dup = int(payload.get("in_input_duplicate_count") or 0)
        invalid_count = int(payload.get("invalid_count") or 0)
        is_dry_run = bool(payload.get("is_dry_run", False))

        if not canonical_form_id or not shipment_type:
            raise ValueError("canonical_form_id and shipment_type are required.")
        if not awbs:
            raise ValueError("Cannot create batch with 0 unique AWBs.")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            return create_batch(
                conn,
                guard_conn,
                uid,
                canonical_form_id,
                shipment_type,
                config_snapshot,
                awbs,
                total_imported,
                in_input_dup,
                invalid_count,
                is_dry_run=is_dry_run,
            )
        finally:
            conn.close()
            guard_conn.close()

    def _batch_progress(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        batch_id = str(payload.get("batch_id") or "")
        conn = open_existing_profile_db(uid)
        try:
            return get_batch_progress(conn, batch_id)
        finally:
            conn.close()

    def _batch_update_status(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        batch_id = str(payload.get("batch_id") or "")
        status = str(payload.get("status") or "")
        conn = open_existing_profile_db(uid)
        try:
            update_batch_status(conn, batch_id, status)
            return get_batch_progress(conn, batch_id)
        finally:
            conn.close()

    def _batch_list(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            rows = conn.execute(
                """
                SELECT batch_id, shipment_type, is_dry_run, status, unique_count,
                       started_at, completed_at
                FROM batches ORDER BY started_at DESC LIMIT 50
                """
            ).fetchall()
            return {"batches": [dict(r) for r in rows]}
        finally:
            conn.close()

    def _queue_next_pending(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        batch_id = str(payload.get("batch_id") or "")
        conn = open_existing_profile_db(uid)
        try:
            return {"item": get_next_pending_awb(conn, batch_id)}
        finally:
            conn.close()

    def _queue_update_item(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        status = str(payload.get("status") or "")
        conn = open_existing_profile_db(uid)
        try:
            update_queue_item(
                conn,
                batch_id,
                awb,
                status,
                proof_path=payload.get("proof_path"),
                proof_sha256=payload.get("proof_sha256"),
                error_code=payload.get("error_code"),
                error_message=payload.get("error_message"),
            )
            return {"updated": True}
        finally:
            conn.close()

    def _awb_reserve(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        proof_sha256 = payload.get("proof_sha256")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            res_id = reserve_awb(conn, guard_conn, uid, canonical_form_id, batch_id, awb, proof_sha256)
            update_queue_item(conn, batch_id, awb, "RESERVED")
            return {"reservation_id": res_id}
        finally:
            conn.close()
            guard_conn.close()

    def _awb_verify_pre_submit(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        awb = str(payload.get("awb") or "")
        reservation_id = str(payload.get("reservation_id") or "")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            verify_pre_submit_reservation(conn, guard_conn, uid, canonical_form_id, awb, reservation_id)
            return {"verified": True}
        finally:
            conn.close()
            guard_conn.close()

    def _attempt_start_submit(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        reservation_id = str(payload.get("reservation_id") or "")
        proof_meta = dict(payload.get("proof_meta") or {})
        snapshot = dict(payload.get("config_snapshot") or {})

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            verify_pre_submit_reservation(conn, guard_conn, uid, canonical_form_id, awb, reservation_id)
            attempt_id = str(uuid.uuid4())
            now = utc_now_iso()
            with immediate_transaction(conn):
                conn.execute(
                    """
                    INSERT INTO submission_attempts (
                        attempt_id, batch_id, awb, reservation_id, shipment_type,
                        dc_code, validation_date, failed_reason, proof_filename,
                        proof_sha256, state, started_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTING', ?)
                    """,
                    (
                        attempt_id,
                        batch_id,
                        awb,
                        reservation_id,
                        str(snapshot.get("shipment_type", "")),
                        str(snapshot.get("dc_code", "")),
                        str(snapshot.get("resolved_date", "")),
                        str(snapshot.get("failed_reason", "")),
                        str(proof_meta.get("filename", "")),
                        str(proof_meta.get("sha256", "")),
                        now,
                    ),
                )
                if proof_meta:
                    conn.execute(
                        """
                        INSERT INTO proof_files (
                            batch_id, awb, file_path, filename, size_bytes, sha256, verified_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            batch_id,
                            awb,
                            str(proof_meta.get("file_path", "")),
                            str(proof_meta.get("filename", "")),
                            int(proof_meta.get("size_bytes", 0)),
                            str(proof_meta.get("sha256", "")),
                            now,
                        ),
                    )
            update_queue_item(
                conn,
                batch_id,
                awb,
                "PROCESSING",
                proof_path=proof_meta.get("file_path"),
                proof_sha256=proof_meta.get("sha256"),
            )
            save_recovery_state(
                conn,
                "SUBMITTING",
                batch_id=batch_id,
                tab_id=payload.get("tab_id"),
                canonical_form_id=canonical_form_id,
                current_awb=awb,
                current_attempt_id=attempt_id,
            )
            return {"attempt_id": attempt_id}
        finally:
            conn.close()
            guard_conn.close()

    def _attempt_confirm_submitted(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        reservation_id = str(payload.get("reservation_id") or "")
        attempt_id = str(payload.get("attempt_id") or "")
        evidence = payload.get("evidence") or {}

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            transition_reservation_state(
                conn, guard_conn, uid, canonical_form_id, awb, reservation_id, "SUBMITTED"
            )
            now = utc_now_iso()
            with immediate_transaction(conn):
                conn.execute(
                    """
                    UPDATE submission_attempts
                    SET state = 'SUBMITTED', confirmation_evidence_json = ?, finished_at = ?
                    WHERE attempt_id = ?
                    """,
                    (json.dumps(evidence, ensure_ascii=False), now, attempt_id),
                )
            update_queue_item(conn, batch_id, awb, "SUBMITTED")
            save_recovery_state(
                conn,
                "SUBMITTED",
                batch_id=batch_id,
                tab_id=payload.get("tab_id"),
                canonical_form_id=canonical_form_id,
                current_awb=awb,
                current_attempt_id=attempt_id,
            )
            return {"confirmed": True}
        finally:
            conn.close()
            guard_conn.close()

    def _attempt_mark_uncertain(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        reservation_id = str(payload.get("reservation_id") or "")
        attempt_id = str(payload.get("attempt_id") or "")
        reason = str(payload.get("reason") or "Submission outcome unconfirmed.")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            transition_reservation_state(
                conn, guard_conn, uid, canonical_form_id, awb, reservation_id, "UNCERTAIN", note=reason
            )
            now = utc_now_iso()
            with immediate_transaction(conn):
                conn.execute(
                    """
                    UPDATE submission_attempts
                    SET state = 'UNCERTAIN', error_details = ?, finished_at = ?
                    WHERE attempt_id = ?
                    """,
                    (reason, now, attempt_id),
                )
            update_queue_item(
                conn, batch_id, awb, "UNCERTAIN", error_code="UNCERTAIN_SUBMIT", error_message=reason
            )
            save_recovery_state(
                conn,
                "PAUSED",
                batch_id=batch_id,
                tab_id=payload.get("tab_id"),
                canonical_form_id=canonical_form_id,
                current_awb=awb,
                current_attempt_id=attempt_id,
            )
            return {"marked_uncertain": True}
        finally:
            conn.close()
            guard_conn.close()

    def _attempt_mark_failed_pre_submit(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        batch_id = str(payload.get("batch_id") or "")
        awb = str(payload.get("awb") or "")
        reservation_id = str(payload.get("reservation_id") or "")
        error_code = str(payload.get("error_code") or "PRE_SUBMIT_FAILED")
        reason = str(payload.get("reason") or "Failed before submission.")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            if reservation_id:
                transition_reservation_state(
                    conn, guard_conn, uid, canonical_form_id, awb, reservation_id, "FAILED", note=reason
                )
            update_queue_item(conn, batch_id, awb, "FAILED", error_code=error_code, error_message=reason)
            return {"marked_failed": True}
        finally:
            conn.close()
            guard_conn.close()

    def _file_browse(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        mode = str(payload.get("mode") or "file")
        initial_dir = payload.get("initial_dir")
        return open_native_browse_dialog(mode, initial_dir=initial_dir)

    def _file_validate(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        raw_path = str(payload.get("file_path") or "")
        max_bytes = int(payload.get("max_file_bytes") or DEFAULT_MAX_FILE_BYTES)
        expected_sha = payload.get("expected_sha256")
        return validate_proof_file(raw_path, max_bytes=max_bytes, expected_sha256=expected_sha)

    def _file_resolve_awb(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        folder_path = str(payload.get("folder_path") or "")
        awb = str(payload.get("awb") or "")
        max_bytes = int(payload.get("max_file_bytes") or DEFAULT_MAX_FILE_BYTES)
        return resolve_awb_proof_in_folder(folder_path, awb, max_bytes=max_bytes)

    def _logs_append(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            log_id = append_activity_log(
                conn,
                level=str(payload.get("level") or "INFO"),
                stage=str(payload.get("stage") or "ENGINE"),
                message=str(payload.get("message") or ""),
                batch_id=payload.get("batch_id"),
                awb=payload.get("awb"),
                details=payload.get("details"),
            )
            return {"log_id": log_id}
        finally:
            conn.close()

    def _logs_list(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        limit = max(1, min(int(payload.get("limit") or 100), 500))
        batch_id = payload.get("batch_id")
        conn = open_existing_profile_db(uid)
        try:
            if batch_id:
                rows = conn.execute(
                    """
                    SELECT id, batch_id, awb, level, stage, message, created_at
                    FROM activity_logs WHERE batch_id = ? ORDER BY id DESC LIMIT ?
                    """,
                    (batch_id, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT id, batch_id, awb, level, stage, message, created_at
                    FROM activity_logs ORDER BY id DESC LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
            return {"logs": [dict(r) for r in reversed(rows)]}
        finally:
            conn.close()

    def _history_query(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            return query_history(
                conn,
                search=str(payload.get("search") or ""),
                status=str(payload.get("status") or ""),
                batch_id=str(payload.get("batch_id") or ""),
                date_from=str(payload.get("date_from") or ""),
                date_to=str(payload.get("date_to") or ""),
                page=int(payload.get("page") or 1),
                page_size=int(payload.get("page_size") or 50),
            )
        finally:
            conn.close()

    def _history_export_csv(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            return export_history_csv(
                conn,
                status_filter=str(payload.get("status") or ""),
                batch_id=str(payload.get("batch_id") or ""),
                search=str(payload.get("search") or ""),
                date_from=str(payload.get("date_from") or ""),
                date_to=str(payload.get("date_to") or ""),
            )
        finally:
            conn.close()

    def _history_save_export_csv(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            return save_export_csv_to_file(
                conn,
                status_filter=str(payload.get("status") or ""),
                batch_id=str(payload.get("batch_id") or ""),
                search=str(payload.get("search") or ""),
                date_from=str(payload.get("date_from") or ""),
                date_to=str(payload.get("date_to") or ""),
            )
        finally:
            conn.close()

    def _history_import_csv(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        if not canonical_form_id:
            raise ValueError("canonical_form_id is required.")
        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            return import_authorized_csv_records(
                conn,
                guard_conn,
                uid,
                canonical_form_id,
                csv_text=payload.get("csv_text"),
                csv_path=payload.get("csv_path"),
                reconcile_uncertain=bool(payload.get("reconcile_uncertain", True)),
            )
        finally:
            conn.close()
            guard_conn.close()

    def _recovery_get_state(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            return {"state": get_recovery_state(conn)}
        finally:
            conn.close()

    def _recovery_save_state(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            save_recovery_state(
                conn,
                engine_state=str(payload.get("engine_state") or "IDLE"),
                batch_id=payload.get("batch_id"),
                tab_id=payload.get("tab_id"),
                canonical_form_id=payload.get("canonical_form_id"),
                current_awb=payload.get("current_awb"),
                current_attempt_id=payload.get("current_attempt_id"),
            )
            return {"saved": True}
        finally:
            conn.close()

    def _recovery_run_startup(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            guard_conn = open_shared_guard_db()
        except DuplicateGuardUnavailableError:
            guard_conn = None
        try:
            return perform_crash_recovery(conn, guard_conn, uid)
        finally:
            conn.close()
            if guard_conn is not None:
                guard_conn.close()

    def _recovery_list_uncertain(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        conn = open_existing_profile_db(uid)
        try:
            return {"items": list_uncertain_items(conn)}
        finally:
            conn.close()

    def _recovery_reconcile_uncertain(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        canonical_form_id = str(payload.get("canonical_form_id") or "")
        awb = str(payload.get("awb") or "")
        resolution = str(payload.get("resolution") or "")
        evidence_note = str(payload.get("evidence_note") or "")

        conn = open_existing_profile_db(uid)
        guard_conn = open_shared_guard_db()
        try:
            res = reconcile_uncertain_awb(
                conn, guard_conn, uid, canonical_form_id, awb, resolution, evidence_note
            )
            append_activity_log(
                conn,
                "INFO",
                "RECONCILE",
                f"Reconciled AWB {awb} as {resolution}: {evidence_note}",
                awb=awb,
            )
            return res
        finally:
            conn.close()
            guard_conn.close()

    def _backup_create(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        label = str(payload.get("label") or "manual")
        return create_profile_backup(uid, label=label)

    def _backup_list(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        return {"backups": list_profile_backups(uid)}

    def _backup_restore(self, profile_uuid: Optional[str], payload: Dict[str, Any]) -> Dict[str, Any]:
        uid = self._require_profile_uuid(profile_uuid)
        filename = str(payload.get("filename") or "")
        return restore_profile_backup(uid, filename)


def main() -> int:
    # Support standalone maintenance CLI mode when bundled as ndr-host.exe --cli <command>
    if len(sys.argv) >= 3 and sys.argv[1] == "--cli":
        scripts_dir = HOST_DIR.parent / "scripts"
        if scripts_dir.exists() and str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        import install_helper

        return install_helper.main(sys.argv[2:])

    configure_binary_stdio()
    logger = setup_logger()
    dispatcher = HostDispatcher(logger)
    logger.info("NDR Validation Native Host started (pid=%s)", os.getpid())

    while True:
        try:
            message = read_message()
            if message is None:
                logger.info("Native Messaging stdin closed cleanly.")
                break
            response = dispatcher.dispatch(message)
            write_message(response)
        except ProtocolError as exc:
            logger.error("Protocol error: %s", exc)
            try:
                write_message(make_error_response("protocol", "PROTOCOL_ERROR", str(exc)))
            except Exception:
                break
        except Exception:
            logger.exception("Fatal error in Native Messaging loop")
            break
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
