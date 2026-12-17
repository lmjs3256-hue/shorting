@echo off
setlocal
cd /d "%~dp0"
rem Chinese filename identifies this launcher. Body stays ASCII to avoid GBK breakage.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
if errorlevel 1 pause