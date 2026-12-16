@echo off
cd /d "%~dp0"
echo 测试网借贷控制台  http://127.0.0.1:8771
start "" /b powershell -NoProfile -Command "Start-Sleep 2; Start-Process http://127.0.0.1:8771"
D:\lend-venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8771
