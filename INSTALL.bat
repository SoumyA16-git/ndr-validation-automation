@echo off
setlocal
echo ============================================================
echo   NDR Validation Automation - Windows Installer
echo ============================================================
echo.

if exist "%~dp0native-host\ndr-host.exe" (
    "%~dp0native-host\ndr-host.exe" --cli install --project-root "%~dp0."
    goto :done
)

where python >nul 2>&1
if errorlevel 1 (
    echo ERROR: Neither native-host\ndr-host.exe nor Python 3.8+ was found.
    pause
    exit /b 1
)

python "%~dp0scripts\install_helper.py" install --project-root "%~dp0."

:done
if errorlevel 1 (
    echo.
    echo Installation FAILED. Review the errors above.
    pause
    exit /b 1
)

echo.
pause
exit /b 0
