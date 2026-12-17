@echo off
setlocal
cd /d "%~dp0"
rem Old shortcut entry. Prefer double-clicking 启动做空借贷.bat
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
if errorlevel 1 pause