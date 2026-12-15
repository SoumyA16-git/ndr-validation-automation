"""Transactionally safe SQLite Backup API wrapper and restore utilities."""

from __future__ import annotations

import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from database import DatabaseCorruptionError, check_integrity, open_sqlite
from profile_manager import get_profile_paths, validate_profile_uuid


def create_profile_backup(profile_uuid: str, label: str = "manual") -> Dict[str, Any]:
    """Create a transactionally consistent SQLite backup using sqlite3.Connection.backup()."""
    normalized = validate_profile_uuid(profile_uuid)
    paths = get_profile_paths(normalized)
    db_path = paths["db_path"]
    backups_dir = paths["backups_dir"]

    if not db_path.exists():
        raise FileNotFoundError(f"Profile database does not exist: {db_path}")

    backups_dir.mkdir(parents=True, exist_ok=True)
    safe_label = "".join(c for c in label if c.isalnum() or c in ("-", "_"))[:24] or "manual"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    backup_path = backups_dir / f"ndr_{stamp}_{safe_label}.sqlite"

    src_conn = open_sqlite(db_path, verify_integrity=True)
    try:
        dst_conn = sqlite3.connect(str(backup_path), timeout=5.0)
        try:
            src_conn.backup(dst_conn)
            dst_conn.commit()
            check_integrity(dst_conn, quick=False)
        finally:
            dst_conn.close()
    finally:
        src_conn.close()

    return {
        "profile_uuid": normalized,
        "backup_path": str(backup_path),
        "filename": backup_path.name,
        "size_bytes": backup_path.stat().st_size,
        "created_at": stamp,
    }


def list_profile_backups(profile_uuid: str) -> List[Dict[str, Any]]:
    """List backups for a profile ordered newest first."""
    paths = get_profile_paths(profile_uuid)
    backups_dir = paths["backups_dir"]
    if not backups_dir.exists():
        return []
    files = sorted(backups_dir.glob("*.sqlite"), key=lambda p: p.stat().st_mtime, reverse=True)
    return [
        {
            "filename": p.name,
            "backup_path": str(p),
            "size_bytes": p.stat().st_size,
            "modified_at": datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).isoformat(),
        }
        for p in files
    ]


def restore_profile_backup(profile_uuid: str, backup_filename: str) -> Dict[str, Any]:
    """Verify backup integrity and safely restore it over the profile SQLite file."""
    normalized = validate_profile_uuid(profile_uuid)
    paths = get_profile_paths(normalized)
    backups_dir = paths["backups_dir"].resolve()
    backup_path = (backups_dir / backup_filename).resolve()

    if backup_path.parent != backups_dir:
        raise ValueError("Invalid backup path traversal attempt.")
    if not backup_path.exists() or not backup_path.is_file():
        raise FileNotFoundError(f"Backup file not found: {backup_filename}")

    # Verify backup file passes full integrity check before touching live DB
    verify_conn = open_sqlite(backup_path, verify_integrity=False)
    try:
        check_integrity(verify_conn, quick=False)
    except DatabaseCorruptionError:
        verify_conn.close()
        raise
    verify_conn.close()

    db_path = paths["db_path"]
    safety_copy: Optional[Path] = None
    if db_path.exists():
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        safety_copy = backups_dir / f"pre_restore_{stamp}.sqlite"
        shutil.copy2(db_path, safety_copy)

    # Remove stale WAL/SHM files before restoring clean snapshot
    for suffix in ("-wal", "-shm"):
        wal_path = Path(str(db_path) + suffix)
        if wal_path.exists():
            wal_path.unlink()

    tmp_restore = db_path.with_suffix(".sqlite.restoring")
    shutil.copy2(backup_path, tmp_restore)
    tmp_restore.replace(db_path)

    # Verify restored database opens and passes integrity check
    restored_conn = open_sqlite(db_path, verify_integrity=True)
    restored_conn.close()

    return {
        "profile_uuid": normalized,
        "restored_from": backup_path.name,
        "safety_backup": safety_copy.name if safety_copy else None,
        "db_path": str(db_path),
    }
