"""Recovery, protocol framing, and crash-safety tests."""

from __future__ import annotations

import io
import os
import shutil
import struct
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
NATIVE_HOST_DIR = PROJECT_ROOT / "native-host"
if str(NATIVE_HOST_DIR) not in sys.path:
    sys.path.insert(0, str(NATIVE_HOST_DIR))

from duplicate_guard import open_shared_guard_db, reconcile_uncertain_awb
from host import HostDispatcher, setup_logger
from profile_manager import init_profile, open_existing_profile_db
from protocol import ProtocolError, make_success_response, read_message, write_message
from queue_manager import get_batch_progress, get_next_pending_awb
from recovery_manager import list_uncertain_items, perform_crash_recovery


class TestRecoveryAndProtocol(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="ndr_rec_"))
        self.prev_data_root = os.environ.get("NDR_DATA_ROOT")
        os.environ["NDR_DATA_ROOT"] = str(self.temp_dir / "data")
        self.dispatcher = HostDispatcher(setup_logger())
        self.profile_uuid = str(uuid.uuid4())
        init_profile(self.profile_uuid, allow_create=True)
        self.form_id = "gform:TEST_FORM"
        self.snap = {
            "shipment_type": "Forward Shipment",
            "dc_code": "DC_BLR",
            "resolved_date": "2026-12-09",
            "failed_reason": "Fake Order",
            "proof_mode": "single_file",
            "proof_file_path": "D:\\proof.jpg",
        }

    def tearDown(self) -> None:
        if self.prev_data_root is None:
            os.environ.pop("NDR_DATA_ROOT", None)
        else:
            os.environ["NDR_DATA_ROOT"] = self.prev_data_root
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _rpc(self, action: str, payload: dict) -> dict:
        return self.dispatcher.dispatch(
            {
                "request_id": str(uuid.uuid4()),
                "action": action,
                "profile_uuid": self.profile_uuid,
                "payload": payload,
            }
        )

    def test_protocol_framing_roundtrip_and_invalid_frames(self) -> None:
        buf = io.BytesIO()
        msg = make_success_response("req-1", {"ok": True, "awb": "00123"})
        write_message(msg, stream=buf)
        buf.seek(0)
        decoded = read_message(stream=buf)
        self.assertEqual(decoded, msg)

        # Truncated frame
        with self.assertRaises(ProtocolError):
            read_message(stream=io.BytesIO(b"\x05\x00"))

        # Zero-length frame
        with self.assertRaises(ProtocolError):
            read_message(stream=io.BytesIO(struct.pack("<I", 0)))

    def test_crash_before_submit_releases_reservation_to_pending(self) -> None:
        batch = self._rpc(
            "batch.create",
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": self.snap,
                "awbs": ["AWB001"],
            },
        )["data"]
        self._rpc(
            "awb.reserve",
            {"canonical_form_id": self.form_id, "batch_id": batch["batch_id"], "awb": "AWB001"},
        )
        self._rpc(
            "recovery.save_state",
            {
                "engine_state": "FILE_UPLOADING",
                "batch_id": batch["batch_id"],
                "tab_id": 10,
                "canonical_form_id": self.form_id,
                "current_awb": "AWB001",
            },
        )

        rec = self._rpc("recovery.run_startup", {})["data"]
        self.assertEqual(rec["action"], "PAUSED_SAFELY")

        conn = open_existing_profile_db(self.profile_uuid)
        try:
            nxt = get_next_pending_awb(conn, batch["batch_id"])
            self.assertIsNotNone(nxt)
            self.assertEqual(nxt["awb"], "AWB001")
            prog = get_batch_progress(conn, batch["batch_id"])
            self.assertEqual(prog["status"], "PAUSED")
        finally:
            conn.close()

    def test_crash_during_submit_marks_uncertain_and_blocks_retry_until_reconciled(self) -> None:
        batch = self._rpc(
            "batch.create",
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": self.snap,
                "awbs": ["AWB_CRASH_SUBMIT"],
            },
        )["data"]
        res = self._rpc(
            "awb.reserve",
            {
                "canonical_form_id": self.form_id,
                "batch_id": batch["batch_id"],
                "awb": "AWB_CRASH_SUBMIT",
            },
        )["data"]
        self._rpc(
            "attempt.start_submit",
            {
                "canonical_form_id": self.form_id,
                "batch_id": batch["batch_id"],
                "awb": "AWB_CRASH_SUBMIT",
                "reservation_id": res["reservation_id"],
                "proof_meta": {"filename": "p.jpg", "sha256": "deadbeef", "file_path": "D:\\p.jpg", "size_bytes": 5},
                "config_snapshot": self.snap,
            },
        )

        # Simulate browser crash immediately after clicking Submit
        rec = self._rpc("recovery.run_startup", {})["data"]
        self.assertEqual(rec["action"], "MARKED_UNCERTAIN")

        conn = open_existing_profile_db(self.profile_uuid)
        guard = open_shared_guard_db()
        try:
            uncertain = list_uncertain_items(conn)
            self.assertEqual(len(uncertain), 1)
            self.assertEqual(uncertain[0]["awb"], "AWB_CRASH_SUBMIT")

            # Cannot be added again automatically
            b2 = self._rpc(
                "batch.create",
                {
                    "canonical_form_id": self.form_id,
                    "shipment_type": "Forward Shipment",
                    "config_snapshot": self.snap,
                    "awbs": ["AWB_CRASH_SUBMIT"],
                },
            )["data"]
            self.assertEqual(b2["eligible_count"], 0)
            self.assertEqual(b2["profile_duplicate_count"], 1)

            # Manual reconciliation CONFIRMED_NOT_SUBMITTED releases lock safely
            reconcile_uncertain_awb(
                conn,
                guard,
                self.profile_uuid,
                self.form_id,
                "AWB_CRASH_SUBMIT",
                "CONFIRMED_NOT_SUBMITTED",
                "Checked Google Sheet responses tab: row absent.",
            )
            self.assertEqual(len(list_uncertain_items(conn)), 0)
        finally:
            conn.close()
            guard.close()

        # Now eligible again after verified reconciliation
        b3 = self._rpc(
            "batch.create",
            {
                "canonical_form_id": self.form_id,
                "shipment_type": "Forward Shipment",
                "config_snapshot": self.snap,
                "awbs": ["AWB_CRASH_SUBMIT"],
            },
        )["data"]
        self.assertEqual(b3["eligible_count"], 1)


if __name__ == "__main__":
    unittest.main()
