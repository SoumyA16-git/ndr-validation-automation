@echo off
setlocal
set "ROOT=%~dp0.."
echo Building standalone native-host\ndr-host.exe with PyInstaller...

python -m PyInstaller --noconfirm --clean --onefile --console ^
  --name ndr-host ^
  --paths "%ROOT%\native-host" ^
  --paths "%ROOT%\scripts" ^
  --hidden-import install_helper ^
  --hidden-import tkinter ^
  --hidden-import tkinter.filedialog ^
  --distpath "%ROOT%\native-host" ^
  --workpath "%ROOT%\build\pyinstaller" ^
  --specpath "%ROOT%\build" ^
  "%ROOT%\native-host\host.py"

if errorlevel 1 (
    echo Build FAILED.
    exit /b 1
)

echo Build SUCCEEDED: "%ROOT%\native-host\ndr-host.exe"
exit /b 0
