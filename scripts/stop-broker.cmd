@echo off
setlocal
set "BROKER_SCRIPT=%~dp0..\bin\broker.mjs"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$target = [System.IO.Path]::GetFullPath($env:BROKER_SCRIPT).ToLowerInvariant(); $conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 19860 -State Listen -ErrorAction SilentlyContinue; if (-not $conns) { Write-Host 'mobile-cua-mcp Broker is not running on port 19860.'; exit 0 }; $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique; foreach ($pidNum in $pids) { $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$pidNum\" -ErrorAction SilentlyContinue; if ($p -and $p.Name -match '^node(\.exe)?$' -and $p.CommandLine -and $p.CommandLine.ToLowerInvariant().Contains($target)) { Stop-Process -Id $pidNum -Force -ErrorAction SilentlyContinue; Write-Host \"Stopped mobile-cua-mcp Broker (PID $pidNum).\" } }"
endlocal
