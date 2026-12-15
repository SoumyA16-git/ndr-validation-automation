# Product Requirements Document (PRD): NDR Validation Automation

## 1. Overview & Purpose

**NDR Validation Automation** is a local, production-grade Google Chrome Extension (Manifest V3) paired with a Python 3 Windows Native Messaging Host and profile-isolated SQLite databases. It automates daily shipment Non-Delivery Report (NDR) submissions through the multi-step Google Form **"DAILY NDR VALIDATION"** using the operator's existing authenticated Chrome session.

### Core Design Principles
- **Correctness over speed**: Duplicate submissions, wrong AWBs, wrong validation reasons, and wrong proof uploads are unacceptable.
- **Fail-closed safety**: When form structure, upload state, database lock, shared guard, or submission outcome is uncertain, pause and require human verification rather than guessing or blindly retrying.
- **Zero external infrastructure**: 100% local execution (no external servers, cloud DBs, telemetry, or paid APIs).
- **Strict profile isolation**: Every Chrome profile gets an independent cryptographic UUID, independent configuration, independent proof settings, and independent SQLite database, plus a minimal cross-profile duplicate guard.

---

## 2. Target Google Form Workflow (Observed Specification)

Based on the **DAILY NDR VALIDATION** form screenshots:

### Step 1: Shipment Type (`viewform`)
- **Form Title**: `DAILY NDR VALIDATION`
- **Question**: `Shipment type` (Required `*`)
- **Input Type**: Radio group
  - `Forward Shipment`
  - `Reverse Pickup`
- **Navigation**: `Next` button, `Clear form` link.

### Step 2A: Forward Shipment Section (`FWD`)
- **Section Header**: `FWD`
- **Fields**:
  1. **DC Code** (`Required *`): Custom Google Forms dropdown (`Choose`). Options must be dynamically extracted from the live form DOM and validated against the saved configuration.
  2. **Date** (`Required *`): HTML5 date input (`<input type="date">`, displayed per browser locale e.g. `dd-mm-yyyy`, DOM `.value` `YYYY-MM-DD`). Supports `Today's Date` (local system timezone, frozen at batch start) or `Custom Date`.
  3. **AWB** (Not marked `*` in Google Form, treated as **mandatory** by the extension): Single-line text input. Must preserve string representation and leading zeros; never coerced to JS `Number`.
  4. **Failed Reason** (Observed label spelling: **`Faild reason`** `*`, plus support for `"Failed reason"` variant): Radio button group:
     - `Customer refused to give the OTP`
     - `Customer requested for future delivery`
     - `Customer unavailable / not reachable`
     - `Fake Order`
     - `Misroute`
     - `Out of delivery area`
     - `Payment amount dispute`
     Options are dynamically discovered from the DOM and strictly verified against saved configuration.
  5. **NDR Proof** (`Required *`): File upload field (`Upload 1 supported file. Max 10 MB.`) with `Add File` button.
- **Navigation**: `Back`, `Submit`, `Clear form`.

### Step 2B: Reverse Pickup Section
- Currently **disabled** by default because its exact form structure has not yet been provided or verified.
- Separate configuration settings are stored independently for Reverse Pickup so future schema verification can enable it without disrupting Forward Shipment.
- Selecting Reverse Pickup shows a clear unsupported notice and blocks batch start (`Unsupported Reverse Pickup form structure`).

### Step 3: Submission Confirmation & Loop
- After clicking `Submit` once, verify the Google Forms confirmation page (`Your response has been recorded.` / confirmation container) and click `Submit another response` to return to a fresh Step 1 form before advancing to the next AWB.

---

## 3. Functional Requirements

### FR-1: Automatic Form Detection & Tab Binding
- No Form URL input field in the UI.
- Automatically detect the active tab's Google Form (or local mock test form), extracting canonical Form ID from URL, Form Title, current section, fields, options, required flags, and navigation controls.
- Bind an active automation session strictly to the original `tabId` and canonical `formId`.
- Switching tabs must never redirect automation to another tab. Closing, navigating away, or unexpected redirects must immediately pause the active batch.

### FR-2: Profile Isolation & Safe Recovery
- Generate a persistent cryptographically random `profileUuid` (`crypto.randomUUID()`) on first run and store it in `chrome.storage.local` (never `chrome.storage.sync`).
- No manual Chrome profile selector in the UI.
- Native Messaging Host stores each profile's data under `%LOCALAPPDATA%\NDR-Automation\profiles\<profileUuid>\ndr.sqlite`, `backups\`, `logs\`.
- Multiple Chrome profiles operate concurrently without configuration conflicts.
- Multiple windows within the same Chrome profile share the same profile database and enforce a single active automation lease.
- If `profileUuid` is missing or mismatches local storage after reinstall/corruption, launch the **Recovery UI** listing existing local profile folders (creation date, last active time, AWB count) to safely re-bind or explicitly initialize a new profile.

### FR-3: Bulk AWB Input & Duplicate Prevention
- Accept AWBs separated by newlines, commas, tabs, spaces, semicolons, or Excel column paste.
- Preserve strings and leading zeros; reject empty entries, whitespace-within-token, control characters, formula prefixes, and spreadsheet scientific notation (e.g., `1.23E+11`) as invalid.
- Display live counts: Total imported, Unique, Invalid, Duplicate (in-paste + already-in-profile + cross-profile).
- **4-Layer Duplicate Protection (Cannot Be Disabled)**:
  1. **Input-level** deduplication.
  2. **Profile SQLite** `UNIQUE(canonical_form_id, awb)` constraint in `awb_registry`.
  3. **Queue-level** `UNIQUE(batch_id, awb)` & single-worker lease lock.
  4. **Pre-submission + Cross-Profile Guard** (`%LOCALAPPDATA%\NDR-Automation\shared-safety\guard.sqlite`) checking atomic reservation before clicking Submit; fail closed if the shared guard is unavailable.
- Support authorized CSV import (both single-column and Google Forms response CSVs) to pre-populate known prior submissions and reconcile `UNCERTAIN` AWBs.

### FR-4: Proof File Management & Upload
- Support two modes:
  - **Mode A (Single Proof File)**: One configured file path applied to all AWBs in a batch, requiring explicit operator confirmation at batch start.
  - **Mode B (AWB-Based Proof Files)**: Configured local folder containing `<AWB>.<ext>` files. Exactly one matching file per AWB must exist; 0 or >1 matching files block that AWB.
- Accept any non-empty file format up to the form's maximum size (10 MB = 10,485,760 bytes).
- Native Windows file/folder browse via Native Messaging Host (`tkinter.filedialog`).
- Validate file existence, readability, non-zero size, size limit, and SHA-256 hash before upload; re-verify hash hasn't mutated unexpectedly mid-batch.
- Perform actual browser file upload via Chrome Debugger API (`chrome.debugger` / CDP `DOM.setFileInputFiles`), handling standard `<input type="file">` as well as Google Picker iframes (`Target.setAutoAttach` / frame inspection). Verify attachment presence, filename, and absence of error indicators before enabling Submit.

### FR-5: Deterministic State Machine & Crash Recovery
- Implement the 22-state sequential engine:
  `IDLE`, `FORM_DETECTING`, `CONFIG_VALIDATING`, `QUEUE_PREPARING`, `DUPLICATE_CHECKING`, `AWB_RESERVED`, `SHIPMENT_SELECTING`, `SECTION_LOADING`, `FIELDS_FILLING`, `PROOF_VALIDATING`, `FILE_UPLOADING`, `PRE_SUBMISSION_VALIDATION`, `READY_TO_SUBMIT`, `SUBMITTING`, `VERIFYING_SUBMISSION`, `SUBMITTED`, `LOADING_NEXT_RESPONSE`, `PAUSED`, `STOPPED`, `FAILED`, `UNCERTAIN`, `COMPLETED`.
- Persist critical state transitions and `recovery_state` in SQLite so batches survive Side Panel closure, Manifest V3 Service Worker suspension, and browser restarts.
- **Exactly-Once Submission Safety**:
  - Persist durable submission intent (`SUBMITTING`) before clicking Submit.
  - Click Submit at most once per attempt.
  - If network/tab/browser crashes after clicking Submit and before confirmation is observed, recover as `UNCERTAIN` and **never** auto-retry or auto-expire the duplicate reservation.
  - Provide a manual Reconciliation UI requiring CSV/response verification before releasing or marking an `UNCERTAIN` AWB.

### FR-6: Dry Run & Batch Confirmation Preview
- **Batch Preview**: Before starting a real batch, show valid, duplicate, invalid, and missing-proof counts alongside frozen config (Shipment type, DC Code, Date, Failed reason, Proof mode) and require explicit operator confirmation that the proof & reason apply to all AWBs.
- **Dry Run Mode**: Executes detection, config validation, duplicate check, proof check, form filling, and read-back verification without ever clicking `Submit` or recording AWBs as submitted.

### FR-7: UI, Monitoring, History & Exports
- Clean, compact, native business-utility Chrome Side Panel (primary workspace), toolbar Popup (status summary + Open Side Panel), Settings page, History page, and Recovery/Reconciliation page.
- No gradients, glassmorphism, floating decorative cards, marketing copy, or decorative emojis.
- Conservative default submission pacing (4000 ms, configurable 500-15000 ms).
- Authoritative DB-derived progress counters and live activity log.
- History table with search, date/status/batch filters, pagination, and formula-injection-safe CSV exports (All, Successful, Duplicate, Failed, Uncertain) preserving leading zeros.

### FR-8: Windows Installation & Maintenance
- Provide `INSTALL.bat`, `UNINSTALL.bat`, `REPAIR.bat`, `BACKUP.bat`, `RESTORE.bat` requiring no unnecessary administrator privileges (HKCU registry for Chrome Native Messaging Host).
- Deterministic Extension ID via manifest `"key"`.
- Uninstalling preserves operational SQLite databases and backups by default.

---

## 4. Non-Functional Requirements
- **Stack**: Chrome MV3, Vanilla JS, HTML5, CSS3, Python 3.12+ (stdlib only), SQLite (WAL mode, foreign keys, `busy_timeout`, integrity checks, Backup API).
- **Security**: Minimum permissions, strict Native Messaging origin allowlist, path canonicalization & traversal prevention, parameterized SQL, no arbitrary command execution, no unauthenticated local HTTP server, no credential storage, safe debugger attach/detach lifecycle.
- **Performance**: Handle bulk queues of 10,000+ AWBs smoothly using batch SQLite inserts, virtualized/paginated UI tables, and bounded in-memory queues.
