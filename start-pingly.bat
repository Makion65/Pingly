@echo off
rem ============================================================
rem  Pingly quick launcher
rem  Double-click this file: opens a terminal, runs npm start,
rem  then minimizes the terminal so only the app is visible.
rem ============================================================
cd /d "%~dp0"

rem If this batch was NOT launched with the --inner flag, relaunch
rem ourselves inside a minimized terminal window and exit.
if /i not "%~1"=="--inner" (
    start "Pingly" /min cmd /c ""%~f0" --inner"
    exit /b
)

title Pingly
echo Starting Pingly...
call npm start

rem If the app exited with an error (e.g. bad install), keep the
rem window open so the message is readable. Normal quits close it.
if errorlevel 1 (
    echo.
    echo npm start exited with an error. See output above.
    pause
)