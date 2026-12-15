# Technical Architecture: NDR Validation Automation

## 1. System Architecture Overview

```
+-------------------------------------------------------------------+
| Google Chrome (Profile N)                                         |
|                                                                   |
|  +-----------------------+     +-------------------------------+  |
|  | Side Panel / Popup /  |     | Active Google Form Tab        |  |
|  | Settings / History /  |<--->| Content Script                |  |
|  | Recovery UI (MV3)     |     | - dom-utils.js                |  |
|  +-----------+-----------+     | - google-forms-adapter.js     |  |
|              |                 | - content-script.js           |  |
|              v                 +---------------+---------------+  |
|  +-----------------------+                     |                  |
|  | Background Service    |<--------------------+                  |
|  | Worker                |                                        |
|  | - state-machine.js    |<---> chrome.debugger (CDP File Upload) |
|  | - automation-engine.js|                                        |
|  | - session-manager.js  |                                        |
|  | - recovery-manager.js |                                        |
|  +-----------+-----------+                                        |
|              | Chrome Native Messaging (stdin/stdout 4B + JSON)   |
+--------------|----------------------------------------------------+
               v
+-------------------------------------------------------------------+
| Python 3 Native Messaging Host (host.py)                          |
|  - protocol.py        (Length-prefixed JSON framing, size checks) |
|  - profile_manager.py (UUID validation, directory layout, locks)  |
|  - database.py        (SQLite WAL, FK, busy_timeout, integrity)   |
|  - migrations.py      (Versioned DDL in schema_migrations)        |
|  - duplicate_guard.py (Shared cross-profile SQLite guard)         |
|  - queue_manager.py   (Atomic batch/queue/AWB reservations)       |
|  - file_manager.py    (Validation, SHA-256, tkinter file picker)  |
|  - backup_manager.py  (SQLite Backup API, verification, restore)  |
|  - recovery_manager.py(Crash recovery, uncertain reconciliation)   |
|  - csv_exporter.py    (Formula-safe CSV export & CSV import)      |
+-------------------------------------------------------------------+
               |
               v
%LOCALAPPDATA%\NDR-Automation\
  +-- profiles\<profile-uuid>\
  |     +-- ndr.sqlite
  |     +-- backups\
  |     +-- logs\host.log
  +-- shared-safety\
  |     +-- guard.sqlite
  +-- native-host\
  +-- installation\
```

---

## 2. Chrome Extension Architecture

### 2.1 Deterministic Extension ID & Permissions
- `manifest.json` includes an RSA-2048 SPKI `"key"` so the unpacked extension always resolves to a fixed Chrome Extension ID across installations and machines.
- Minimum permissions:
  - `sidePanel`: Host the main operational console alongside the active Google Form.
  - `storage`: Store `profileUuid` and lightweight UI/recovery flags in `chrome.storage.local`.
  - `tabs`: Inspect active/bound tab URL & detect tab closure/navigation.
  - `scripting`: Inject or ping content scripts on authorized form pages when needed.
  - `nativeMessaging`: Communicate with `com.ndr.validation.host`.
  - `debugger`: Attach strictly to the bound `tabId` during file upload (`DOM.setFileInputFiles`, `Target.setAutoAttach`) and detach cleanly afterward.
  - `alarms`: Service worker keepalive/watchdog recovery during paused/active sessions.
- Host permissions:
  - `https://docs.google.com/forms/*`
  - `https://docs.google.com/picker/*`
  - `http://127.0.0.1/*`, `http://localhost/*` (strictly for local mock test form verification; UI never accepts arbitrary external URLs).

### 2.2 Profile Identity & Multi-Window Lock
- On startup (`background/service-worker.js`), `profile-manager.js` reads `ndrProfileUuid` from `chrome.storage.local`.
- If absent, it queries the Native Host (`profile.list_existing`) to check if prior profile directories exist on disk without an active binding:
  - If none exist, it generates a cryptographic UUID (`crypto.randomUUID()`), calls `profile.init`, and saves `ndrProfileUuid` to `chrome.storage.local`.
  - If existing directories are found on disk (indicating extension reinstall or storage reset), it enters `RECOVERY_REQUIRED` state and prompts the operator via `recovery.html` to re-bind an existing profile or explicitly initialize a fresh profile.
- Multiple browser windows in the same Chrome profile share the same MV3 service worker and `profileUuid`. `session-manager.js` enforces a single-session lease in SQLite (`worker_leases`) to prevent concurrent batches.

### 2.3 Form Detection & Semantic DOM Mapping
- `content/google-forms-adapter.js` inspects the page without fragile generated class dependencies:
  - **Canonical Form ID**: Extracted from `/forms/d/e/<id>/` or `/forms/d/<id>/` (or mock form `data-form-id` / pathname).
  - **Title**: `[role="heading"][aria-level="1"]` or first form header card text.
  - **Section Header**: Active section banner heading (e.g. `FWD`).
  - **Questions**: Iterates `[role="listitem"]` question containers, extracting:
    - Question title text (normalized whitespace, trailing `*` stripped)
    - Required status (`aria-required="true"` or `*` indicator)
    - Input type (`radio`, `dropdown`, `date`, `text`, `file`)
    - Option labels (`[role="radio"]` `data-value`/`aria-label`/label text, `[role="listbox"] [role="option"]`)
  - **Label Variant Matching**: Explicit allowlist mapping (`"Faild reason"` and `"Failed reason"` -> `failed_reason`), never arbitrary fuzzy matching.
  - **Ambiguity Guard**: If any critical question or option matches 0 or >1 DOM elements, fail closed and pause.

### 2.4 File Upload Architecture (CDP + Google Picker)
- `automation/file-uploader.js` attaches `chrome.debugger` (`1.3`) to the bound `tabId`:
  1. If a standard `<input type="file">` exists directly in the form DOM (e.g., local test form or inline input), resolve its `nodeId` via `DOM.getDocument` / `DOM.querySelector` and set the file with `DOM.setFileInputFiles`.
  2. In live Google Forms, clicking `Add File` opens a Google Picker modal containing a cross-origin `<iframe>` (`docs.google.com/picker`). Using `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })`, the uploader inspects child iframe targets, switches to the Upload tab if needed, locates `<input type="file">`, and injects the verified local file path via `DOM.setFileInputFiles`.
  3. After injection, the content script polls via `MutationObserver` for the uploaded attachment chip (filename text, removal button, no upload error message) before advancing to `PRE_SUBMISSION_VALIDATION`.
  4. If Google Picker presents a login wall, CAPTCHA, or unsupported DOM structure, the uploader detaches the debugger, pauses the batch, and reports the exact reason to the operator.

### 2.5 Automation State Machine & Service Worker Resilience
- `automation/state-machine.js` enforces an explicit transition table across all 22 required states.
- Before every critical action (especially `SUBMITTING`), `automation-engine.js` persists the state and active AWB/attempt ID in SQLite (`recovery_state` + `submission_attempts`).
- A persistent Native Messaging port (`chrome.runtime.connectNative`) keeps communication low-latency and allows the host to detect abrupt disconnections.
- On MV3 service worker restart (`chrome.runtime.onStartup` / `onInstalled` / `alarms` / UI open), `recovery-manager.js` queries SQLite `recovery_state`:
  - If an active batch was in `SUBMITTING` or `VERIFYING_SUBMISSION`, the AWB is immediately moved to `UNCERTAIN`, the batch is paused, and the operator is directed to Reconciliation.
  - If paused mid-queue prior to `SUBMITTING`, the operator can safely click `Resume`.

---

## 3. SQLite & Native Messaging Host Architecture

### 3.1 Protocol (`protocol.py`)
- Uses official Chrome Native Messaging framing: 4-byte little-endian unsigned int length prefix + UTF-8 JSON payload.
- Enforces max message size (16 MB), strict schema validation (`request_id`, `action`, `profile_uuid`, `payload`), UUID regex check, and safe path validation (rejects `..` traversal, non-existent/unreadable files, non-Windows UNC tricks unless explicitly selected).
- Logs diagnostics exclusively to `%LOCALAPPDATA%\NDR-Automation\profiles\<uuid>\logs\host.log` (or `native-host\host.log`) — never to `stdout`.

### 3.2 Profile Database Schema (`ndr.sqlite`)
Configured with `PRAGMA journal_mode=WAL;`, `PRAGMA foreign_keys=ON;`, `PRAGMA synchronous=FULL;`, `PRAGMA busy_timeout=5000;`:
1. `schema_migrations`: `version`, `applied_at`, `description`
2. `settings`: `key`, `shipment_type`, `value_json`, `updated_at`
3. `form_profiles`: `canonical_form_id`, `title`, `section_name`, `schema_json`, `schema_hash`, `verified_at`
4. `batches`: `batch_id`, `canonical_form_id`, `shipment_type`, `config_snapshot_json`, `is_dry_run`, `status`, `total_imported`, `unique_count`, `duplicate_count`, `invalid_count`, `started_at`, `completed_at`
5. `awb_registry`: `id`, `canonical_form_id`, `awb`, `status` (`RESERVED`, `SUBMITTED`, `UNCERTAIN`, `FAILED`, `RECONCILED_NOT_SUBMITTED`), `first_batch_id`, `reservation_id`, `proof_sha256`, `created_at`, `updated_at` — `UNIQUE(canonical_form_id, awb)`
6. `processing_queue`: `id`, `batch_id`, `seq_no`, `awb`, `status` (`PENDING`, `RESERVED`, `PROCESSING`, `SUBMITTED`, `SKIPPED_DUPLICATE`, `SKIPPED_CROSS_PROFILE`, `FAILED`, `UNCERTAIN`), `proof_path`, `proof_sha256`, `error_code`, `error_message`, `updated_at` — `UNIQUE(batch_id, awb)`
7. `submission_attempts`: `attempt_id`, `batch_id`, `awb`, `reservation_id`, `shipment_type`, `dc_code`, `validation_date`, `failed_reason`, `proof_filename`, `proof_sha256`, `state`, `confirmation_evidence_json`, `error_details`, `started_at`, `finished_at`
8. `proof_files`: `id`, `batch_id`, `awb`, `file_path`, `filename`, `size_bytes`, `sha256`, `verified_at`
9. `activity_logs`: `id`, `batch_id`, `awb`, `level`, `stage`, `message`, `details_json`, `created_at`
10. `recovery_state`: `id` (`=1`), `batch_id`, `tab_id`, `canonical_form_id`, `engine_state`, `current_awb`, `current_attempt_id`, `updated_at`
11. `worker_leases`: `id` (`=1`), `lease_token`, `acquired_at`, `heartbeat_at`

### 3.3 Cross-Profile Duplicate Guard (`shared-safety/guard.sqlite`)
Contains **only** minimal anti-duplicate fields:
- `guard_registry`: `canonical_form_id`, `awb`, `reservation_id`, `state` (`RESERVED`, `SUBMITTED`, `UNCERTAIN`), `owning_profile_uuid`, `updated_at`, with `PRIMARY KEY (canonical_form_id, awb)`.
- Executed inside `BEGIN IMMEDIATE` transactions with `busy_timeout=5000`.
- If `guard.sqlite` cannot be opened, locked, or fails integrity check, all real submissions fail closed (`PAUSED`).
- Note: `UNCERTAIN` locks are never auto-expired; only explicit operator reconciliation (with CSV/response proof) or confirmed non-submission cleanup can release a `RESERVED` lock that failed **before** clicking Submit.

---

## 4. Security & Reliability Controls
- **No arbitrary command execution**: Action dispatch uses an explicit allowlisted dictionary in `host.py`.
- **CSV Formula Injection Protection**: Exported cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed safely with `'` (single quote) while preserving leading zeros cleanly.
- **Database Safety**: Startup `PRAGMA quick_check`, periodic `PRAGMA integrity_check`, atomic backups via Python `sqlite3.Connection.backup()`, and strict refusal to silently overwrite corrupted databases.
