import asyncio
import io
import os
import sys
import time
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

import ios_bridge  # noqa: E402


def _make_png_bytes(width: int, height: int, color=(40, 120, 200)) -> bytes:
    if ios_bridge.HAS_PIL and ios_bridge.Image is not None:
        buf = io.BytesIO()
        img = ios_bridge.Image.new("RGB", (width, height), color=color)
        img.save(buf, format="PNG")
        return buf.getvalue()
    # Minimal synthetic IHDR fallback if Pillow is absent
    return (
        b"\x89PNG\r\n\x1a\n"
        + b"\x00\x00\x00\x0dIHDR"
        + width.to_bytes(4, "big")
        + height.to_bytes(4, "big")
        + b"\x08\x02\x00\x00\x00"
        + b"\x00\x00\x00\x00"
    )


class _DummyService:
    def __init__(self, rsd):
        self.rsd = rsd
        self.entered = False
        self.exited = False
        self.frames = []
        self.taps = []

    async def __aenter__(self):
        self.entered = True
        return self

    async def __aexit__(self, exc_type, exc, tb):
        self.exited = True

    async def active_display_unique_id(self):
        return "main-display"

    async def capture_screenshot(self, display_unique_id=None):
        if self.frames:
            img = self.frames.pop(0) if len(self.frames) > 1 else self.frames[0]
            return {"image": img}
        return {"image": _make_png_bytes(1170, 2532)}

    async def tap(self, x, y, hold_s, target):
        self.taps.append((x, y, hold_s, target))


class _DummyRsd:
    def __init__(self, label):
        self.label = label
        self.closed = False

    async def close(self):
        self.closed = True


class IosBridgeM4Tests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        ios_bridge.stop_keepalive()
        await ios_bridge.reset_conn()
        ios_bridge.state["lock"] = asyncio.Lock()
        ios_bridge.state["last_fencing_token"] = 0
        ios_bridge.state["stopped"] = False
        ios_bridge.state["keepalive_pulses"] = 0
        ios_bridge.state["last_dims"] = (0, 0)
        ios_bridge.state["last_pixel_dims"] = (0, 0)
        ios_bridge.state["last_scale"] = 1.0
        ios_bridge.BROKER_TOKEN = "test-ios-token-m4"

    async def asyncTearDown(self):
        ios_bridge.stop_keepalive()
        await ios_bridge.reset_conn()

    async def test_usb_first_then_wifi_remotepairing_fallback_and_reconnect(self):
        attempts = []
        created_tunnels = []

        class FakeUserspaceRsdTunnel:
            def __init__(self, serial=None, autopair=True, remotepairing=False,
                         remotepairing_fallback=False, remotepairing_address=None):
                self.mode = "wifi" if remotepairing else "usb"
                self.remotepairing_address = remotepairing_address
                self.closed = False
                attempts.append((self.mode, remotepairing_address))
                created_tunnels.append(self)

            async def aopen(self):
                if self.mode == "usb":
                    raise RuntimeError("USB device unplugged")
                return _DummyRsd("wifi-rsd")

            async def aclose(self):
                self.closed = True

        fake_mod = types.SimpleNamespace(UserspaceRsdTunnel=FakeUserspaceRsdTunnel)

        with mock.patch.dict(
            os.environ,
            {
                "MOBILE_CUA_IOS_TRANSPORT": "auto",
                "MOBILE_CUA_IOS_WIFI_HOST": "192.168.137.42",
                "MOBILE_CUA_IOS_WIFI_PORT": "49152",
            },
            clear=False,
        ), mock.patch.object(ios_bridge, "HAS_PMD3", True), \
            mock.patch.object(ios_bridge, "userspace_tunnel", fake_mod), \
            mock.patch.object(ios_bridge, "ScreenCaptureService", _DummyService), \
            mock.patch.object(ios_bridge, "IndigoHIDService", _DummyService), \
            mock.patch.object(ios_bridge, "AppServiceService", _DummyService), \
            mock.patch.object(ios_bridge, "PasteboardService", _DummyService):

            await ios_bridge.ensure_connected()
            self.assertEqual(ios_bridge.state["transport_mode"], "wifi")
            self.assertEqual(
                attempts,
                [("usb", None), ("wifi", ("192.168.137.42", 49152))],
            )
            self.assertTrue(created_tunnels[0].closed)
            self.assertFalse(created_tunnels[1].closed)

            # Simulate mid-flight disconnect + retry reconnect
            called = {"n": 0}

            async def flaky_op():
                called["n"] += 1
                if called["n"] == 1:
                    raise RuntimeError("broken pipe")
                return "ok-after-reconnect"

            res = await ios_bridge.with_retry(flaky_op)
            self.assertEqual(res, "ok-after-reconnect")
            self.assertEqual(ios_bridge.state["transport_mode"], "wifi")
            self.assertTrue(created_tunnels[1].closed)

    async def test_usb_preferred_when_available(self):
        attempts = []

        class FakeUsbOkTunnel:
            def __init__(self, serial=None, autopair=True, remotepairing=False,
                         remotepairing_fallback=False, remotepairing_address=None):
                self.mode = "wifi" if remotepairing else "usb"
                attempts.append(self.mode)

            async def aopen(self):
                return _DummyRsd("usb-rsd")

            async def aclose(self):
                pass

        fake_mod = types.SimpleNamespace(UserspaceRsdTunnel=FakeUsbOkTunnel)
        with mock.patch.dict(os.environ, {"MOBILE_CUA_IOS_TRANSPORT": "auto"}, clear=False), \
            mock.patch.object(ios_bridge, "HAS_PMD3", True), \
            mock.patch.object(ios_bridge, "userspace_tunnel", fake_mod), \
            mock.patch.object(ios_bridge, "ScreenCaptureService", _DummyService), \
            mock.patch.object(ios_bridge, "IndigoHIDService", _DummyService), \
            mock.patch.object(ios_bridge, "AppServiceService", _DummyService), \
            mock.patch.object(ios_bridge, "PasteboardService", _DummyService):
            await ios_bridge.ensure_connected()
            self.assertEqual(ios_bridge.state["transport_mode"], "usb")
            self.assertEqual(attempts, ["usb"])

    async def test_logical_point_scaling_in_memory_zero_disk_writes(self):
        self.assertEqual(ios_bridge.infer_scale_factor(1170, 2532, env_scale=""), 3.0)
        self.assertEqual(ios_bridge.infer_scale_factor(828, 1792, env_scale=""), 2.0)
        self.assertEqual(ios_bridge.infer_scale_factor(1170, 2532, env_scale="2"), 2.0)

        raw_png = _make_png_bytes(1170, 2532)
        out_png, lw, lh, pw, ph, scale = ios_bridge.scale_png_to_logical_points(raw_png, scale_factor=3.0)
        self.assertEqual((pw, ph), (1170, 2532))
        if ios_bridge.HAS_PIL:
            self.assertEqual((lw, lh), (390, 844))
            self.assertEqual(scale, 3.0)
            out_w, out_h = ios_bridge._parse_png_dims(out_png)
            self.assertEqual((out_w, out_h), (390, 844))
        else:
            self.assertEqual((lw, lh), (1170, 2532))
            self.assertEqual(scale, 1.0)

    async def test_keepalive_pulses_ttl_expiry_and_stop(self):
        hid = _DummyService(_DummyRsd("usb"))
        ios_bridge.state["rsd"] = hid.rsd
        ios_bridge.state["hid"] = hid

        ios_bridge.arm_keepalive(ttl_sec=0.14, interval_sec=0.05)
        await asyncio.sleep(0.22)
        pulses_after_ttl = ios_bridge.state["keepalive_pulses"]
        self.assertGreaterEqual(pulses_after_ttl, 1)
        self.assertGreaterEqual(len(hid.taps), 1)
        self.assertIsNone(ios_bridge.state["keepalive_task"])

        # Re-arm and stop immediately via /v1/stop
        ios_bridge.arm_keepalive(ttl_sec=5.0, interval_sec=0.05)
        resp = await ios_bridge.v1_stop(x_broker_token="test-ios-token-m4")
        self.assertEqual(resp["code"], "STOP_REQUESTED")
        self.assertTrue(ios_bridge.state["stopped"])
        self.assertIsNone(ios_bridge.state["keepalive_task"])
        count_at_stop = ios_bridge.state["keepalive_pulses"]
        await asyncio.sleep(0.12)
        self.assertEqual(ios_bridge.state["keepalive_pulses"], count_at_stop)

    async def test_wait_for_stable_frame_converges_and_bounds_timeout(self):
        sc = _DummyService(_DummyRsd("usb"))
        f1 = _make_png_bytes(120, 240, color=(10, 10, 10))
        f2 = _make_png_bytes(120, 240, color=(200, 200, 200))
        sc.frames = [f1, f2, f2]

        settled, elapsed_ms = await ios_bridge.wait_for_stable_frame(
            sc, "main-display", settle_ms=10, max_wait_ms=400, poll_ms=15
        )
        self.assertTrue(settled)
        self.assertLess(elapsed_ms, 350)

        # Non-converging changing frames must stop at max_wait_ms
        sc_busy = _DummyService(_DummyRsd("usb"))
        sc_busy.frames = [_make_png_bytes(80, 160, color=(i * 17 % 255, i * 31 % 255, 50)) for i in range(20)]
        t0 = time.monotonic()
        settled2, _ = await ios_bridge.wait_for_stable_frame(
            sc_busy, "main-display", settle_ms=10, max_wait_ms=90, poll_ms=20
        )
        self.assertFalse(settled2)
        self.assertLess(time.monotonic() - t0, 0.35)

    async def test_tap_and_screenshot_endpoints_with_fencing(self):
        sc = _DummyService(_DummyRsd("wifi"))
        same = _make_png_bytes(1170, 2532, color=(30, 60, 90))
        sc.frames = [same, same, same]
        hid = _DummyService(_DummyRsd("wifi"))

        ios_bridge.state.update(
            rsd=sc.rsd,
            sc=sc,
            hid=hid,
            display_uid="main-display",
            transport_mode="wifi",
            stopped=False,
        )

        with mock.patch.object(ios_bridge, "HAS_PMD3", True), \
            mock.patch.object(ios_bridge, "userspace_tunnel", object()):
            resp = await ios_bridge.v1_screenshot(logical=True, x_broker_token="test-ios-token-m4")
            self.assertEqual(resp.headers.get("X-Transport-Mode"), "wifi")
            if ios_bridge.HAS_PIL:
                self.assertEqual(resp.headers.get("X-Logical-Width"), "390")
                self.assertEqual(resp.headers.get("X-Logical-Height"), "844")
                self.assertEqual(resp.headers.get("X-Pixel-Width"), "1170")

            tap_res = await ios_bridge.v1_tap(
                ios_bridge.TapReq(x=0.5, y=0.5, holdMs=50, waitStable=True, settleMs=10),
                x_broker_token="test-ios-token-m4",
                x_lease_id="lease_1",
                x_fencing_token="5",
            )
            self.assertTrue(tap_res["ok"])
            self.assertTrue(tap_res["settled"])
            self.assertEqual(len(hid.taps), 1)

            # Stale fencingToken must be rejected with 409
            with self.assertRaises(ios_bridge.HTTPException) as ctx:
                await ios_bridge.v1_tap(
                    ios_bridge.TapReq(x=0.5, y=0.5, holdMs=50, waitStable=False),
                    x_broker_token="test-ios-token-m4",
                    x_lease_id="lease_1",
                    x_fencing_token="4",
                )
            self.assertEqual(ctx.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
