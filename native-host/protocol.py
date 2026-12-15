"""Chrome Native Messaging protocol framing and validation."""

from __future__ import annotations

import json
import struct
import sys
from typing import Any, BinaryIO, Dict, Optional

# Chrome enforces a 1 MB limit on host -> extension messages and 4 GB on ext -> host.
# Keep a conservative upper bound so malformed framing cannot exhaust memory.
MAX_INCOMING_BYTES = 16 * 1024 * 1024
MAX_OUTGOING_BYTES = 950 * 1024


class ProtocolError(Exception):
    """Raised when a Native Messaging frame is malformed or violates limits."""


def read_message(stream: Optional[BinaryIO] = None) -> Optional[Dict[str, Any]]:
    """Read one length-prefixed JSON message from stdin. Returns None on clean EOF."""
    buf_stream = stream if stream is not None else sys.stdin.buffer
    raw_length = buf_stream.read(4)
    if not raw_length:
        return None
    if len(raw_length) < 4:
        raise ProtocolError("Truncated Native Messaging length prefix.")

    msg_length = struct.unpack("<I", raw_length)[0]
    if msg_length == 0:
        raise ProtocolError("Empty Native Messaging payload.")
    if msg_length > MAX_INCOMING_BYTES:
        raise ProtocolError(f"Message length {msg_length} exceeds limit {MAX_INCOMING_BYTES}.")

    raw_payload = buf_stream.read(msg_length)
    if len(raw_payload) < msg_length:
        raise ProtocolError("Truncated Native Messaging payload.")

    try:
        decoded = json.loads(raw_payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProtocolError(f"Invalid UTF-8 JSON payload: {exc}") from exc

    if not isinstance(decoded, dict):
        raise ProtocolError("Native Messaging payload must be a JSON object.")

    return decoded


def write_message(message: Dict[str, Any], stream: Optional[BinaryIO] = None) -> None:
    """Write one length-prefixed JSON message to stdout."""
    buf_stream = stream if stream is not None else sys.stdout.buffer
    encoded = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_OUTGOING_BYTES:
        raise ProtocolError(
            f"Outgoing response ({len(encoded)} bytes) exceeds Chrome 1 MB Native Messaging limit."
        )
    header = struct.pack("<I", len(encoded))
    buf_stream.write(header)
    buf_stream.write(encoded)
    buf_stream.flush()


def make_success_response(request_id: str, data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Build a standard success envelope."""
    return {
        "request_id": request_id,
        "ok": True,
        "data": data if data is not None else {},
    }


def make_error_response(
    request_id: str,
    code: str,
    message: str,
    details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Build a standard structured error envelope."""
    return {
        "request_id": request_id,
        "ok": False,
        "error": {
            "code": code,
            "message": message,
            "details": details if details is not None else {},
        },
    }
