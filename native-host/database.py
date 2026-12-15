"""SQLite database connection, durability, integrity checking, and transaction utilities."""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional


class DatabaseError(Exception):
    """Raised on database corruption, lock failure, or missing production DB."""


class DatabaseCorruptionError(DatabaseError):
    """Raised when an existing SQLite database fails integrity verification."""


def configure_connection(conn: sqlite3.Connection) -> None:
    """Apply durability, concurrency, and foreign-key pragmas."""
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = FULL;")


def open_sqlite(db_path: Path, verify_integrity: bool = False) -> sqlite3.Connection:
    """Open an existing or new SQLite database with strict PRAGMA settings."""
    conn = None
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0, isolation_level=None)
        configure_connection(conn)
        if verify_integrity:
            check_integrity(conn, quick=True)
        return conn
    except sqlite3.DatabaseError as exc:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        raise DatabaseCorruptionError(
            f"SQLite database '{db_path}' failed to open or is corrupted: {exc}"
        ) from exc
    except Exception:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        raise


def check_integrity(conn: sqlite3.Connection, quick: bool = False) -> bool:
    """Run PRAGMA quick_check or integrity_check and raise on failure."""
    pragma = "PRAGMA quick_check;" if quick else "PRAGMA integrity_check;"
    try:
        rows = conn.execute(pragma).fetchall()
    except sqlite3.DatabaseError as exc:
        raise DatabaseCorruptionError(f"Integrity check failed: {exc}") from exc

    results = [str(r[0]).strip().lower() for r in rows]
    if results != ["ok"]:
        raise DatabaseCorruptionError(
            f"Database integrity check returned errors: {', '.join(results)}"
        )
    return True


@contextmanager
def immediate_transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """Execute a block inside a BEGIN IMMEDIATE transaction to avoid write-lock deadlocks."""
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield conn
        conn.execute("COMMIT;")
    except Exception:
        try:
            conn.execute("ROLLBACK;")
        except sqlite3.Error:
            pass
        raise
