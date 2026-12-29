param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$taskName = 'MobileCuaBroker'
$root = Split-Path -Parent $PSScriptRoot
$brokerScript = Join-Path $root 'bin\broker.mjs'
$runtimeDir = Join-Path $root 'runtime'
if (-not (Test-Path $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }
$logFile = Join-Path $runtimeDir 'broker.log'
$preferredNode = $env:MOBILE_CUA_NODE
$nodeExe = if ($preferredNode -and (Test-Path $preferredNode)) { $preferredNode } else { (Get-Command node).Source }

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Output "Removed scheduled task: $taskName"
  } else {
    Write-Output "Scheduled task not found: $taskName"
  }
  exit 0
}

$vbsPath = Join-Path $runtimeDir 'run-broker-hidden.vbs'
$vbsContent = @"
Option Explicit
Dim shell, cmd
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$root"
cmd = "cmd.exe /c """"$nodeExe"" ""$brokerScript"" >> ""$logFile"" 2>&1"""
shell.Run cmd, 0, False
"@
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 0)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Silent background Device Broker for mobile-cua-mcp (127.0.0.1:19860)' -Force | Out-Null
Write-Output "Registered logon task '$taskName' -> $brokerScript"
