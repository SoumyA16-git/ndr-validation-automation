"""End-to-end subprocess integration test over Chrome Native Messaging binary stdio frames."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
HOST_PY = PROJECT_ROOT / "native-host" / "host.py"


def encode_frame(payload: dict) -> bytes:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return struct.pack("<I", len(raw)) + raw


def decode_frames(stdout_bytes: bytes) -> list[dict]:
    frames = []
    pos = 0
    while pos < len(stdout_bytes):
        length = struct.unpack("<I", stdout_bytes[pos : pos + 4])[0]
        pos += 4
        frames.append(json.loads(stdout_bytes[pos : pos + length].decode("utf-8")))
        pos += length
    return frames


class TestNativeHostSubprocess(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="ndr_sub_"))
        self.data_root = self.temp_dir / "data"

    def tearDown(self) -> None:
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _run_session(self, requests: list[dict]) -> list[dict]:
        env = os.environ.copy()
        env["NDR_DATA_ROOT"] = str(self.data_root)
        stdin_data = b"".join(encode_frame(r) for r in requests)
        proc = subprocess.run(
            [sys.executable, "-u", str(HOST_PY)],
            input=stdin_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr.decode(errors="replace"))
        return decode_frames(proc.stdout)

    def test_full_stdio_workflow_and_immutable_batch_snapshot(self) -> None:
        uid = str(uuid.uuid4())
        form_id = "gform:1FAIpQLSe9tbCzW4oCV14KPSyggatU-1uFG5XzHeCpqkkszxFjEuuDEQ"
        snap_v1 = {
            "shipment_type": "Forward Shipment",
            "dc_code": "DC_BLR_01",
            "resolved_date": "2026-12-09",
            "failed_reason": "Fake Order",
            "proof_mode": "single_file",
            "proof_file_path": "D:\\proof.jpg",
        }

        responses = self._run_session(
            [
                {"request_id": "1", "action": "ping", "profile_uuid": None, "payload": {}},
                {"request_id": "2", "action": "profile.init", "profile_uuid": uid, "payload": {"allow_create": True}},
                {
                    "request_id": "3",
                    "action": "settings.save",
                    "profile_uuid": uid,
                    "payload": {"shipment_type": "Forward Shipment", "values": {"dcCode": "DC_BLR_01"}},
                },
                {
                    "request_id": "4",
                    "action": "batch.create",
                    "profile_uuid": uid,
                    "payload": {
                        "canonical_form_id": form_id,
                        "shipment_type": "Forward Shipment",
                        "config_snapshot": snap_v1,
                        "awbs": ["000555111", "000555222"],
                    },
                },
                # Change live settings while batch is active (#41)
                {
                    "request_id": "5",
                    "action": "settings.save",
                    "profile_uuid": uid,
                    "payload": {"shipment_type": "Forward Shipment", "values": {"dcCode": "DC_DEL_02"}},
                },
            ]
        )

        self.assertTrue(all(r["ok"] for r in responses))
        batch_id = responses[3]["data"]["batch_id"]

        # Verify batch snapshot retained DC_BLR_01 despite live settings changing to DC_DEL_02
        follow_up = self._run_session(
            [
                {"request_id": "6", "action": "batch.progress", "profile_uuid": uid, "payload": {"batch_id": batch_id}},
                {"request_id": "7", "action": "settings.get_all", "profile_uuid": uid, "payload": {}},
                {"request_id": "8", "action": "unknown.cmd", "profile_uuid": uid, "payload": {}},
            ]
        )
        self.assertEqual(follow_up[0]["data"]["config_snapshot"]["dc_code"], "DC_BLR_01")
        self.assertEqual(follow_up[1]["data"]["settings"]["Forward Shipment"]["dcCode"], "DC_DEL_02")
        self.assertFalse(follow_up[2]["ok"])
        self.assertEqual(follow_up[2]["error"]["code"], "UNKNOWN_ACTION")


if __name__ == "__main__":
    unittest.main()
