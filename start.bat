@echo off
setlocal
cd /d "%~dp0"

rem ASCII-only: UTF-8 Chinese breaks under GBK cmd on some PCs.
echo Stopping old process on port 8771 ...
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":8771" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%P >nul 2>&1
)

set /a n=0
:wait_free
netstat -ano | findstr ":8771" | findstr "LISTENING" >nul
if not %errorlevel%==0 goto start
set /a n+=1
if %n% geq 10 goto still_busy
timeout /t 1 /nobreak >nul
goto wait_free

:still_busy
echo Port 8771 is still busy. Close it manually, then retry.
pause
exit /b 1

:start
set "PY=D:\lend-venv\Scripts\python.exe"
if not exist "%PY%" (
  echo Missing %PY%
  echo Install the lend venv first, or edit PY in start.bat.
  pause
  exit /b 1
)

echo Lend console  http://127.0.0.1:8771
echo After start, left sidebar should show app version from /api/status.
start "" /b powershell -NoProfile -Command "Start-Sleep 2; Start-Process http://127.0.0.1:8771"
"%PY%" -m uvicorn server:app --host 127.0.0.1 --port 8771
