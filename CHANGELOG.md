# Changelog

## [1.0.0] - 2026-12-09
### Added
- Initial production release of **NDR Validation Automation** (Manifest V3 Chrome Extension + Python 3 Native Messaging Host + SQLite).
- Deterministic Extension ID (`ingfgihdkbjenkdfeeghihhegfbimabj`) via manifest RSA key.
- Automatic detection and mapping for the `DAILY NDR VALIDATION` Google Form (`Step 1: Shipment type`, `Step 2: FWD` including `DC Code`, `Date`, `AWB`, `Faild reason` / `Failed reason`, `NDR Proof`, and confirmation page loop).
- Strict profile isolation under `%LOCALAPPDATA%\NDR-Automation\profiles\<uuid>\ndr.sqlite` with safe Recovery UI for missing/unbound UUIDs.
- 4-layer duplicate prevention including cross-profile atomic `guard.sqlite`.
- Mode A (single file) and Mode B (`<AWB>.<ext>` folder) proof validation with SHA-256 verification and CDP `DOM.setFileInputFiles` upload.
- 22-state automation engine with durable pre-submit intent, crash recovery (`UNCERTAIN` lock + manual reconciliation), Dry Run mode, and batch confirmation preview.
- Clean utility UI (Side Panel, Popup, Settings, History, Recovery) with formula-injection-safe CSV export and authorized CSV import.
- Windows `INSTALL.bat`, `UNINSTALL.bat`, `REPAIR.bat`, `BACKUP.bat`, and `RESTORE.bat` scripts.
- Unit, integration, recovery, and Chrome CDP mock-form test suites.
