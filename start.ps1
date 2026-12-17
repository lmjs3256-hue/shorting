# 做空借贷控制台启动：先结束 8771 旧进程，再拉起新进程。
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot
$Host.UI.RawUI.WindowTitle = "启动做空借贷"

function Write-Step([string]$Text, [string]$Color = "Cyan") {
  Write-Host $Text -ForegroundColor $Color
}

function Get-ListenPids([int]$Port) {
  $pids = @()
  $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0 -and ($pids -notcontains [int]$c.OwningProcess)) {
      $pids += [int]$c.OwningProcess
    }
  }
  $pattern = "^\s*TCP\s+\S+:${Port}\s+\S+\s+LISTENING\s+(\d+)\s*$"
  foreach ($line in (netstat -ano 2>$null)) {
    if ($line -match $pattern) {
      $p = [int]$Matches[1]
      if ($p -gt 0 -and ($pids -notcontains $p)) { $pids += $p }
    }
  }
  return $pids
}

$port = 8771
Write-Step "【启动】做空借贷控制台"
Write-Step "【启动】正在结束占用 $port 的旧进程…" "Yellow"

foreach ($procId in @(Get-ListenPids $port)) {
  Write-Step "【启动】结束旧进程 PID $procId" "DarkYellow"
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  cmd /c "taskkill /F /PID $procId >nul 2>&1"
}

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  if (@(Get-ListenPids $port).Count -eq 0) { break }
  Start-Sleep -Seconds 1
}
if (@(Get-ListenPids $port).Count -gt 0) {
  Write-Step "【启动失败】端口 $port 仍被占用，请手动结束后重试。" "Red"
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
$logOut = Join-Path $env:TEMP "uvicorn-$port.out.log"
$logErr = Join-Path $env:TEMP "uvicorn-$port.err.log"
$serverArgs = "-m uvicorn server:app --host 127.0.0.1 --port $port"
$proc = Start-Process -FilePath $py -ArgumentList $serverArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr -PassThru

# 等待服务监听（最多 20 秒）；若进程提前退出则立刻中断等待
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  if (@(Get-ListenPids $port).Count -gt 0) { break }
  if ($proc -and $proc.HasExited) { break }
  Start-Sleep -Seconds 1
}

if (@(Get-ListenPids $port).Count -gt 0) {
  Write-Step "【启动成功】服务已运行（脱离窗口，PID $($proc.Id)）· http://127.0.0.1:$port" "Green"
  Write-Step "【启动】日志：$logErr" "DarkGray"
  Start-Sleep -Seconds 1
  Start-Process "http://127.0.0.1:$port"
  exit 0
} else {
  if ($proc -and $proc.HasExited) {
    Write-Step "【启动失败】服务进程已退出（代码 $($proc.ExitCode)），最近日志如下：" "Red"
  } else {
    Write-Step "【启动失败】服务未监听 $port，最近日志如下：" "Red"
  }
  Write-Step "日志路径：$logErr" "DarkYellow"
  if (Test-Path -LiteralPath $logErr) { Get-Content -LiteralPath $logErr -Tail 15 | ForEach-Object { Write-Host $_ } }
  if (Test-Path -LiteralPath $logOut) { Get-Content -LiteralPath $logOut -Tail 15 | ForEach-Object { Write-Host $_ } }
  Read-Host "按回车退出"
  exit 1
}