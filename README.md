# NDR Validation Automation — PC Installation & User Guide

**NDR Validation Automation** is a local Google Chrome Extension (Manifest V3) paired with a standalone Windows Native Messaging Host (`ndr-host.exe`) and profile-isolated SQLite databases. It automates daily **DAILY NDR VALIDATION** Google Form submissions with strict duplicate prevention, proof validation, and crash recovery.

- **Latest Release Download**: https://github.com/SoumyA16-git/ndr-validation-automation/releases/latest
- **Direct Setup ZIP (`v1.0.0`)**: https://github.com/SoumyA16-git/ndr-validation-automation/releases/download/v1.0.0/NDR-Validation-Automation-v1.0.0-Setup.zip

---

## 1. Requirements (Target Windows PC)

- **Operating System**: Windows 10 / 11
- **Browser**: Google Chrome
- **Python / External Dependencies**: **None required** on target PCs. The bundled [`native-host/ndr-host.exe`](native-host/ndr-host.exe) already packages the Python runtime, `sqlite3`, and native Windows file picker (`tkinter`).
- **Administrator Privileges**: **Not required** (registers under `HKEY_CURRENT_USER`).

---

## 2. How to Install on Any Windows PC

### Step 1: Download & Extract the Setup ZIP
1. Download **`NDR-Validation-Automation-v1.0.0-Setup.zip`** from the [GitHub Releases](https://github.com/SoumyA16-git/ndr-validation-automation/releases/latest) page.
2. Extract the ZIP to a permanent folder on the PC (for example, `D:\NDR-Validation-Automation\`).  
*(Do not delete or move the `extension\` folder after loading it in Chrome.)*

### Step 2: Run the One-Click Installer
1. Double-click **`INSTALL.bat`**.
2. Wait for the message: `SUCCESS: Native Messaging Host installed (install).`
3. Press any key to close the installer window.

What `INSTALL.bat` sets up:
- Copies `ndr-host.exe` to `%LOCALAPPDATA%\NDR-Automation\native-host\ndr-host.exe`
- Creates `%LOCALAPPDATA%\NDR-Automation\profiles\` and `shared-safety\`
- Registers `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ndr.validation.host`
- Runs an automatic `ping` self-test to verify Chrome ↔ Host communication

### Step 3: Load the Extension in Google Chrome
1. Open Google Chrome (in the Chrome profile you want to use).
2. Go to `chrome://extensions` in the address bar.
3. Turn ON **Developer mode** (toggle at the top-right corner).
4. Click **Load unpacked** (top-left).
5. Select the **`extension\`** folder inside the project directory.
6. Confirm the loaded extension shows ID: **`ingfgihdkbjenkdfeeghihhegfbimabj`**.
7. *(Optional)* Click the puzzle-piece Extensions icon in Chrome's toolbar and **Pin** **NDR Validation Automation** for quick access.

### Step 4: Verify System Health
1. Click the **NDR Validation Automation** toolbar icon → click **Settings** (or open Side Panel → **Settings**).
2. Click **Run System Health Check**.
3. Confirm:
   - **Native Messaging Host**: `PASS`
   - **Profile SQLite & Shared Duplicate Guard**: `PASS`
   - **Chrome Debugger API**: `PASS`

---

## 3. Setting Up Multiple Chrome Profiles on the Same PC

Every Chrome profile has its own independent settings, history, proof paths, and SQLite database (`%LOCALAPPDATA%\NDR-Automation\profiles\<profile-uuid>\ndr.sqlite`).

When you load the extension into a **2nd (or 3rd) Chrome profile** on the same computer:
1. Open the extension popup or Side Panel.
2. You will see a **Profile Setup Required** prompt.
   - Click **`Create New Profile`** / **`Create New Isolated Profile`** if this is a separate Chrome profile.
   - Click **`Recover Existing`** only if you are reconnecting a previously used profile after reinstalling Chrome or the extension.
3. Even across separate Chrome profiles on the same PC, the shared duplicate guard (`%LOCALAPPDATA%\NDR-Automation\shared-safety\guard.sqlite`) prevents the same AWB from being submitted twice to the same form.

---

## 4. How to Use the Extension (Daily Workflow)

### Step 1: Open the Google Form
1. Open your **DAILY NDR VALIDATION** Google Form in Chrome.
2. Make sure you are signed into the authorized Google account shown on the form.

### Step 2: Open the Side Panel
1. Click the **NDR Validation Automation** icon in the Chrome toolbar.
2. Click **Open Side Panel**.
3. Check the status box at the top:
   - **Form**: `DAILY NDR VALIDATION [STEP_1]` (or `[STEP_2_FWD]`)
   - **Database**: `Connected`

### Step 3: Scan Form Options (First Time Only)
If the form is on Step 1 and the **DC Code** dropdown only says `Select DC Code`:
1. Click **Scan Form Dropdown & Reason Options**.
2. The extension will briefly advance to Step 2, extract the live `DC Code` and `Faild reason` options directly from the Google Form, save them for this Chrome profile, and return to Step 1.

### Step 4: Configure Answers & Proof
All settings below auto-save for your current Chrome profile:
- **Shipment Type**: `Forward Shipment` *(Note: `Reverse Pickup` is disabled until its form structure is verified).*
- **DC Code**: Select the exact DC Code from the dropdown.
- **Date**: Choose `Today's Date` (uses local system date, frozen per batch) or `Custom Date`.
- **Failed Reason**: Select the exact reason matching your shipment batch.
- **Proof Mode**:
  - **Single File**: One proof image/document applied to all AWBs in the batch. Click **Browse** to select the file.
  - **AWB Folder**: A folder containing individual files named `<AWB>.<ext>` (for example, `000845120931.jpg`, `000845120932.pdf`). Click **Browse** to select the folder. *(If 0 or more than 1 file matches an AWB, that AWB is blocked safely.)*

### Step 5: Paste Bulk AWB Numbers & Start
1. Paste your AWB numbers into **Bulk AWB Numbers** (supports new lines, Excel column copy-paste, commas, tabs, spaces, or semicolons; leading zeros are preserved).
2. Check the live counters below the box:
   - `Total` | `Unique` | `Duplicates` | `Invalid`
   *(Spreadsheet scientific notation such as `1.23E+11` is automatically rejected as invalid.)*
3. *(Recommended for new PCs)* Tick **Dry Run** to test filling and read-back verification on the first AWB without clicking Submit.
4. Click **START**.
5. Review the **Batch Confirmation Preview** (valid AWBs, duplicates, missing proofs, frozen configuration).
6. Tick the confirmation checkbox (*"I confirm that the selected proof and validation reason genuinely apply to all AWBs in this batch"*) and click **Confirm & Start**.

### Step 6: Monitor & Control
- **Pause**: Pauses safely at the next boundary (if a Submit click is already in flight, confirmation handling completes first).
- **Resume**: Continues any paused or stopped batch from the remaining `PENDING` AWBs without repeating submitted ones.
- **Stop**: Stops the batch safely while preserving the queue and all duplicate protection records.
- Closing the Side Panel does **not** stop an active batch running in the background.
- Do not manually interact with the bound Google Form tab while a batch is actively running.

---

## 5. Built-In Safety & Hub Reliability Features

- **Adaptive Timeouts (Slow PCs & Slow Internet)**: Automatically measures page load, fill, upload, and confirmation speeds and stretches timeouts up to **2 minutes (`120,000 ms`)** without manual configuration.
- **Pre-Submit Internet Recovery**: If internet disconnects before Submit is clicked, waits up to **60 seconds** for connection recovery without losing the queue.
- **Stale Form Guard**: Detects leftover draft values, old attachments, or open file dialogs on Step 2 and clears/reloads a clean form before filling the next AWB.
- **Unexpected Form Change Blocking**: Fails closed immediately if the Google Form adds, removes, or changes any question structure.
- **Double Read-Back Verification**: Reads back every field (`DC Code`, `Date`, `AWB`, `Failed Reason`, `NDR Proof`, and validation alerts) twice before clicking Submit.
- **Exactly-Once & Crash Safety**: Records durable `SUBMITTING` intent before clicking Submit. If Chrome crashes or network fails *after* clicking Submit, the AWB is locked as **`UNCERTAIN`** and is never auto-retried.

---

## 6. History, Exports, CSV Import & Uncertain Reconciliation

- **History (`History` button)**: Filter submissions by AWB, Status, Batch, or Date range, and export formula-safe CSVs (`Export Filtered`, `Successful`, `Duplicates`, `Failed`, `Uncertain`) with leading zeros preserved.
- **Import Prior Submissions (`Settings → Import CSV File...`)**: Import an authorized Google Forms response CSV or single-column AWB CSV to protect against duplicating submissions made before installing the extension or on another computer.
- **Uncertain Reconciliation (`Recovery` button)**: Lists any `UNCERTAIN` AWBs. After checking the authoritative Google Form Responses sheet, resolve each item as **Confirm Submitted** or **Confirm NOT Submitted** with an evidence note.

---

## 7. Maintenance & Troubleshooting Scripts

- **`INSTALL.bat`** — Installs/registers the Native Messaging Host for Chrome (no admin required).
- **`REPAIR.bat`** — Re-registers the host and runs `PRAGMA integrity_check` on all profile SQLite databases and `guard.sqlite`.
- **`BACKUP.bat`** — Creates verified SQLite Backup API snapshots for every Chrome profile and the shared guard.
- **`RESTORE.bat`** — Interactively restores a verified backup while keeping a pre-restore safety copy.
- **`UNINSTALL.bat`** — Unregisters the Native Messaging Host while **preserving** all operational databases and backups.

### Common Issues
| Symptom | Fix |
|---|---|
| `Database: HOST_UNAVAILABLE` | Run `INSTALL.bat` (or `REPAIR.bat`), then reload the extension at `chrome://extensions`. |
| `DC Code` dropdown is empty on Step 1 | Click **Scan Form Dropdown & Reason Options** in the Side Panel while on the Google Form tab. |
| `chrome.debugger` bar appears at top of tab | Normal Chrome behavior while clicking Google Forms custom dropdowns and uploading proof files; detaches automatically after upload. |
| Form paused with `Authentication or CAPTCHA` | Complete Google login or CAPTCHA manually in the form tab, then click **RESUME**. |
| `UNCERTAIN` AWB locked | Open **Recovery**, check your Google Form Responses sheet, and resolve with evidence. |

---

## 8. Known Limitations

- **Reverse Pickup**: Disabled until its exact form section structure is provided and verified.
- **Cross-Computer Scope**: Local SQLite and `guard.sqlite` protect across all Chrome profiles on the same Windows PC. Submissions made on *other* computers or manually before installation are only known if imported via `Settings → Import CSV File...`.

---

## 9. Developer Notes & Running Automated Tests

If you modify `native-host/*.py` or `scripts/install_helper.py`, rebuild `native-host\ndr-host.exe` using `scripts\build_exe.bat` (requires Python 3.12+ and PyInstaller).

Run all automated tests:
```powershell
node --test tests/unit/test_awb_and_config.mjs
node --test tests/browser/test_extension_browser.mjs
python -m unittest discover -s tests/unit -v
python -m unittest discover -s tests/integration -v
python -m unittest discover -s tests/recovery -v
```
