# mobile-cua-mcp Phase M4 无线远控、多端接入与运维部署手册

本手册面向 `mobile-cua-mcp`（Node 24 ESM 零依赖 Broker + Python `pymobiledevice3` iOS 守护进程），覆盖 Phase M4 的全部无线远控与多端接入场景：
- **M4.1**：红米（HyperOS）4G/5G 免 USB 远控（Tailscale 私网 + 手机桥接 APK + 自动降级与回插恢复）
- **备机灾备**：本地电脑关机时，在远端备机 `<tailscale-host>`（如 `backup-host.example.com`）仅通过 Tailscale 私网镜像部署 Broker
- **M4.2**：iPhone（iOS 27）免插线无线 CoreDevice/RSD（家庭 Wi-Fi 与校园网 Windows 移动热点切换）
- **M4.3**：Gemini CLI 无损接入与多 Agent 并发租约验收

> **安全红线**：严禁在仓库文件、配置模板或终端日志中写入任何明文 Token、密码或真实公网/私网 IP。本文所有备机与手机 Tailscale 私网地址均使用占位符 `100.x.y.z`，远端备机统一使用占位主机名 `backup-host.example.com`。

---

## 1. 总体架构与核心不变量

### 1.1 多端单 Broker 拓扑

```text
  MCP Host / Decision Gate / Claude / Codex / Antigravity / Gemini CLI
        │                           │
        │ (--role=control)          │ (--role=perception)
        ▼                           ▼
   bin/mcp-stdio.mjs           bin/mcp-stdio.mjs     (薄代理，绝不直接碰 USB / 隧道)
        └──────────────┬────────────┘
                       │ HTTP + X-Broker-Token + X-Owner-Id (仅 127.0.0.1:19860)
                       ▼
        ┌──────────────────────────────────────┐
        │   Single Device Broker (19860)       │
        │   - 双角色污点隔离 (control/percept)  │
        │   - 按设备独占租约 + 单调 fencingToken│
        │   - Policy / 9字段 Review-Gate 引擎  │
        └──────────┬──────────────────┬────────┘
                   │                  │
        (Redmi 独立队列)       (iPhone 独立队列)
                   │                  │
      ┌────────────┴───────────┐      ▼
      │ USB ADB (优先,AUTONOMOUS)│  python/ios_bridge.py (127.0.0.1:18899)
      │ Tailscale 桥 (SUPERVISED)│      │
      └────────────┬───────────┘      ▼
                   ▼            USB / 家庭Wi-Fi / Win移动热点 RSD
             Redmi (HyperOS)          iPhone (iOS 27)
```

### 1.2 不可破坏的四项安全不变量

1. **双角色污点隔离（Taint Isolation）**：
   - `mobile_control`（`untrusted: false`）：仅暴露 `mobile_devices`、`mobile_action`、`mobile_status`、`mobile_stop`（4 工具），不可调用 `mobile_observe`。
   - `mobile_perception`（`untrusted: true`）：仅暴露 `mobile_observe`（1 工具），不可调用 `mobile_action` 等写操作。
   - 服务端在 `lib/transport/http.mjs` 依据 `X-Broker-Token` 强制判定角色，忽略非 admin 客户端伪造的 `X-Mcp-Role` 头。
   - 原始 PNG 截图与 UI XML 树永不跨 MCP 边界输出，只返回不透明 `frameRef`、`displayEpoch` 与归一化坐标 `[0.0, 1.0]`。

2. **按设备租约互斥与防窥屏（Lease & Fencing）**：
   - 同一设备由 `createDeviceScheduler` 严格串行排队，进入执行后由 `createLeaseManager` 颁发独占租约（TTL 15s、心跳 3s）与严格单调递增的 `fencingToken`（`t2 > t1`）。
   - 当某端（如 `codex`）持有设备控制租约执行中，另一端（如 `gemini-perception`）调用 `mobile_observe` 将被 Broker 以 `DEVICE_BUSY` 拒绝，防止跨端窥屏；租约释放后即可恢复观察。
   - 红米与 iPhone 拥有独立调度队列，双机可真并行运行互不阻塞。

3. **Fail-Closed 与 Review-Gate（9 字段强绑定）**：
   - `config/policy.json` 定义的银行、支付、密码管理器、验证码及敏感 Activity 黑名单（`APP_DENIED`）为硬拒绝，审批也不可越过。
   - 锁屏态未知（`guardLockState !== AVAILABLE`）或前台应用未知（`guardForegroundApp !== AVAILABLE`）时自动降级为 `OBSERVE_ONLY`，禁止一切控制写入。
   - `SUPERVISED` 模式、非白名单前台或剪贴板写入（`clipboard_from_file`）必须生成 Decision Gate（`/gates`），等待审批期间自动释放设备租约不阻塞其他操作；恢复执行时严格校验 `ownerId`、`deviceId`、`jobId`、`planDigest`、`policyVersion`、`expectedApp`、`displayEpoch`、`frameFingerprint` 与一次性消费/TTL。

4. **物理人机优先（Human Override）与零明文剪贴板**：
   - `AUTONOMOUS` 模式下检测到物理触屏输入立即触发 `HUMAN_OVERRIDE`，吊销租约、递增 `fencingToken` 并中止驱动动作，需显式解除后才可恢复。
   - 禁止通过提示词或 `adb input text` 传递密钥/私密文本；剪贴板仅允许经 admin 注册的单次 `fileRef` 走 `clipboard_from_file`。

---

## 2. M4.1 红米（HyperOS）4G/5G 免 USB 远控

### 2.1 手机端桥接 APK 选型

| 优先级 | 方案 | 核心能力 | 适用说明 |
|---|---|---|---|
| **首选** | **`android-phone-bridge`** | 无障碍 UI 树、手势/点击/滑动、截屏、前台包名与锁屏状态查询、HTTP Bearer Token 鉴权 | 轻量、协议直接对齐 M4 Android 路由桥接接口，适合长期挂 Tailscale 后台运行 |
| **备选** | **`Mobilerun Portal`** | 无障碍树 + 动作执行 HTTP 服务 | 当特定 HyperOS 版本与首选 APK 存在无障碍兼容性问题时作为备用通道 |

> 严禁使用无鉴权或将 ADB TCP 5555 直接暴露在局域网/公网的方案。

### 2.2 HyperOS 4 项必开权限清单

红米 HyperOS 后台回收极严，以下 4 项缺一不可（**桥接 APK 与 Tailscale 客户端均需按此配置**）：

1. **无障碍服务（仅桥接 APK）**
   - 路径：`设置` → `更多设置` → `无障碍` → `已下载的应用` → 开启桥接 APK 无障碍服务。
   - 若 HyperOS 弹出「受限制的设置」拦截：先进入 `应用信息` → 右上角 `⋮` → `允许受限制的设置`，验证锁屏密码后再返回开启无障碍。
   - 建议关闭「无障碍快捷按钮」误触开关，避免意外关闭服务。
2. **自启动权限（桥接 APK + Tailscale）**
   - 路径：`设置` → `应用设置` → `权限管理` → `自启动管理` → 勾选桥接 APK 与 Tailscale。
3. **省电策略设为无限制（桥接 APK + Tailscale）**
   - 路径：长按应用图标 → `应用信息` → `省电策略` → 选择 **`无限制`**。
   - 同时检查 `安全中心` → `电池` → 右上角设置，确保**关闭**「锁屏后自动断开移动数据」与「锁屏后自动清理内存」。
4. **最近任务加锁（桥接 APK + Tailscale）**
   - 打开桥接 APK 与 Tailscale 后切至多任务视图，长按两张应用卡片并点击 **「锁定（小锁图标）」**，防止一键清理或 HyperOS 墓碑机制杀掉常驻进程。

### 2.3 Tailscale 私网与 Bearer Token 鉴权

1. **组网**：红米手机与本地控制机登录同一 Tailnet，确认手机获得稳定的 Tailscale 私网地址（本文记为 `100.x.y.z`）。
2. **仅监听私网 + 开启鉴权**：
   - 在桥接 APK 中开启 Bearer Token 鉴权，填入高强度随机 Token（≥ 32 字节十六进制），端口仅监听 Tailscale 网卡或由系统防火墙/Tailscale ACL 限制仅允许受控主机访问。
   - 在 Tailscale 管理后台 ACL 中仅放行本机与备机访问红米桥接端口。
3. **本机路由配置（严禁提交至仓库）**：
   - 优先使用配套引导脚本生成本地配置（如模块 A 提供的 `scripts/setup-redmi-m4.ps1`），或在本地忽略文件 `config/devices.local.json` 中配置红米双通道（USB ADB 优先，Tailscale HTTP 桥作为无线备路），Token 经环境变量或受保护本地文件加载，不写入 `config/devices.example.json`。

### 2.4 自动降级（`SUPERVISED`）与插回 USB 恢复（`AUTONOMOUS`）

| 当前链路 | `guardForegroundApp` | `guardLockState` | `guardHumanInput` | Broker 判定模式 | 单批上限与审批规则 |
|---|---|---|---|---|---|
| **USB ADB（插线）** | `AVAILABLE` | `AVAILABLE` | `AVAILABLE`（硬件 `/dev/input/event*`） | **`AUTONOMOUS`** | 白名单应用内免审批，单批最多 12 步；物理触屏立即 `HUMAN_OVERRIDE` |
| **Tailscale 无线桥（拔线/4G/5G）** | `AVAILABLE` | `AVAILABLE` | `UNAVAILABLE`（无硬件触屏事件流） | **`SUPERVISED`** | 自动降级：单批最多 6 步，且每次动作强制触发 Decision Gate（`/gates`）审批 |
| **桥接异常/锁屏未知** | `UNVERIFIED` 或任意守卫缺失 | `UNVERIFIED` | `UNAVAILABLE` | **`OBSERVE_ONLY`** | Fail-Closed：拒绝一切控制写入，仅允许受控诊断 |

- **回插恢复**：将红米重新插入 USB 线并确认 `adb devices` 在线后，路由层优先选中 USB ADB；重新探测 `mobile_devices({ refresh: true })` 验证 `guardHumanInput === AVAILABLE` 后自动恢复 `AUTONOMOUS`，无需重启 MCP 客户端。

---

## 3. 电脑关机场景：远端备机（`backup-host.example.com`）镜像部署

当本地 Windows 主力机关机或休眠时，可在远端备机 `backup-host.example.com` 镜像部署只承载红米无线远控的 Device Broker（注：iPhone RSD 依赖近场 USB/热点链路，不由远端备机承载）。

### 3.1 安全红线（必守）

1. **严禁监听 `0.0.0.0` 或暴露公网端口**：`lib/transport/http.mjs` 强制要求 Broker 仅绑定 loopback（`127.0.0.1:19860`）。
2. **仅通过 Tailscale 私网接入**：
   - **推荐方式 A（零改代码，最安全）**：备机 Broker 保持仅监听 `127.0.0.1:19860`，由同一台备机上的常驻 Agent 直接本地访问，或由外部工作站通过 SSH 隧道映射到本地 loopback：
     ```bash
     ssh -N -L 127.0.0.1:19860:127.0.0.1:19860 <user>@backup-host.example.com
     ```
   - **方式 B（仅限 Tailnet 内部私网反代）**：如需从 Tailnet 内其他节点直连，仅允许使用反代或 `tailscale serve` 将备机 Tailscale 私网地址 `100.x.y.z:19860` 转发至 `127.0.0.1:19860`，且必须保留 `X-Broker-Token` 端到端校验并配合下方 `tailscale0` 防火墙白名单。
3. **主备单活**：本地主机开机恢复控制前，先在备机停止 Broker（`sudo systemctl stop mobile-cua-broker`），避免双 Broker 绕过单实例租约同时操作同一台红米。

### 3.2 备机部署步骤

```bash
# 1. 登录远端备机并确认 Node >= 22 与 Tailscale 私网在线
ssh <user>@backup-host.example.com
node -v
tailscale status   # 确认备机与红米均在 Tailnet 中（占位 100.x.y.z）

# 2. 部署代码目录（同步仓库时排除本地 runtime/ 与 config/devices.local.json）
sudo mkdir -p /opt/mobile-cua-mcp /etc/mobile-cua
sudo chown -R mobile-cua:mobile-cua /opt/mobile-cua-mcp

# 3. 创建备机专用环境变量（权限 0600，仅放红米桥接 Token 等必要项，严禁入库）
sudo install -m 0600 -o mobile-cua -g mobile-cua /dev/null /etc/mobile-cua/broker.env
# 编辑 /etc/mobile-cua/broker.env 写入：
#   MOBILE_CUA_BROKER_PORT=19860
#   MOBILE_CUA_ANDROID_BRIDGE_TOKEN=<your-strong-random-token>

# 4. 在 /opt/mobile-cua-mcp/config/devices.local.json 仅声明 android 无线设备（移除本地 iphone；可按需自定义别名如 redmi / pixel），并在 bridge.url 中填写 http://100.x.y.z:<bridge-port>
# 5. 首次启动会自动生成 /opt/mobile-cua-mcp/runtime/broker-tokens.json（权限 0600）
```

### 3.3 `systemd` 服务模板

将以下内容保存为 `/etc/systemd/system/mobile-cua-broker.service`：

```ini
[Unit]
Description=mobile-cua-mcp Device Broker (Backup Node - Android Tailscale Only)
After=network-online.target tailscaled.service
Wants=network-online.target tailscaled.service

[Service]
Type=simple
User=mobile-cua
Group=mobile-cua
WorkingDirectory=/opt/mobile-cua-mcp
EnvironmentFile=/etc/mobile-cua/broker.env
ExecStart=/usr/bin/node /opt/mobile-cua-mcp/bin/broker.mjs
Restart=on-failure
RestartSec=3

# 最小权限与运行期加固
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/mobile-cua-mcp/runtime
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
UMask=0077

StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

启用并检查状态：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mobile-cua-broker
sudo systemctl status mobile-cua-broker --no-pager
curl -fsS http://127.0.0.1:19860/v1/health
```

### 3.4 防火墙仅放行 `tailscale0` 红线

**使用 UFW（Ubuntu/Debian）**：

```bash
# 显式拒绝所有非 tailscale0 网卡访问 19860（防止误绑公网网卡暴露）
sudo ufw deny in on eth0 to any port 19860 proto tcp
# 若确需 Tailnet 内部经反代访问 19860，仅允许 tailscale0 接口且限定 Tailscale CGNAT 网段
sudo ufw allow in on tailscale0 from 100.64.0.0/10 to any port 19860 proto tcp
sudo ufw status numbered
```

**验证无公网监听**：

```bash
ss -tlnp | grep 19860
# 预期仅看到 127.0.0.1:19860（或受限反代的 100.x.y.z:19860），严禁出现 0.0.0.0:19860 或 [::]:19860
```

---

## 4. M4.2 iPhone（iOS 27）免插线无线 RSD

### 4.1 前置与首次 USB 配对

1. 确认 `pymobiledevice3` 运行时存在（可通过环境变量 `MOBILE_CUA_PYTHON` 指定路径）：
   ```powershell
   python -c "import pymobiledevice3; print('ok')"
   ```
2. **首次必须 USB 配对**：
   - 用数据线连接 iPhone 与 Windows 主机，在 iPhone 上点击「信任此电脑」并输入密码。
   - 确认 iPhone 已开启 `设置` → `隐私与安全性` → `开发者模式`。
   - 启动 `scripts\start-ios-bridge.cmd`，验证 `GET http://127.0.0.1:18899/v1/health` 返回 `{"ok": true}` 后再拔线切换无线模式。
   - **不要删除本机配对缓存**，无线 CoreDevice/RSD 依赖首次 USB 建立的信任配对记录。

### 4.2 家庭 Wi-Fi 与学校 Windows 移动热点切换

| 网络环境 | 连接方式 | 关键排查点 |
|---|---|---|
| **家里 Wi-Fi** | PC 与 iPhone 连同一路由器 SSID | 路由器需关闭「AP 隔离 / 客户端隔离」，允许局域网 mDNS/Bonjour（UDP 5353）与高端口 TCP/QUIC 互通 |
| **学校 / 公共 Wi-Fi** | **开启 Windows 移动热点**，iPhone 直连该热点 | 校园网普遍开启 AP 隔离并屏蔽 mDNS，直连校园 Wi-Fi 会导致 RSD 找不到设备；开启 Windows `设置` → `网络和 Internet` → `移动热点`（优先 5GHz），让 iPhone 加入 PC 热点即可绕开校园网 AP 隔离 |

切换热点后若原有隧道断开：
1. `python/ios_bridge.py` 会在下一次请求时通过 `with_retry` 自动重置并尝试重建 RSD 会话。
2. 如热点网卡地址变化导致长时间重连失败，重启 `scripts\start-ios-bridge.cmd`，无需重启 Broker。

### 4.3 逻辑点缩放对齐与坐标规范

- **统一归一化坐标**：所有 MCP `tap` / `drag` 均传归一化坐标 `[0.0, 1.0]`，屏蔽不同机型 Retina 物理像素（如 3x 屏 `1179×2556`）与逻辑点（`393×852`）的缩放倍率差异。
- **`displayEpoch` 强绑定**：iPhone 横竖屏切换或分辨率变更会使 `displayEpoch` 递增，旧 `frameRef` 自动失效并返回 `STALE_FRAME`；此时必须重新调用 `mobile_observe` 获取新帧，严禁沿用旧坐标盲点。
- **避让安全区**：避免点击顶部 6%（灵动岛 / 状态栏 / 通知横幅）与底部 4%（Home Indicator 手势条），防止误触发系统级切换。

### 4.4 防息屏保活与锁屏处理

- 长时间自动化任务期间，建议将 iPhone 置于充电/MagSafe 支架并临时调长 `显示与亮度` → `自动锁定` 时长。
- 一旦息屏锁屏，`ios_bridge.py` 捕获 CoreDevice 锁屏错误 `10002` 并返回 HTTP `423 DEVICE_LOCKED`。按安全不变量，系统**严禁自动解锁**，需人工解锁后继续执行。
- 无线链路下无物理触摸拦截通道（`guardHumanInput !== AVAILABLE`），与红米无线模式一致自动运行在受控审批或只读守卫下，绝不绕过安全策略。

---

## 5. M4.3 Gemini CLI 接入与多端协同

### 5.1 安装与登录 Gemini CLI

```powershell
# 1. 全局安装官方 Gemini CLI
npm install -g @google/gemini-cli

# 2. 启动并按提示登录 Google 账号（已有 ~/.gemini/settings.json 的 security.auth 会保留）
gemini
```

### 5.2 无损写入 MCP 配置

本仓库提供零依赖配置脚本 `scripts/configure-gemini-cli.mjs`：
- 优先使用环境变量 `MOBILE_CUA_NODE` 指定的 Node 可执行文件（未设置或不存在时自动回退当前 `process.execPath`）。
- 仅无损合并 `mcpServers.mobile_control`（`--owner=gemini`）与 `mcpServers.mobile_perception`（`--owner=gemini-perception`），严格保留用户已有 `security.auth` 及其他自定义键。
- 强制校验 `--broker` 必须为 loopback 地址（默认 `http://127.0.0.1:19860`）。

```powershell
# 第一步：安全预览（默认 dry-run，不改动 ~/.gemini/settings.json）
node scripts/configure-gemini-cli.mjs --dry-run

# 第二步：确认预览无误后落盘（自动先生成时间戳 .bak 备份再写入）
node scripts/configure-gemini-cli.mjs --apply
```

### 5.3 客户端内验证

1. 确保单实例 Broker 已运行：`Invoke-RestMethod http://127.0.0.1:19860/v1/health`。
2. 启动 `gemini`，输入 `/mcp`，确认同时加载：
   - `mobile_control`（4 工具：`mobile_devices`, `mobile_action`, `mobile_status`, `mobile_stop`）
   - `mobile_perception`（1 工具：`mobile_observe`）
3. 并发压测验证：
   ```powershell
   node --test test/m4-concurrency.test.mjs
   ```

---

## 6. 分阶段验收对照表（M4.1 / M4.2 / M4.3）

| 阶段 | 验收项 | 预期结果 | 可直接执行的验证命令 |
|---|---|---|---|
| **基础环境** | 本地工具链与单实例 Broker 体检 | 退出码 `0`；Node `>=24`；Broker `/v1/health` 返回 `ok: true` | `node bin/doctor.mjs` 与 `Invoke-RestMethod http://127.0.0.1:19860/v1/health` |
| **M4.1 红米无线** | Android 双通道路由单测（USB 优先 / Tailscale 降级 `SUPERVISED` / 回插恢复） | 全部用例通过，退出码 `0` | `node --test test/android-router.test.mjs` |
| **M4.1 Android 真机** | 拔掉 USB 后通过 Tailscale 4G/5G 探活与只读冒烟 | `android` 在线且 `controlMode === SUPERVISED`；插回 USB 恢复 `AUTONOMOUS` | `node bin/doctor.mjs` 与 `node bin/smoke.mjs --all --rounds 5` |
| **M4.1 远端备机** | `backup-host.example.com` 仅 loopback/Tailscale 监听与健康检查 | `systemd` active，`ss` 无 `0.0.0.0:19860`，`/v1/health` 返回 `ok: true` | `ssh <user>@backup-host.example.com "systemctl is-active mobile-cua-broker && ss -tlnp | grep 19860 && curl -fsS http://127.0.0.1:19860/v1/health"` |
| **M4.2 iPhone 无线** | iOS Bridge M4 无线/缩放/守卫单测 | 全部用例通过，退出码 `0` | `python -m unittest discover -s test -p "test_ios_bridge_m4.py"` |
| **M4.2 iPhone 真机** | 拔线后（家里 Wi-Fi 或 Windows 移动热点）RSD 探活与只读截图 | `iphone` 在线，PNG 维度有效且零落盘；息屏返回 `DEVICE_LOCKED` | `node bin/doctor.mjs` 与 `node bin/smoke.mjs --all --rounds 5` |
| **M4.3 Gemini 配置** | 安全预览与已有 `security.auth` 无损保留检测 | 退出码 `0`，不修改真实 `~/.gemini/settings.json`，正确检测 `gemini` CLI 状态 | `node scripts/configure-gemini-cli.mjs --dry-run` |
| **M4.3 多端并发** | `gemini` + `codex` 严格排队零抢屏、单调 `fencingToken`、防跨端窥屏 `DEVICE_BUSY`、双角色隔离、配置合并与临时目录备份 | 4 组测试全部 PASS，退出码 `0` | `node --test test/m4-concurrency.test.mjs` |
| **全量回归** | 既有契约、租约、守卫、污点、恢复与 M4 并发全套单测 | 全部 PASS，退出码 `0` | `node --test test/contract.test.mjs test/lease.test.mjs test/guard.test.mjs test/taint.test.mjs test/recovery.test.mjs test/m4-concurrency.test.mjs` |

---

## 7. 常见故障速查与回滚

| 故障现象 | 常见原因 | 处置方式 |
|---|---|---|
| Broker 启动报 `EADDRINUSE` | 已有单实例 Broker 在监听 `127.0.0.1:19860` | 无需重复启动；如需重启，先执行 `scripts\stop-broker.cmd` 再 `scripts\start-broker.cmd` |
| `mobile_observe` 返回 `DEVICE_BUSY` | 另一 Agent 正在持有该设备控制租约 | 正常防窥屏保护；等待对方任务结束租约释放后再调用，切勿强杀进程 |
| 红米切 4G/5G 后无障碍偶发失效 | HyperOS 4 项保活权限未全部开启或卡片未加锁 | 按 2.2 节逐项复查无障碍、自启动、省电无限制、最近任务加锁 |
| 学校 Wi-Fi 下 iPhone 无线 RSD 超时 | 校园网 AP 隔离拦截 mDNS / 局域网直连 | 开启 Windows 移动热点（5GHz），让 iPhone 改连 PC 热点并重启 `scripts\start-ios-bridge.cmd` |
| 需要回滚 `~/.gemini/settings.json` | 误配置或希望恢复修改前状态 | 从 `configure-gemini-cli.mjs --apply` 自动生成的 `settings.json.<timestamp>.bak` 复制覆盖还原 |
