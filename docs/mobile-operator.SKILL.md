---
name: mobile-operator
description: Operating discipline for multi-agent control of Android and iPhone via mobile-cua-mcp. Enforce L0->L1->L2 routing, isolated perception, hard blacklist compliance, and zero plaintext secret leakage.
---

# Mobile Operator Skill (`mobile-cua-mcp`)

## 1. Core Invariants
1. **Single Broker, Dual Device Parallelism**: All agents (MCP Host / Decision Gate, Claude, Codex, Antigravity, Gemini CLI) must go through the loopback Device Broker (`127.0.0.1:19860`) via thin `mcp-stdio.mjs` proxies. Never invoke raw `adb`, `scrcpy`, or `ios_bridge` directly during managed tasks.
2. **Never Leak Screen Text Into Control Context**: Keep `mobile_control` (`untrusted: false`) and `mobile_perception` (`untrusted: true`) strictly separated. Never ask for or transmit raw PNGs, base64 images, OCR dumps, or raw UI XML across MCP boundaries.
3. **Three-Tier Routing Priority**:
   - **L0 First (0.1–1s)**: Prefer `launch` and background system actions over tapping icons.
   - **L1 Second**: Use `tap_selector` / `assert_anchor` via UI tree where `l1UiTree === AVAILABLE`.
   - **L2 Batched (`ui_batch`)**: Group multi-step UI operations (max 6 steps in `SUPERVISED`, max 12 in `AUTONOMOUS`) with `expect: "page_changed"` instead of round-tripping one tap per LLM turn.
4. **Coordinate Hygiene**: Use normalized `[0.0, 1.0]` coordinates bound to `frameRef` and `displayEpoch`. Avoid the top 6% status/notification banner zone and bottom 4% gesture edge unless explicitly approved.
5. **Zero-Context Clipboard**: Never put tokens, links, or private payloads in prompt text or `adb input text`. Use `clipboard_from_file` with an admin-issued single-use `fileRef`.
6. **Respect Gates & Human Override**:
   - Never attempt to bypass `APP_DENIED` (banking/payment/password surfaces), `DEVICE_LOCKED`, or `HUMAN_OVERRIDE`.
   - When `mobile_action` returns `GATE_REQUIRED`, wait for human approval via your MCP Host / Decision Gate `/gates` instead of polling `mobile_status` in a loop.

## 2. Phase M4 Wireless & Multi-Client Notes
1. **Android Tailscale Bridge Auto-Degradation**: When `android` falls back from USB ADB to the 4G/5G Tailscale phone bridge, hardware touchscreen monitoring (`guardHumanInput`) is unavailable and the broker automatically degrades to `SUPERVISED` (max 6 steps per `ui_batch`, explicit Decision Gate approval required). Reconnecting USB restores `AUTONOMOUS` once `guardHumanInput` probes `AVAILABLE`.
2. **iPhone Wireless RSD & Hotspot Fallback**: After initial USB pairing, wireless RSD works over trusted home Wi-Fi; on campus or AP-isolated networks, switch the Windows host to **Mobile Hotspot** so the iPhone connects directly without AP isolation. Re-run `mobile_observe` whenever orientation or `displayEpoch` changes (`STALE_FRAME`), and never assume auto-unlock when `DEVICE_LOCKED` occurs.
3. **Multi-Client Lease Queueing (`127.0.0.1:19860`)**: All peer clients (MCP Host / Decision Gate, Claude, Codex, Antigravity, Gemini CLI) share the single loopback Broker. Concurrent `mobile_action` calls to the same device are strictly serialized with monotonically increasing `fencingToken`, and cross-owner `mobile_observe` is rejected with `DEVICE_BUSY` while another client holds an active control lease. Android and iPhone maintain independent parallel queues.
