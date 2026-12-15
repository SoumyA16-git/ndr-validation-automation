"""Comprehensive Python unit & integration tests for Native Messaging Host & SQLite."""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
NATIVE_HOST_DIR = PROJECT_ROOT / "native-host"
if str(NATIVE_HOST_DIR) not in sys.path:
    sys.path.insert(0, str(NATIVE_HOST_DIR))

from backup_manager import create_profile_backup, list_profile_backups, restore_profile_backup
from csv_exporter import export_history_csv, import_authorized_csv_records
from database import DatabaseCorruptionError, open_sqlite
from duplicate_guard import (
    DuplicateConflictError,
    open_shared_guard_db,
    reserve_awb,
    transition_reservation_state,
)
from file_manager import (
    DEFAULT_MAX_FILE_BYTES,
    FileValidationError,
    resolve_awb_proof_in_folder,
    validate_proof_file,
)
from host import HostDispatcher, setup_logger
from profile_manager import (
    ProfileError,
    ProfileMissingError,
    get_profile_paths,
    init_profile,
    list_existing_profiles,
    open_existing_profile_db,
)
from queue_manager import create_batch, get_batch_progress, get_next_pending_awb


class TestNativeHostCore(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="ndr_test_"))
        self.prev_data_root = os.environ.get("NDR_DATA_ROOT")
        os.environ["NDR_DATA_ROOT"] = str(self.temp_dir / "data")
        self.proof_dir = self.temp_dir / "proofs"
        self.proof_dir.mkdir(parents=True, exist_ok=True)
        self.proof_file = self.proof_dir / "proof.jpg"
        self.proof_file.write_bytes(b"\xff\xd8\xff\xe0MOCK_JPG_DATA")
        self.dispatcher = HostDispatcher(setup_logger())
        self.form_id = "gform:1FAIpQLSe9tbCzW4oCV14KPSyggatU-1uFG5XzHeCpqkkszxFjEuuDEQ"

    def tearDown(self) -> None:
        if self.prev_data_root is None:
            os.environ.pop("NDR_DATA_ROOT", None)
        else:
            os.environ["NDR_DATA_ROOT"] = self.prev_data_root
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _rpc(self, action: str, profile_uuid: str | None, payload: dict) -> dict:
        return self.dispatcher.dispatch(
            {
                "request_id": str(uuid.uuid4()),
                "action": action,
                "profile_uuid": profile_uuid,
                "payload": payload,
            }
        )

    def test_profile_isolation_and_independent_settings(self) -> None:
        p1 = str(uuid.uuid4())
        p2 = str(uuid.uuid4())
        self.assertTrue(self._rpc("profile.init", p1, {"allow_create": True})["ok"])
        self.assertTrue(self._rpc("profile.init", p2, {"allow_create": True})["ok"])

        self._rpc("settings.save", p1, {"shipment_type": "Forward Shipment", "values": {"dcCode": "DC_BLR"}})
        self._rpc("settings.save", p2, {"shipment_type": "Forward Shipment", "values": {"dcCode": "DC_DEL"}})

        s1 = self._rpc("settings.get_all", p1, {})["data"]["settings"]
        s2 = self._rpc("settings.get_all", p2, {})["data"]["settings"]
        self.assertEqual(s1["Forward Shipment"]["dcCode"], "DC_BLR")
        self.assertEqual(s2["Forward Shipment"]["dcCode"], "DC_DEL")

        paths1 = get_profile_paths(p1)
        paths2 = get_profile_paths(p2)
        self.assertNotEqual(paths1["db_path"], paths2["db_path"])
        self.assertTrue(paths1["db_path"].exists())
        self.assertTrue(paths2["db_path"].exists())

    def test_missing_or_corrupted_profile_identity_blocks_silent_recreation(self) -> None:
        p1 = str(uuid.uuid4())
        init_profile(p1, allow_create=True)
        paths = get_profile_paths(p1)
        paths["db_path"].unlink()

        with self.assertRaises(ProfileMissingError):
            init_profile(p1, allow_create=True)
        with self.assertRaises(ProfileMissingError):
            open_existing_profile_db(p1)
        with self.assertRaises(ProfileError):
            init_profile("not-a-valid-uuid", allow_create=True)

    def test_cross_profile_duplicate_protection_and_previous_batch_duplicates(self) -> None:
        p1 = str(uuid.uuid4())
        p2 = str(uuid.uuid4())
        init_profile(p1, allow_create=True)
        init_profile(p2, allow_create=True)

        snap = {
            "shipment_type": "Forward Shipment",
            "dc_code": "DC_BLR",
            "resolved_date": "2026-12-09",
            "failed_reason": "Fake Order",
            "proof_mode": "single_file",
            "proof_file_path": str(self.proof_file),
        }

        b1 = self._rpc(
            "batch.create",
            p1,
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": snap,
                "awbs": ["000111222", "000111223"],
                "total_imported": 2,
            },
        )["data"]
        res = self._rpc(
            "awb.reserve",
            p1,
            {"canonical_form_id": self.form_id, "batch_id": b1["batch_id"], "awb": "000111222"},
        )
        self.assertTrue(res["ok"])
        att = self._rpc(
            "attempt.start_submit",
            p1,
            {
                "canonical_form_id": self.form_id,
                "batch_id": b1["batch_id"],
                "awb": "000111222",
                "reservation_id": res["data"]["reservation_id"],
                "proof_meta": {"filename": "proof.jpg", "sha256": "abc", "file_path": str(self.proof_file), "size_bytes": 10},
                "config_snapshot": snap,
            },
        )["data"]
        self._rpc(
            "attempt.confirm_submitted",
            p1,
            {
                "canonical_form_id": self.form_id,
                "batch_id": b1["batch_id"],
                "awb": "000111222",
                "reservation_id": res["data"]["reservation_id"],
                "attempt_id": att["attempt_id"],
                "evidence": {"confirmed": True},
            },
        )

        # Previous-batch duplicate in same profile p1 (even with changed date/reason)
        b1_next = self._rpc(
            "batch.create",
            p1,
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": {**snap, "resolved_date": "2026-12-10", "failed_reason": "Misroute"},
                "awbs": ["000111222", "000111999"],
                "total_imported": 2,
            },
        )["data"]
        self.assertEqual(b1_next["profile_duplicate_count"], 1)
        self.assertEqual(b1_next["eligible_count"], 1)

        # Cross-profile duplicate in profile p2
        b2 = self._rpc(
            "batch.create",
            p2,
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": snap,
                "awbs": ["000111222", "000222333"],
                "total_imported": 2,
            },
        )["data"]
        self.assertEqual(b2["cross_duplicate_count"], 1)
        self.assertEqual(b2["eligible_count"], 1)

        # Direct reserve attempt for cross-profile AWB fails closed
        conflict = self._rpc(
            "awb.reserve",
            p2,
            {"canonical_form_id": self.form_id, "batch_id": b2["batch_id"], "awb": "000111222"},
        )
        self.assertFalse(conflict["ok"])
        self.assertEqual(conflict["error"]["code"], "DUPLICATE_CONFLICT")

    def test_concurrent_reservation_and_sqlite_locking(self) -> None:
        p1 = str(uuid.uuid4())
        p2 = str(uuid.uuid4())
        init_profile(p1, allow_create=True)
        init_profile(p2, allow_create=True)
        # Ensure guard DB initialized
        g = open_shared_guard_db()
        g.close()

        results = []
        barrier = threading.Barrier(2)

        def worker(pid: str) -> None:
            conn = open_existing_profile_db(pid)
            g_conn = open_shared_guard_db()
            try:
                barrier.wait(timeout=5)
                rid = reserve_awb(conn, g_conn, pid, self.form_id, "batch-1", "RACE_AWB_001")
                results.append(("OK", pid, rid))
            except DuplicateConflictError as exc:
                results.append(("CONFLICT", pid, exc.scope))
            finally:
                conn.close()
                g_conn.close()

        t1 = threading.Thread(target=worker, args=(p1,))
        t2 = threading.Thread(target=worker, args=(p2,))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        oks = [r for r in results if r[0] == "OK"]
        conflicts = [r for r in results if r[0] == "CONFLICT"]
        self.assertEqual(len(oks), 1)
        self.assertEqual(len(conflicts), 1)

    def test_proof_file_validations_and_mode_b_resolution(self) -> None:
        # Missing file
        with self.assertRaises(FileValidationError) as ctx1:
            validate_proof_file(str(self.proof_dir / "missing.jpg"))
        self.assertEqual(ctx1.exception.code, "FILE_MISSING")

        # Empty 0-byte file
        empty_f = self.proof_dir / "empty.jpg"
        empty_f.write_bytes(b"")
        with self.assertRaises(FileValidationError) as ctx2:
            validate_proof_file(str(empty_f))
        self.assertEqual(ctx2.exception.code, "FILE_EMPTY")

        # Directory instead of file
        with self.assertRaises(FileValidationError) as ctx3:
            validate_proof_file(str(self.proof_dir))
        self.assertEqual(ctx3.exception.code, "NOT_A_FILE")

        # Path traversal
        with self.assertRaises(FileValidationError) as ctx4:
            validate_proof_file(str(self.proof_dir / ".." / "proofs" / "proof.jpg"))
        self.assertEqual(ctx4.exception.code, "PATH_TRAVERSAL")

        # Exceeds max bytes
        oversized = self.proof_dir / "big.bin"
        with oversized.open("wb") as fh:
            fh.seek(DEFAULT_MAX_FILE_BYTES)
            fh.write(b"\x01")
        with self.assertRaises(FileValidationError) as ctx5:
            validate_proof_file(str(oversized))
        self.assertEqual(ctx5.exception.code, "FILE_TOO_LARGE")

        # Hash mismatch after file mutation
        meta = validate_proof_file(str(self.proof_file))
        self.proof_file.write_bytes(b"TAMPERED_BYTES")
        with self.assertRaises(FileValidationError) as ctx6:
            validate_proof_file(str(self.proof_file), expected_sha256=meta["sha256"])
        self.assertEqual(ctx6.exception.code, "FILE_CHANGED")

        # Mode B exact match, missing match, and ambiguous match
        awb_folder = self.temp_dir / "awb_folder"
        awb_folder.mkdir()
        (awb_folder / "00123.pdf").write_bytes(b"%PDF-1.4")
        (awb_folder / "00999.jpg").write_bytes(b"img1")
        (awb_folder / "00999.png").write_bytes(b"img2")

        resolved = resolve_awb_proof_in_folder(str(awb_folder), "00123")
        self.assertEqual(resolved["filename"], "00123.pdf")

        with self.assertRaises(FileValidationError) as m_err:
            resolve_awb_proof_in_folder(str(awb_folder), "00404")
        self.assertEqual(m_err.exception.code, "PROOF_NOT_FOUND_FOR_AWB")

        with self.assertRaises(FileValidationError) as a_err:
            resolve_awb_proof_in_folder(str(awb_folder), "00999")
        self.assertEqual(a_err.exception.code, "AMBIGUOUS_PROOF_FILES")

    def test_large_10000_awb_batch_and_csv_formula_safety(self) -> None:
        p1 = str(uuid.uuid4())
        init_profile(p1, allow_create=True)
        conn = open_existing_profile_db(p1)
        g_conn = open_shared_guard_db()
        try:
            awbs = [f"00{i:08d}" for i in range(10000)]
            awbs[1] = "=CMD|' /C calc'!A0"
            snap = {
                "shipment_type": "Forward Shipment",
                "dc_code": "DC_BLR",
                "resolved_date": "2026-12-09",
                "failed_reason": "Fake Order",
            }
            t0 = time.perf_counter()
            created = create_batch(
                conn, g_conn, p1, self.form_id, "Forward Shipment", snap, awbs, 10000, 0, 0
            )
            elapsed = time.perf_counter() - t0
            self.assertEqual(created["unique_count"], 10000)
            self.assertLess(elapsed, 5.0)

            prog = get_batch_progress(conn, created["batch_id"])
            self.assertEqual(prog["pending"], 10000)

            exported = export_history_csv(conn, batch_id=created["batch_id"])
            self.assertEqual(exported["row_count"], 10000)
            self.assertIn("'=CMD|", exported["csv_content"])
            self.assertIn("0000000000", exported["csv_content"])
        finally:
            conn.close()
            g_conn.close()

    def test_backup_restore_and_corrupt_rejection(self) -> None:
        p1 = str(uuid.uuid4())
        init_profile(p1, allow_create=True)
        conn = open_existing_profile_db(p1)
        g_conn = open_shared_guard_db()
        try:
            import_authorized_csv_records(conn, g_conn, p1, self.form_id, csv_text="AWB\n00777888\n")
        finally:
            conn.close()
            g_conn.close()

        bk = create_profile_backup(p1, label="test")
        self.assertTrue(Path(bk["backup_path"]).exists())
        self.assertEqual(len(list_profile_backups(p1)), 1)

        # Corrupt live DB and verify restore fixes it cleanly
        paths = get_profile_paths(p1)
        paths["db_path"].write_bytes(b"NOT_A_VALID_SQLITE_FILE")
        with self.assertRaises(DatabaseCorruptionError):
            open_existing_profile_db(p1)

        restored = restore_profile_backup(p1, bk["filename"])
        self.assertEqual(restored["restored_from"], bk["filename"])
        conn2 = open_existing_profile_db(p1)
        try:
            row = conn2.execute("SELECT status FROM awb_registry WHERE awb = '00777888'").fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(row["status"], "SUBMITTED")
        finally:
            conn2.close()

        # Verify list_existing_profiles detects profile metadata cleanly
        listed = list_existing_profiles()
        self.assertEqual(len(listed), 1)
        self.assertTrue(listed[0]["db_healthy"])
        self.assertEqual(listed[0]["submitted_count"], 1)


if __name__ == "__main__":
    unittest.main()
