@echo off
setlocal
echo ============================================================
echo   NDR Validation Automation - Uninstall Native Host
echo ============================================================
echo Note: Profile SQLite databases and backups will be preserved.
echo.

if exist "%~dp0native-host\ndr-host.exe" (
    "%~dp0native-host\ndr-host.exe" --cli uninstall --project-root "%~dp0."
    goto :done
)

where python >nul 2>&1
if errorlevel 1 (
    echo ERROR: Neither native-host\ndr-host.exe nor Python 3.8+ was found.
    pause
    exit /b 1
)

python "%~dp0scripts\install_helper.py" uninstall --project-root "%~dp0."

:done
echo.
pause
exit /b 0
