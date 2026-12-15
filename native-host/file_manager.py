"""Local file validation, SHA-256 hashing, Mode A/B proof resolution, and native file picker."""

from __future__ import annotations

import hashlib
import mimetypes
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024  # 10 MB per observed Google Form limit


class FileValidationError(Exception):
    """Raised when a proof file or folder fails validation."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def sanitize_local_path(raw_path: str) -> Path:
    """Canonicalize a local Windows path and reject traversal tricks or empty paths."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise FileValidationError("EMPTY_PATH", "File or folder path cannot be empty.")
    if "\x00" in raw_path:
        raise FileValidationError("INVALID_PATH", "Path contains null bytes.")

    # Reject explicit parent-directory traversal segments before resolution
    parts = Path(raw_path.strip()).parts
    if ".." in parts:
        raise FileValidationError("PATH_TRAVERSAL", "Relative '..' path traversal is not permitted.")

    resolved = Path(raw_path.strip()).expanduser().resolve()
    return resolved


def compute_sha256(file_path: Path) -> str:
    """Compute hex SHA-256 digest of a file in 64 KB chunks."""
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def validate_proof_file(
    raw_path: str,
    max_bytes: int = DEFAULT_MAX_FILE_BYTES,
    expected_sha256: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate that a proof file exists, is readable, non-empty, within size limit, and matches hash."""
    path = sanitize_local_path(raw_path)
    if not path.exists():
        raise FileValidationError("FILE_MISSING", f"Proof file does not exist: {path}")
    if not path.is_file():
        raise FileValidationError("NOT_A_FILE", f"Proof path is not a regular file: {path}")

    try:
        size_bytes = path.stat().st_size
    except OSError as exc:
        raise FileValidationError("FILE_UNREADABLE", f"Cannot stat proof file '{path}': {exc}") from exc

    if size_bytes <= 0:
        raise FileValidationError("FILE_EMPTY", f"Proof file is empty (0 bytes): {path}")
    if size_bytes > max_bytes:
        raise FileValidationError(
            "FILE_TOO_LARGE",
            f"Proof file '{path.name}' is {size_bytes} bytes, exceeding limit of {max_bytes} bytes.",
        )

    try:
        with path.open("rb") as fh:
            fh.read(1)
        sha256 = compute_sha256(path)
    except OSError as exc:
        raise FileValidationError("FILE_UNREADABLE", f"Proof file '{path}' is not readable: {exc}") from exc

    if expected_sha256 and sha256.lower() != expected_sha256.lower():
        raise FileValidationError(
            "FILE_CHANGED",
            f"Proof file '{path.name}' changed after batch validation (hash mismatch).",
        )

    mime_type, _ = mimetypes.guess_type(str(path))
    return {
        "file_path": str(path),
        "filename": path.name,
        "extension": path.suffix.lower(),
        "size_bytes": size_bytes,
        "mime_type": mime_type or "application/octet-stream",
        "sha256": sha256,
    }


def resolve_awb_proof_in_folder(
    folder_path: str,
    awb: str,
    max_bytes: int = DEFAULT_MAX_FILE_BYTES,
) -> Dict[str, Any]:
    """
    Mode B: Resolve exact stem '<AWB>.<ext>' (or exact filename '<AWB>' if no extension)
    inside the configured folder. Fails if 0 or >1 files match.
    """
    folder = sanitize_local_path(folder_path)
    if not folder.exists() or not folder.is_dir():
        raise FileValidationError("FOLDER_MISSING", f"Proof folder does not exist: {folder}")

    matches: List[Path] = []
    try:
        for entry in folder.iterdir():
            if not entry.is_file():
                continue
            if entry.stem == awb or entry.name == awb:
                matches.append(entry)
    except OSError as exc:
        raise FileValidationError("FOLDER_UNREADABLE", f"Cannot read proof folder '{folder}': {exc}") from exc

    if len(matches) == 0:
        raise FileValidationError(
            "PROOF_NOT_FOUND_FOR_AWB",
            f"No proof file matching '{awb}.*' found in '{folder}'.",
        )
    if len(matches) > 1:
        names = ", ".join(m.name for m in sorted(matches))
        raise FileValidationError(
            "AMBIGUOUS_PROOF_FILES",
            f"Multiple proof files match AWB '{awb}' in '{folder}': {names}",
        )

    return validate_proof_file(str(matches[0]), max_bytes=max_bytes)


def check_batch_proofs(
    proof_mode: str,
    proof_file_path: Optional[str],
    proof_folder_path: Optional[str],
    awbs: List[str],
    max_bytes: int = DEFAULT_MAX_FILE_BYTES,
) -> Dict[str, Any]:
    """Pre-flight check proof availability for a batch before Start."""
    if proof_mode == "single_file":
        meta = validate_proof_file(proof_file_path or "", max_bytes=max_bytes)
        return {
            "mode": "single_file",
            "valid": True,
            "missing_count": 0,
            "ambiguous_count": 0,
            "invalid_count": 0,
            "single_file": meta,
            "missing_awbs": [],
        }

    if proof_mode == "awb_folder":
        folder = sanitize_local_path(proof_folder_path or "")
        if not folder.exists() or not folder.is_dir():
            raise FileValidationError("FOLDER_MISSING", f"Proof folder does not exist: {folder}")

        # Index folder once for O(1) lookup across 10,000+ AWBs
        by_stem: Dict[str, List[Path]] = {}
        for entry in folder.iterdir():
            if entry.is_file():
                by_stem.setdefault(entry.stem, []).append(entry)
                if entry.name != entry.stem:
                    by_stem.setdefault(entry.name, []).append(entry)

        missing: List[str] = []
        ambiguous: List[str] = []
        invalid: List[Dict[str, str]] = []
        resolved_count = 0

        for awb in awbs:
            candidates = by_stem.get(awb, [])
            if len(candidates) == 0:
                missing.append(awb)
            elif len(candidates) > 1:
                ambiguous.append(awb)
            else:
                try:
                    validate_proof_file(str(candidates[0]), max_bytes=max_bytes)
                    resolved_count += 1
                except FileValidationError as exc:
                    invalid.append({"awb": awb, "code": exc.code, "message": str(exc)})

        return {
            "mode": "awb_folder",
            "valid": len(missing) == 0 and len(ambiguous) == 0 and len(invalid) == 0,
            "resolved_count": resolved_count,
            "missing_count": len(missing),
            "ambiguous_count": len(ambiguous),
            "invalid_count": len(invalid),
            "missing_awbs": missing[:50],
            "ambiguous_awbs": ambiguous[:50],
            "invalid_items": invalid[:50],
        }

    raise FileValidationError("INVALID_PROOF_MODE", f"Unsupported proof mode: {proof_mode!r}")


def open_native_browse_dialog(mode: str, initial_dir: Optional[str] = None) -> Dict[str, Any]:
    """Open a native Windows file or folder selection dialog via tkinter."""
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        start_dir = str(sanitize_local_path(initial_dir)) if initial_dir else os.path.expanduser("~")
    except FileValidationError:
        start_dir = os.path.expanduser("~")

    try:
        if mode == "folder":
            selected = filedialog.askdirectory(
                parent=root,
                initialdir=start_dir,
                title="Select AWB Proof Folder",
                mustexist=True,
            )
        elif mode == "csv":
            selected = filedialog.askopenfilename(
                parent=root,
                initialdir=start_dir,
                title="Select CSV File",
                filetypes=[("CSV files", "*.csv"), ("All files", "*.*")],
            )
        else:
            selected = filedialog.askopenfilename(
                parent=root,
                initialdir=start_dir,
                title="Select NDR Proof File",
                filetypes=[("All files", "*.*")],
            )
    finally:
        root.destroy()

    if not selected:
        return {"cancelled": True, "path": None}

    resolved = str(Path(selected).resolve())
    if mode == "folder":
        return {"cancelled": False, "path": resolved, "kind": "folder"}
    if mode == "csv":
        return {"cancelled": False, "path": resolved, "kind": "csv"}
    meta = validate_proof_file(resolved)
    return {"cancelled": False, "path": resolved, "kind": "file", "file_meta": meta}
