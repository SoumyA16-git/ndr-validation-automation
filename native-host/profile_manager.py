"""Profile isolation, UUID validation, and safe recovery directory discovery."""

from __future__ import annotations

import os
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, List

from database import DatabaseCorruptionError, DatabaseError, open_sqlite
from migrations import migrate_profile_db, utc_now_iso

UUID_V4_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


class ProfileError(Exception):
    """Raised when a profile UUID or directory state is invalid."""


class ProfileMissingError(ProfileError):
    """Raised when an expected existing profile DB is unexpectedly absent."""


def get_data_root() -> Path:
    """Return the local application data root directory for NDR-Automation."""
    override = os.environ.get("NDR_DATA_ROOT", "").strip()
    if override:
        return Path(override).resolve()
    local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return Path(local_app_data).resolve() / "NDR-Automation"


def validate_profile_uuid(profile_uuid: str) -> str:
    """Validate and normalize a cryptographic UUID v4 string."""
    if not isinstance(profile_uuid, str):
        raise ProfileError("Profile UUID must be a string.")
    cleaned = profile_uuid.strip().lower()
    if not UUID_V4_RE.match(cleaned):
        raise ProfileError(f"Invalid profile UUID format: {profile_uuid!r}")
    return cleaned


def ensure_root_layout() -> Dict[str, Path]:
    """Ensure base application directories exist."""
    root = get_data_root()
    profiles_dir = root / "profiles"
    shared_dir = root / "shared-safety"
    native_host_dir = root / "native-host"
    installation_dir = root / "installation"
    for directory in (root, profiles_dir, shared_dir, native_host_dir, installation_dir):
        directory.mkdir(parents=True, exist_ok=True)
    return {
        "root": root,
        "profiles": profiles_dir,
        "shared_safety": shared_dir,
        "native_host": native_host_dir,
        "installation": installation_dir,
    }


def get_profile_paths(profile_uuid: str) -> Dict[str, Path]:
    """Return paths for a validated profile UUID."""
    normalized = validate_profile_uuid(profile_uuid)
    layout = ensure_root_layout()
    profile_dir = (layout["profiles"] / normalized).resolve()
    if profile_dir.parent != layout["profiles"].resolve():
        raise ProfileError("Path traversal detected in profile directory.")
    return {
        "profile_dir": profile_dir,
        "db_path": profile_dir / "ndr.sqlite",
        "backups_dir": profile_dir / "backups",
        "logs_dir": profile_dir / "logs",
        "shared_guard_db": layout["shared_safety"] / "guard.sqlite",
    }


def init_profile(profile_uuid: str, allow_create: bool = True) -> Dict[str, Any]:
    """
    Open or initialize a profile's SQLite database.
    Never silently recreates a missing DB if the profile directory already exists with backups/logs.
    """
    paths = get_profile_paths(profile_uuid)
    profile_dir = paths["profile_dir"]
    db_path = paths["db_path"]

    existed_before = profile_dir.exists()
    if existed_before and not db_path.exists():
        # Guard against silently creating a blank DB when a profile directory already exists
        has_artifacts = any(profile_dir.iterdir())
        if has_artifacts:
            raise ProfileMissingError(
                f"Profile directory '{profile_dir}' exists but 'ndr.sqlite' is missing. "
                "Restore from backup or inspect via Recovery."
            )

    if not existed_before and not allow_create:
        raise ProfileMissingError(f"Profile '{profile_uuid}' does not exist on disk.")

    profile_dir.mkdir(parents=True, exist_ok=True)
    paths["backups_dir"].mkdir(parents=True, exist_ok=True)
    paths["logs_dir"].mkdir(parents=True, exist_ok=True)

    is_new_db = not db_path.exists()
    conn = open_sqlite(db_path, verify_integrity=not is_new_db)
    try:
        schema_version = migrate_profile_db(conn)
        if is_new_db:
            now = utc_now_iso()
            with conn:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO settings (key, shipment_type, value_json, updated_at)
                    VALUES ('profile_created_at', 'global', ?, ?)
                    """,
                    (f'"{now}"', now),
                )
    finally:
        conn.close()

    return {
        "profile_uuid": validate_profile_uuid(profile_uuid),
        "profile_dir": str(profile_dir),
        "db_path": str(db_path),
        "backups_dir": str(paths["backups_dir"]),
        "logs_dir": str(paths["logs_dir"]),
        "schema_version": schema_version,
        "created": is_new_db,
    }


def open_existing_profile_db(profile_uuid: str) -> sqlite3.Connection:
    """Open an existing profile database, failing if missing or corrupted."""
    paths = get_profile_paths(profile_uuid)
    db_path = paths["db_path"]
    if not db_path.exists():
        raise ProfileMissingError(
            f"Profile database missing for '{profile_uuid}'. Safe recovery is required."
        )
    conn = open_sqlite(db_path, verify_integrity=True)
    migrate_profile_db(conn)
    return conn


def list_existing_profiles() -> List[Dict[str, Any]]:
    """Inspect all profile directories on disk for safe profile recovery."""
    layout = ensure_root_layout()
    profiles_dir = layout["profiles"]
    items: List[Dict[str, Any]] = []
    for entry in sorted(profiles_dir.iterdir()):
        if not entry.is_dir() or not UUID_V4_RE.match(entry.name):
            continue
        db_path = entry / "ndr.sqlite"
        backups_dir = entry / "backups"
        backup_count = len(list(backups_dir.glob("*.sqlite"))) if backups_dir.exists() else 0
        record: Dict[str, Any] = {
            "profile_uuid": entry.name.lower(),
            "db_exists": db_path.exists(),
            "db_healthy": False,
            "awb_count": 0,
            "submitted_count": 0,
            "backup_count": backup_count,
            "last_activity": None,
            "created_at": None,
        }
        if db_path.exists():
            try:
                conn = open_sqlite(db_path, verify_integrity=True)
                try:
                    awb_row = conn.execute(
                        """
                        SELECT
                            COUNT(*) AS total,
                            COALESCE(SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END), 0) AS submitted,
                            MAX(updated_at) AS last_updated
                        FROM awb_registry
                        """
                    ).fetchone()
                    created_row = conn.execute(
                        "SELECT value_json FROM settings WHERE key = 'profile_created_at' AND shipment_type = 'global'"
                    ).fetchone()
                    log_row = conn.execute(
                        "SELECT MAX(created_at) AS last_log FROM activity_logs"
                    ).fetchone()
                    record["db_healthy"] = True
                    if awb_row:
                        record["awb_count"] = int(awb_row["total"] or 0)
                        record["submitted_count"] = int(awb_row["submitted"] or 0)
                    last_awb = awb_row["last_updated"] if awb_row else None
                    last_log = log_row["last_log"] if log_row else None
                    record["last_activity"] = max(
                        [x for x in (last_awb, last_log) if x], default=None
                    )
                    if created_row and created_row["value_json"]:
                        record["created_at"] = str(created_row["value_json"]).strip('"')
                finally:
                    conn.close()
            except (DatabaseError, sqlite3.Error) as exc:
                record["error"] = str(exc)
        items.append(record)
    return items
