@echo off
setlocal
cd /d "%~dp0"

rem 先杀掉占用 8771 的旧进程再起新的，避免桌面图标还打开旧代码。
echo 正在结束占用 8771 的旧进程 ...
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
echo 端口 8771 仍被占用，请手动关掉后再试。
pause
exit /b 1

:start
echo 做空借贷控制台  http://127.0.0.1:8771
start "" /b powershell -NoProfile -Command "Start-Sleep 2; Start-Process http://127.0.0.1:8771"
D:\lend-venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8771
