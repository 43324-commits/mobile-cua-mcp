# mobile-cua-mcp

**Zero-dependency Node.js device broker and dual-role taint-isolated MCP server for multi-agent Android and iOS control.**  
Android + iPhone 双端统一多 Agent 控机基础设施（Node 22+ 零 npm 依赖 + Python `pymobiledevice3` iOS 守护进程）。

> **Runtime:** Node.js `>= 22` ESM (0 npm deps) + Python 3 (`pymobiledevice3` for iOS) | **License:** [MIT](./LICENSE) | **Tests:** Node 40 + Python 6

---

## English Overview

### Topology

- `127.0.0.1:19860`: Single-instance Device Broker (`node ./bin/broker.mjs`) serializing access across all MCP clients.
- `127.0.0.1:18899`: Single-instance iOS CoreDevice/RSD daemon (`python ./python/ios_bridge.py`).
- `MOBILE_CUA_GATE_WEBHOOK_URL` (optional, loopback-only): Approval webhook callback (`POST /api/mobile/gate-event`) for external MCP hosts / Decision Gates.

### Core Security Invariants

- **Dual-Role Taint Isolation**: Physically separates `--role=control` (`untrusted: false`, 4 tools) from `--role=perception` (`untrusted: true`, 1 tool). Raw screenshots and UI XML never cross the MCP boundary.
- **Multi-Client Lease Queue**: Strictly serializes device mutations with monotonically increasing `fencingToken` values; cross-client observations return `DEVICE_BUSY` during active control leases.
- **Fail-Closed & Review-Gate**: Unknown lockscreen/foreground state degrades to `OBSERVE_ONLY`; blocked apps fail closed; sensitive actions require 9-field Decision Gate approval bound to the live `frameFingerprint`.

### Quick Verification

```bash
node ./bin/doctor.mjs
npm test
# Optional real-device read-only smoke test:
node ./bin/smoke.mjs --all --rounds 10
```

---

## 中文说明 / 端口与安全不变量

### 端口与拓扑
- `127.0.0.1:19860`：唯一单实例 Device Broker（`node ./bin/broker.mjs`）
- `127.0.0.1:18899`：唯一 iOS CoreDevice/RSD 守护进程（`python ./python/ios_bridge.py`）
- `MOBILE_CUA_GATE_WEBHOOK_URL`（可选，仅 loopback）：外部 MCP Host / Decision Gate 审批事件回调地址（`POST /api/mobile/gate-event`）

### 核心安全不变量
- **双角色污点隔离**：`--role=control`（`untrusted: false`，4 工具）与 `--role=perception`（`untrusted: true`，1 工具）物理分离，原始截图与 UI XML 永不跨 MCP 边界输出。
- **多客户端租约排队（Lease Queue）**：同一设备严格串行并颁发单调递增 `fencingToken`，跨端 `mobile_observe` 在控制租约期间返回 `DEVICE_BUSY`。
- **Fail-Closed 与 Review-Gate**：未知锁屏态/前台自动降级为 `OBSERVE_ONLY`；黑名单应用硬拒绝；敏感操作经 Decision Gate 9 字段强绑定审批。

### 快速验证与启动
1. **环境与守卫体检**：`node ./bin/doctor.mjs`
2. **双端并行真机只读冒烟（10 轮）**：`node ./bin/smoke.mjs --all --rounds 10`
3. **运行全套自动化单测**：`npm test`（等价于 `node --test test/*.test.mjs`）
4. **启动 iOS 守护进程（插上 iPhone 后）**：
   ```powershell
   # 可选：通过 MOBILE_CUA_PYTHON 指定安装 pymobiledevice3 的 Python 解释器
   python .\python\ios_bridge.py
   ```
5. **启动单实例 Device Broker**：
   ```powershell
   # 可选：通过 MOBILE_CUA_NODE 指定 Node 可执行文件路径
   node .\bin\broker.mjs
   ```
6. **接入 MCP 客户端（严禁直接碰 USB，所有 Agent 经 stdio proxy 共享 Broker）**：
   - 控制面（`untrusted: false`，4 工具）：`node ./bin/mcp-stdio.mjs --role=control --owner=<agent>`
   - 感知面（`untrusted: true`，1 工具）：`node ./bin/mcp-stdio.mjs --role=perception --owner=<agent>`
   - 外部 MCP Host / Decision Gate 可通过环境变量 `MOBILE_CUA_GATE_WEBHOOK_URL` 接收 `gate_created` 通知。

## 文档与许可
- 运维与无线部署手册：[docs/phase-m4-wireless-runbook.md](./docs/phase-m4-wireless-runbook.md)
- Agent 操作规范：[docs/mobile-operator.SKILL.md](./docs/mobile-operator.SKILL.md)
- 贡献与安全：[CONTRIBUTING.md](./CONTRIBUTING.md) | [SECURITY.md](./SECURITY.md) | [CHANGELOG.md](./CHANGELOG.md)
- 开源许可：[MIT License](./LICENSE)
