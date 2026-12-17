# 做空借贷控制台启动：先结束 8771 旧进程，再拉起新进程。
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot
$Host.UI.RawUI.WindowTitle = "启动做空借贷"

function Write-Step([string]$Text, [string]$Color = "Cyan") {
  Write-Host $Text -ForegroundColor $Color
}

Write-Step "【启动】做空借贷控制台"
Write-Step "【启动】正在结束占用 8771 的旧进程…" "Yellow"

Get-NetTCPConnection -LocalPort 8771 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object {
    $procId = $_.OwningProcess
    if ($procId -and $procId -gt 0) {
      Write-Step "【启动】结束旧进程 PID $procId" "DarkYellow"
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
  }

netstat -ano | Select-String ":8771" | Select-String "LISTENING" | ForEach-Object {
  $parts = ($_ -split "\s+") | Where-Object { $_ }
  $procId = $parts[-1]
  if ($procId -match "^\d+$") {
    Write-Step "【启动】结束旧进程 PID $procId" "DarkYellow"
    cmd /c "taskkill /F /PID $procId >nul 2>&1"
  }
}

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  $busy = netstat -ano | Select-String ":8771" | Select-String "LISTENING"
  if (-not $busy) { break }
  Start-Sleep -Seconds 1
}
if (netstat -ano | Select-String ":8771" | Select-String "LISTENING") {
  Write-Step "【启动失败】端口 8771 仍被占用，请手动结束后重试。" "Red"
  Read-Host "按回车退出"
  exit 1
}

$py = "D:\lend-venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $py)) {
  Write-Step "【启动失败】找不到 Python：$py" "Red"
  Write-Step "请先按 README 准备 lend-venv，或修改 start.ps1 里的路径。" "Red"
  Read-Host "按回车退出"
  exit 1
}

$versionFile = Join-Path $PSScriptRoot "chain.py"
$ver = "未知"
if (Test-Path -LiteralPath $versionFile) {
  $m = Select-String -Path $versionFile -Pattern 'APP_VERSION\s*=\s*"([^"]+)"' | Select-Object -First 1
  if ($m) { $ver = $m.Matches[0].Groups[1].Value }
}

Write-Step "【启动】版本 $ver · http://127.0.0.1:8771" "Green"
Write-Step "【启动】已结束旧进程，正在拉起新进程…" "Green"

# 启动说明：uvicorn 的日志走 stderr，PowerShell 5.1 会把 stderr 渲染成红色报错文本（假报错）。
# 因此改为脱离窗口启动（Start-Process），日志落文件，脚本结束后服务仍存活；窗口被关闭不影响服务。
$logOut = Join-Path $env:TEMP "uvicorn-8771.out.log"
$logErr = Join-Path $env:TEMP "uvicorn-8771.err.log"
$serverArgs = '-m uvicorn server:app --host 127.0.0.1 --port 8771'
Start-Process -FilePath $py -ArgumentList $serverArgs -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr

# 等待服务监听（最多 20 秒）
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  $busy = netstat -ano | Select-String ":8771" | Select-String "LISTENING"
  if ($busy) { break }
  Start-Sleep -Seconds 1
}

if (netstat -ano | Select-String ":8771" | Select-String "LISTENING") {
  Write-Step "【启动成功】服务已运行（脱离窗口）· http://127.0.0.1:8771" "Green"
  Start-Sleep -Seconds 1
  Start-Process "http://127.0.0.1:8771"
  exit 0
} else {
  Write-Step "【启动失败】服务未监听 8771，最近日志如下：" "Red"
  if (Test-Path -LiteralPath $logErr) { Get-Content $logErr -Tail 15 | ForEach-Object { Write-Host $_ } }
  if (Test-Path -LiteralPath $logOut) { Get-Content $logOut -Tail 15 | ForEach-Object { Write-Host $_ } }
  Read-Host "按回车退出"
  exit 1
}