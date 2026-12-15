"""Windows installation, repair, uninstall, backup, and restore helper."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
from pathlib import Path

FIXED_EXTENSION_ID = "ingfgihdkbjenkdfeeghihhegfbimabj"
HOST_NAME = "com.ndr.validation.host"
REG_KEY_PATH = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"


def get_project_root(explicit_root: str | None = None) -> Path:
    if explicit_root:
        return Path(explicit_root).resolve()
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent.parent
    return Path(__file__).resolve().parent.parent


def get_data_root() -> Path:
    override = os.environ.get("NDR_DATA_ROOT", "").strip()
    if override:
        return Path(override).resolve()
    local_app = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return Path(local_app).resolve() / "NDR-Automation"


def install_or_repair(mode: str = "install", explicit_root: str | None = None) -> int:
    project_root = get_project_root(explicit_root)
    src_host_dir = project_root / "native-host"
    data_root = get_data_root()
    dst_host_dir = data_root / "native-host"
    profiles_dir = data_root / "profiles"
    shared_dir = data_root / "shared-safety"
    install_dir = data_root / "installation"

    for d in (data_root, dst_host_dir, profiles_dir, shared_dir, install_dir):
        d.mkdir(parents=True, exist_ok=True)

    # Verify required stdlib modules
    for mod in ("sqlite3", "tkinter", "json", "hashlib"):
        __import__(mod)

    bundled_exe = src_host_dir / "ndr-host.exe"
    if bundled_exe.exists():
        dst_exe = dst_host_dir / "ndr-host.exe"
        shutil.copy2(bundled_exe, dst_exe)
        host_target_path = dst_exe
        test_cmd = [str(dst_exe)]
    else:
        for py_file in src_host_dir.glob("*.py"):
            shutil.copy2(py_file, dst_host_dir / py_file.name)
        python_exe = Path(sys.executable).resolve()
        launcher_path = dst_host_dir / "launch_host.bat"
        launcher_content = f'@echo off\r\n"{python_exe}" -u "{dst_host_dir / "host.py"}"\r\n'
        launcher_path.write_text(launcher_content, encoding="utf-8")
        host_target_path = launcher_path
        test_cmd = [str(python_exe), "-u", str(dst_host_dir / "host.py")]

    manifest_path = dst_host_dir / f"{HOST_NAME}.json"
    manifest_data = {
        "name": HOST_NAME,
        "description": "NDR Validation Automation Local SQLite and File Native Messaging Host",
        "path": str(host_target_path),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{FIXED_EXTENSION_ID}/"],
    }
    manifest_path.write_text(json.dumps(manifest_data, indent=2), encoding="utf-8")

    # Register in HKCU (no administrator privileges required)
    if sys.platform == "win32" and not os.environ.get("NDR_SKIP_REGISTRY"):
        import winreg

        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_KEY_PATH) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest_path))

    # Validate Native Messaging host via live ping frame
    ping_req = json.dumps(
        {"request_id": "install-check", "action": "ping", "profile_uuid": None, "payload": {}}
    ).encode("utf-8")
    frame = struct.pack("<I", len(ping_req)) + ping_req

    proc = subprocess.run(
        test_cmd,
        input=frame,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
    )
    if proc.returncode != 0 or len(proc.stdout) < 4:
        print(f"ERROR: Native host self-test failed (rc={proc.returncode}): {proc.stderr.decode(errors='replace')}")
        return 1
    resp_len = struct.unpack("<I", proc.stdout[:4])[0]
    resp = json.loads(proc.stdout[4 : 4 + resp_len].decode("utf-8"))
    if not resp.get("ok"):
        print(f"ERROR: Native host ping returned error: {resp}")
        return 1

    # On repair, check integrity of all existing profile DBs and shared guard
    if mode == "repair":
        if str(src_host_dir) not in sys.path:
            sys.path.insert(0, str(src_host_dir))
        from database import check_integrity, open_sqlite

        for p_dir in sorted(profiles_dir.iterdir()):
            db_file = p_dir / "ndr.sqlite"
            if db_file.exists():
                c = open_sqlite(db_file, verify_integrity=False)
                check_integrity(c, quick=False)
                c.close()
                print(f"Verified profile DB integrity: {db_file}")
        guard_db = shared_dir / "guard.sqlite"
        if guard_db.exists():
            c = open_sqlite(guard_db, verify_integrity=False)
            check_integrity(c, quick=False)
            c.close()
            print(f"Verified shared guard DB integrity: {guard_db}")

    ext_path = project_root / "extension"
    print(f"SUCCESS: Native Messaging Host installed ({mode}).")
    print(f"Host Binary  : {host_target_path}")
    print(f"Registry Key : HKCU\\{REG_KEY_PATH}")
    print(f"Host Manifest: {manifest_path}")
    print(f"Data Root    : {data_root}")
    print(f"Extension ID : {FIXED_EXTENSION_ID}")
    print("")
    print("NEXT STEP (Load Extension in Chrome):")
    print("  1. Open Chrome and navigate to: chrome://extensions")
    print("  2. Enable 'Developer mode' (top-right toggle).")
    print("  3. Click 'Load unpacked' and select folder:")
    print(f"     {ext_path}")
    print(f"  4. Confirm the loaded extension ID is: {FIXED_EXTENSION_ID}")
    return 0


def uninstall() -> int:
    if sys.platform == "win32":
        import winreg

        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_KEY_PATH)
            print(f"Removed registry key: HKCU\\{REG_KEY_PATH}")
        except FileNotFoundError:
            print("Registry key already absent.")

    data_root = get_data_root()
    dst_host_dir = data_root / "native-host"
    if dst_host_dir.exists():
        shutil.rmtree(dst_host_dir, ignore_errors=True)
        print(f"Removed native-host files: {dst_host_dir}")

    print(f"Preserved profile databases and backups in: {data_root / 'profiles'}")
    print("Uninstall complete.")
    return 0


def backup_all(explicit_root: str | None = None) -> int:
    project_root = get_project_root(explicit_root)
    nh_dir = project_root / "native-host"
    if str(nh_dir) not in sys.path:
        sys.path.insert(0, str(nh_dir))
    from backup_manager import create_profile_backup
    from database import check_integrity, open_sqlite
    from profile_manager import list_existing_profiles

    data_root = get_data_root()
    profiles = list_existing_profiles()
    if not profiles:
        print("No existing Chrome profile databases found to back up.")
    for p in profiles:
        if p["db_exists"]:
            res = create_profile_backup(p["profile_uuid"], label="cli")
            print(f"Backed up profile {p['profile_uuid']} -> {res['backup_path']}")

    guard_db = data_root / "shared-safety" / "guard.sqlite"
    if guard_db.exists():
        guard_backups = data_root / "shared-safety" / "backups"
        guard_backups.mkdir(parents=True, exist_ok=True)
        from datetime import datetime, timezone

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        dst_path = guard_backups / f"guard_{stamp}.sqlite"
        src = open_sqlite(guard_db, verify_integrity=True)
        dst = sqlite3.connect(str(dst_path))
        try:
            src.backup(dst)
            dst.commit()
            check_integrity(dst, quick=False)
        finally:
            dst.close()
            src.close()
        print(f"Backed up shared guard -> {dst_path}")
    return 0


def restore_interactive(explicit_root: str | None = None) -> int:
    project_root = get_project_root(explicit_root)
    nh_dir = project_root / "native-host"
    if str(nh_dir) not in sys.path:
        sys.path.insert(0, str(nh_dir))
    from backup_manager import list_profile_backups, restore_profile_backup
    from profile_manager import list_existing_profiles

    profiles = list_existing_profiles()
    if not profiles:
        print("No profile directories found.")
        return 1

    print("Available profiles:")
    for idx, p in enumerate(profiles, start=1):
        print(
            f"  [{idx}] {p['profile_uuid']} (AWBs={p['awb_count']}, backups={p['backup_count']})"
        )

    choice = input("Select profile number to restore: ").strip()
    if not choice.isdigit() or not (1 <= int(choice) <= len(profiles)):
        print("Invalid profile selection.")
        return 1
    uid = profiles[int(choice) - 1]["profile_uuid"]

    backups = list_profile_backups(uid)
    if not backups:
        print(f"No backups found for profile {uid}.")
        return 1

    print(f"\nAvailable backups for {uid}:")
    for idx, b in enumerate(backups, start=1):
        print(f"  [{idx}] {b['filename']} ({b['size_bytes']} bytes, {b['modified_at']})")

    b_choice = input("Select backup number to restore: ").strip()
    if not b_choice.isdigit() or not (1 <= int(b_choice) <= len(backups)):
        print("Invalid backup selection.")
        return 1

    filename = backups[int(b_choice) - 1]["filename"]
    res = restore_profile_backup(uid, filename)
    print(f"SUCCESS: Restored {res['restored_from']} to {res['db_path']}")
    if res.get("safety_backup"):
        print(f"Previous DB preserved as safety copy: {res['safety_backup']}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["install", "repair", "uninstall", "backup", "restore"])
    parser.add_argument("--project-root", default=None)
    args = parser.parse_args(argv)

    if args.command in ("install", "repair"):
        return install_or_repair(args.command, explicit_root=args.project_root)
    if args.command == "uninstall":
        return uninstall()
    if args.command == "backup":
        return backup_all(explicit_root=args.project_root)
    if args.command == "restore":
        return restore_interactive(explicit_root=args.project_root)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
