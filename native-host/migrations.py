"""Versioned SQLite schema migrations for profile and shared guard databases."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Callable, List, Tuple


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


PROFILE_MIGRATIONS: List[Tuple[int, str, str]] = [
    (
        1,
        "Initial NDR profile database schema",
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            description TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT NOT NULL,
            shipment_type TEXT NOT NULL DEFAULT 'global',
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (key, shipment_type)
        );

        CREATE TABLE IF NOT EXISTS form_profiles (
            canonical_form_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            section_name TEXT NOT NULL DEFAULT '',
            schema_json TEXT NOT NULL,
            schema_hash TEXT NOT NULL,
            verified_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS batches (
            batch_id TEXT PRIMARY KEY,
            canonical_form_id TEXT NOT NULL,
            shipment_type TEXT NOT NULL,
            config_snapshot_json TEXT NOT NULL,
            is_dry_run INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            total_imported INTEGER NOT NULL DEFAULT 0,
            unique_count INTEGER NOT NULL DEFAULT 0,
            duplicate_count INTEGER NOT NULL DEFAULT 0,
            cross_duplicate_count INTEGER NOT NULL DEFAULT 0,
            invalid_count INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL,
            completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS awb_registry (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            canonical_form_id TEXT NOT NULL,
            awb TEXT NOT NULL,
            status TEXT NOT NULL,
            first_batch_id TEXT,
            reservation_id TEXT,
            proof_sha256 TEXT,
            reconciliation_note TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (canonical_form_id, awb)
        );

        CREATE INDEX IF NOT EXISTS idx_awb_registry_status
            ON awb_registry (canonical_form_id, status);

        CREATE TABLE IF NOT EXISTS processing_queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_id TEXT NOT NULL REFERENCES batches(batch_id) ON DELETE CASCADE,
            seq_no INTEGER NOT NULL,
            awb TEXT NOT NULL,
            status TEXT NOT NULL,
            proof_path TEXT,
            proof_sha256 TEXT,
            error_code TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (batch_id, awb)
        );

        CREATE INDEX IF NOT EXISTS idx_queue_batch_status_seq
            ON processing_queue (batch_id, status, seq_no);

        CREATE TABLE IF NOT EXISTS submission_attempts (
            attempt_id TEXT PRIMARY KEY,
            batch_id TEXT NOT NULL REFERENCES batches(batch_id) ON DELETE CASCADE,
            awb TEXT NOT NULL,
            reservation_id TEXT,
            shipment_type TEXT NOT NULL,
            dc_code TEXT NOT NULL,
            validation_date TEXT NOT NULL,
            failed_reason TEXT NOT NULL,
            proof_filename TEXT NOT NULL,
            proof_sha256 TEXT NOT NULL,
            state TEXT NOT NULL,
            confirmation_evidence_json TEXT,
            error_details TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_attempts_batch_awb
            ON submission_attempts (batch_id, awb);
        CREATE INDEX IF NOT EXISTS idx_attempts_state
            ON submission_attempts (state, started_at);

        CREATE TABLE IF NOT EXISTS proof_files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_id TEXT NOT NULL REFERENCES batches(batch_id) ON DELETE CASCADE,
            awb TEXT NOT NULL,
            file_path TEXT NOT NULL,
            filename TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            verified_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_proof_files_batch_awb
            ON proof_files (batch_id, awb);

        CREATE TABLE IF NOT EXISTS activity_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_id TEXT,
            awb TEXT,
            level TEXT NOT NULL,
            stage TEXT NOT NULL,
            message TEXT NOT NULL,
            details_json TEXT,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_logs_batch_created
            ON activity_logs (batch_id, created_at);

        CREATE TABLE IF NOT EXISTS recovery_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            batch_id TEXT,
            tab_id INTEGER,
            canonical_form_id TEXT,
            engine_state TEXT NOT NULL,
            current_awb TEXT,
            current_attempt_id TEXT,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS worker_leases (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            lease_token TEXT NOT NULL,
            window_id INTEGER,
            acquired_at TEXT NOT NULL,
            heartbeat_at TEXT NOT NULL
        );
        """,
    ),
]


GUARD_MIGRATIONS: List[Tuple[int, str, str]] = [
    (
        1,
        "Initial cross-profile duplicate guard schema",
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            description TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS guard_registry (
            canonical_form_id TEXT NOT NULL,
            awb TEXT NOT NULL,
            reservation_id TEXT NOT NULL,
            state TEXT NOT NULL,
            owning_profile_uuid TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (canonical_form_id, awb)
        );

        CREATE INDEX IF NOT EXISTS idx_guard_state
            ON guard_registry (state, updated_at);
        """,
    ),
]


def _apply_migrations(
    conn: sqlite3.Connection, migrations: List[Tuple[int, str, str]]
) -> int:
    """Apply pending schema migrations inside explicit transactions."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            description TEXT NOT NULL,
            applied_at TEXT NOT NULL
        )
        """
    )
    row = conn.execute("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").fetchone()
    current_version = int(row[0]) if row else 0

    for version, description, sql in migrations:
        if version <= current_version:
            continue
        with conn:
            conn.executescript(sql)
            conn.execute(
                "INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)",
                (version, description, utc_now_iso()),
            )
        current_version = version
    return current_version


def migrate_profile_db(conn: sqlite3.Connection) -> int:
    """Migrate a profile SQLite database to the latest version."""
    return _apply_migrations(conn, PROFILE_MIGRATIONS)


def migrate_guard_db(conn: sqlite3.Connection) -> int:
    """Migrate the shared duplicate guard SQLite database to the latest version."""
    return _apply_migrations(conn, GUARD_MIGRATIONS)
