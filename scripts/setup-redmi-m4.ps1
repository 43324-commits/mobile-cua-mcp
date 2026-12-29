<#
.SYNOPSIS
  mobile-cua-mcp Phase M4.1 红米免 USB 远控一键体检与配置脚本。
.DESCRIPTION
  - 检查 ADB 在线设备、Tailscale 客户端与轻量无障碍桥 APK 状态；
  - 可选通过 -ApkPath 自动 adb install -r 安装 APK；
  - 输出 HyperOS 必开 4 项权限清单与一键跳转命令；
  - 检测 Tailscale 私网 (100.64.0.0/10) 中的红米 IP；
  - 可选通过 -WriteLocalConfig 生成/更新 config/devices.local.json（绝不输出明文 token）；
  - 可选通过 -TestBridge 使用 Bearer Token 探测红米桥接健康接口。
#>
[CmdletBinding()]
param(
    [string]$Serial = "",
    [string]$ApkPath = "",
    [int]$BridgePort = 8765,
    [ValidateSet("auto", "android-phone-bridge", "mobilerun-portal")]
    [string]$BridgeKind = "auto",
    [string]$TailscaleIp = "",
    [switch]$OpenHyperOSSettings,
    [switch]$WriteLocalConfig,
    [switch]$TestBridge
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$RuntimeDir = Join-Path $RootDir "runtime"
$TokenFile = Join-Path $RuntimeDir "broker-tokens.json"
$LocalConfigPath = Join-Path $RootDir "config\devices.local.json"
$ExampleConfigPath = Join-Path $RootDir "config\devices.example.json"

function Test-TailscaleIpv4 {
    param([string]$Ip)
    if ($Ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { return $false }
    $parts = $Ip.Split('.') | ForEach-Object { [int]$_ }
    if (($parts | Where-Object { $_ -lt 0 -or $_ -gt 255 }).Count -gt 0) { return $false }
    return ($parts[0] -eq 100 -and $parts[1] -ge 64 -and $parts[1] -le 127)
}

function Invoke-Adb {
    param([string[]]$AdbArgs)
    $fullArgs = @()
    if ($Serial) { $fullArgs += @("-s", $Serial) }
    $fullArgs += $AdbArgs
    & adb @fullArgs 2>&1
}

Write-Host "=== mobile-cua-mcp Phase M4.1 Redmi Setup & Doctor ===" -ForegroundColor Blue

# 1. ADB 检测
$adbCmd = Get-Command adb -ErrorAction SilentlyContinue
if (-not $adbCmd) {
    Write-Host "[FAIL] 未找到 adb 命令，请先将 Android platform-tools 加入 PATH。" -ForegroundColor Red
    exit 1
}

$devicesOut = & adb devices -l 2>&1
$onlineSerials = @()
foreach ($line in $devicesOut) {
    if ($line -match '^(\S+)\s+device\b') {
        $onlineSerials += $Matches[1]
    }
}

if (-not $Serial) {
    if ($onlineSerials.Count -gt 0) {
        $Serial = $onlineSerials[0]
        Write-Host "[OK]   检测到在线 ADB 设备: $Serial" -ForegroundColor Green
    } else {
        Write-Host "[WARN] 当前未检测到 USB/ADB 在线红米设备（若已拔线测 Tailscale 桥，可配合 -TailscaleIp 与 -TestBridge）。" -ForegroundColor Yellow
    }
} elseif ($onlineSerials -notcontains $Serial) {
    Write-Host "[WARN] 指定序列号 $Serial 当前不在 adb devices 列表中。" -ForegroundColor Yellow
} else {
    Write-Host "[OK]   使用指定 ADB 设备: $Serial" -ForegroundColor Green
}

# 2. 检查手机端已安装包 & 可选安装 APK
if ($Serial -and ($onlineSerials -contains $Serial)) {
    if ($ApkPath) {
        if (-not (Test-Path -LiteralPath $ApkPath)) {
            Write-Host "[FAIL] 找不到 APK 文件: $ApkPath" -ForegroundColor Red
            exit 1
        }
        Write-Host "[INFO] 正在通过 ADB 安装 APK: $ApkPath ..." -ForegroundColor Blue
        $installOut = Invoke-Adb @("install", "-r", $ApkPath)
        Write-Host ($installOut | Out-String).Trim()
    }

    $pkgList = (Invoke-Adb @("shell", "pm", "list", "packages")) | Out-String
    $hasTailscale = ($pkgList -match 'package:com\.tailscale\.ipn\b')
    $bridgeMatches = [regex]::Matches($pkgList, 'package:([^\r\n]*(?:phone\.bridge|androidbridge|mobilerun|droidrun)[^\r\n]*)')

    if ($hasTailscale) {
        Write-Host "[OK]   红米已安装 Tailscale (com.tailscale.ipn)" -ForegroundColor Green
    } else {
        Write-Host "[TODO] 红米未安装 Tailscale，请先安装并登录同一 Tailnet 账号。" -ForegroundColor Yellow
    }

    if ($bridgeMatches.Count -gt 0) {
        $pkgs = ($bridgeMatches | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique) -join ", "
        Write-Host "[OK]   检测到疑似无障碍桥包: $pkgs" -ForegroundColor Green
    } else {
        Write-Host "[TODO] 未检测到无障碍桥 APK（首选 android-phone-bridge；备选 Mobilerun Portal APK）。" -ForegroundColor Yellow
        Write-Host "       安装命令示例: .\scripts\setup-redmi-m4.ps1 -ApkPath C:\path\to\bridge.apk" -ForegroundColor Gray
    }

    Write-Host ""
    Write-Host "--- HyperOS 必开 4 项保活与无障碍清单 ---" -ForegroundColor Blue
    Write-Host "  1. 无障碍服务（开启已安装无障碍桥服务）: adb -s $Serial shell am start -a android.settings.ACCESSIBILITY_SETTINGS"
    Write-Host "  2. 自启动权限（允许桥接 App + Tailscale 自启）: 手机管家 -> 应用管理 -> 权限 -> 自启动"
    Write-Host "  3. 省电策略设为「无限制」: adb -s $Serial shell am start -a android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS"
    Write-Host "  4. 最近任务下拉加锁（防后台杀进程）: 上滑停顿进入多任务 -> 长按桥接 App 与 Tailscale -> 点击锁图标"

    if ($OpenHyperOSSettings) {
        Write-Host "[INFO] 正在红米上打开无障碍设置页..." -ForegroundColor Blue
        Invoke-Adb @("shell", "am", "start", "-a", "android.settings.ACCESSIBILITY_SETTINGS") | Out-Null
    }
}

# 3. 检查 Tailscale 状态与红米 100.64.0.0/10 私网 IP
Write-Host ""
Write-Host "--- Tailscale 节点检测 ---" -ForegroundColor Blue
$tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
$detectedIp = $TailscaleIp
if ($tsCmd) {
    $tsLines = & tailscale status 2>&1
    foreach ($line in $tsLines) {
        if ($line -match '^(100\.\d+\.\d+\.\d+)\s+(\S+)\s+\S+\s+android\b') {
            $candIp = $Matches[1]
            $candHost = $Matches[2]
            if (Test-TailscaleIpv4 $candIp) {
                Write-Host "[OK]   发现 Android Tailscale 节点: $candHost ($candIp)" -ForegroundColor Green
                if (-not $detectedIp) { $detectedIp = $candIp }
            }
        }
    }
    if (-not $detectedIp) {
        Write-Host "[TODO] tailscale status 中未发现 Android 节点，请先在红米登录 Tailscale 并保持在线。" -ForegroundColor Yellow
    }
} else {
    Write-Host "[WARN] 本机未检测到 tailscale CLI。" -ForegroundColor Yellow
}

if ($detectedIp -and -not (Test-TailscaleIpv4 $detectedIp)) {
    Write-Host "[FAIL] 拒绝非 Tailscale 私网 IP ($detectedIp)；仅允许 100.64.0.0/10 区间。" -ForegroundColor Red
    exit 1
}

# 4. 检查 Broker androidBridge Token 状态（绝不打印明文）
$hasBridgeToken = $false
$bridgeTokenValue = ""
if ($env:MOBILE_CUA_ANDROID_BRIDGE_TOKEN) {
    $hasBridgeToken = $true
    $bridgeTokenValue = $env:MOBILE_CUA_ANDROID_BRIDGE_TOKEN.Trim()
    Write-Host "[OK]   已检测到环境变量 MOBILE_CUA_ANDROID_BRIDGE_TOKEN (已脱敏)" -ForegroundColor Green
} elseif (Test-Path -LiteralPath $TokenFile) {
    try {
        $tokObj = Get-Content -LiteralPath $TokenFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($tokObj.PSObject.Properties.Name -contains "androidBridge" -and $tokObj.androidBridge) {
            $hasBridgeToken = $true
            $bridgeTokenValue = [string]$tokObj.androidBridge
            Write-Host "[OK]   已在 runtime\broker-tokens.json 检测到 androidBridge 共享 Token (长度=$($bridgeTokenValue.Length)，不回显明文)" -ForegroundColor Green
        }
    } catch {
        Write-Host "[WARN] 读取 runtime\broker-tokens.json 失败，请确认文件格式。" -ForegroundColor Yellow
    }
}
if (-not $hasBridgeToken) {
    Write-Host "[INFO] 尚未初始化 androidBridge Token；重启 Broker (node .\bin\broker.mjs) 将自动安全生成。" -ForegroundColor Yellow
}

# 5. 可选写入 config/devices.local.json
if ($WriteLocalConfig) {
    if (-not $detectedIp) {
        Write-Host "[FAIL] 无法写入 config/devices.local.json：未拿到红米 Tailscale 私网 IP，请传 -TailscaleIp 100.x.y.z。" -ForegroundColor Red
        exit 1
    }
    $sourceCfg = if (Test-Path -LiteralPath $LocalConfigPath) { $LocalConfigPath } else { $ExampleConfigPath }
    $cfg = Get-Content -LiteralPath $sourceCfg -Raw -Encoding UTF8 | ConvertFrom-Json
    $bridgeUrl = "http://${detectedIp}:${BridgePort}"
    $updated = $false
    foreach ($dev in $cfg.devices) {
        if ($dev.id -eq "redmi" -or $dev.platform -eq "android") {
            $dev.transport = "auto"
            $bridgeObj = [PSCustomObject]@{
                url      = $bridgeUrl
                protocol = $BridgeKind
                enabled  = $true
            }
            if ($dev.PSObject.Properties.Name -contains "bridge") {
                $dev.bridge = $bridgeObj
            } else {
                $dev | Add-Member -NotePropertyName "bridge" -NotePropertyValue $bridgeObj
            }
            $updated = $true
            break
        }
    }
    if (-not $updated) {
        Write-Host "[FAIL] 配置中未找到 android/redmi 设备项。" -ForegroundColor Red
        exit 1
    }
    $jsonOut = $cfg | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($LocalConfigPath, $jsonOut + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "[OK]   已写入 config\devices.local.json -> redmi.bridge.url = $bridgeUrl (protocol=$BridgeKind, enabled=true，Token 由 broker-tokens.json 自动加载)" -ForegroundColor Green
}

# 6. 可选探测红米无障碍桥健康接口
if ($TestBridge) {
    if (-not $detectedIp) {
        Write-Host "[FAIL] 无法探测桥接接口：缺少红米 Tailscale IP。" -ForegroundColor Red
        exit 1
    }
    if (-not $hasBridgeToken) {
        Write-Host "[FAIL] 缺少 androidBridge Bearer Token，无法执行鉴权探测。" -ForegroundColor Red
        exit 1
    }
    $headers = @{ Authorization = "Bearer $bridgeTokenValue" }
    $probePaths = @("/v1/health", "/health")
    $probeOk = $false
    foreach ($path in $probePaths) {
        $uri = "http://${detectedIp}:${BridgePort}${path}"
        try {
            $resp = Invoke-WebRequest -Uri $uri -Headers $headers -TimeoutSec 5 -UseBasicParsing
            if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
                Write-Host "[OK]   红米无线桥连通成功: $uri (HTTP $($resp.StatusCode))" -ForegroundColor Green
                $probeOk = $true
                break
            }
        } catch {
            Write-Host "[INFO] 尝试 $uri 未通过: $($_.Exception.Message)" -ForegroundColor Gray
        }
    }
    if (-not $probeOk) {
        Write-Host "[FAIL] 红米无线桥健康探测未通过，请检查手机端服务监听地址、端口 $BridgePort 与 Bearer Token 是否一致。" -ForegroundColor Red
        exit 1
    }
}

Write-Host ""
Write-Host "=== 完成 ===" -ForegroundColor Blue
exit 0
