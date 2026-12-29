"""
Upgraded loopback-only iOS CoreDevice/RSD daemon for mobile-cua-mcp (Phase M4.2).
- Zero disk writes for screenshots (returns memory-only image/png).
- Single long-lived userspace RSD tunnel via UserspaceRsdTunnel with USB-first + Wi-Fi RemotePairing fallback.
- Logical points screenshot scaling (Pillow in-memory LANCZOS, zero disk writes).
- Lease-scoped keep-awake heartbeat to prevent 30s auto-lock interruption.
- Post-action stable-frame settling on tap/drag to avoid wasted perception turns.
- Per-device asyncio.Lock + Broker token auth + monotonic fencingToken check.
"""

import asyncio
import hashlib
import hmac
import io
import json
import os
import sys
from pathlib import Path
import time
from contextlib import asynccontextmanager
from typing import Any, Dict, Optional, Tuple

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
import uvicorn

from ios_guard import AVAILABLE, UNAVAILABLE, UNVERIFIED, probe_lock_and_foreground

try:
    from PIL import Image
    HAS_PIL = True
except Exception:
    Image = None
    HAS_PIL = False

try:
    from pymobiledevice3.remote import userspace_tunnel
    from pymobiledevice3.remote.core_device.app_service import AppServiceService
    from pymobiledevice3.remote.core_device.hid_service import (
        DIGITIZER_EDGE_BOTTOM,
        DIGITIZER_EDGE_NONE,
        DIGITIZER_TARGET_MAIN_SCREEN,
        IndigoHIDService,
    )
    from pymobiledevice3.remote.core_device.pasteboard_service import PasteboardService
    from pymobiledevice3.remote.core_device.screen_capture_service import ScreenCaptureService
    HAS_PMD3 = True
except Exception:
    userspace_tunnel = None
    AppServiceService = None
    IndigoHIDService = None
    PasteboardService = None
    ScreenCaptureService = None
    DIGITIZER_EDGE_BOTTOM = 1
    DIGITIZER_EDGE_NONE = 0
    DIGITIZER_TARGET_MAIN_SCREEN = 0
    HAS_PMD3 = False

PNG_SIG = b"\x89PNG\r\n\x1a\n"
_SCALE_2X_WIDTHS = {640, 750, 828}
_SCALE_3X_WIDTHS = {1080, 1125, 1170, 1179, 1206, 1242, 1284, 1290, 1320}


def _load_broker_token() -> str:
    env_tok = os.environ.get("MOBILE_CUA_IOS_BRIDGE_TOKEN", "").strip()
    if env_tok:
        return env_tok
    token_file = Path(__file__).resolve().parent.parent / "runtime" / "broker-tokens.json"
    if token_file.exists():
        try:
            data = json.loads(token_file.read_text(encoding="utf-8"))
            tok = str(data.get("iosBridge", "")).strip()
            if tok:
                return tok
        except Exception:
            pass
    return ""


def _parse_png_dims(buf: Any) -> Tuple[int, int]:
    if isinstance(buf, (bytes, bytearray)) and len(buf) >= 24 and buf[:8] == PNG_SIG:
        w = int.from_bytes(buf[16:20], "big")
        h = int.from_bytes(buf[20:24], "big")
        if 0 < w <= 16384 and 0 < h <= 16384:
            return w, h
    return 0, 0


def infer_scale_factor(pixel_w: int, pixel_h: int, env_scale: Optional[str] = None) -> float:
    raw = env_scale if env_scale is not None else os.environ.get("MOBILE_CUA_IOS_SCALE", "").strip()
    if raw:
        try:
            val = float(raw)
            if 1.0 <= val <= 4.0:
                return val
        except ValueError:
            pass
    if pixel_w <= 0 or pixel_h <= 0:
        return 1.0
    short_side = min(pixel_w, pixel_h)
    if short_side in _SCALE_3X_WIDTHS:
        return 3.0
    if short_side in _SCALE_2X_WIDTHS:
        return 2.0
    return 1.0


def scale_png_to_logical_points(
    png_bytes: bytes,
    scale_factor: Optional[float] = None,
) -> Tuple[bytes, int, int, int, int, float]:
    """
    Scale raw PNG screenshot in memory to iOS logical points (zero disk writes).
    Returns: (out_png_bytes, logical_w, logical_h, pixel_w, pixel_h, effective_scale)
    """
    pw, ph = _parse_png_dims(png_bytes)
    if pw <= 0 or ph <= 0:
        return png_bytes, 0, 0, 0, 0, 1.0
    scale = float(scale_factor) if scale_factor is not None else infer_scale_factor(pw, ph)
    if scale <= 1.0 or not HAS_PIL or Image is None:
        return png_bytes, pw, ph, pw, ph, 1.0

    lw = max(1, int(round(pw / scale)))
    lh = max(1, int(round(ph / scale)))
    if lw == pw and lh == ph:
        return png_bytes, pw, ph, pw, ph, 1.0

    resampling = getattr(Image, "Resampling", Image)
    lanczos = getattr(resampling, "LANCZOS", getattr(Image, "LANCZOS", 1))
    with Image.open(io.BytesIO(png_bytes)) as img:
        resized = img.resize((lw, lh), lanczos)
        out_buf = io.BytesIO()
        resized.save(out_buf, format="PNG", optimize=False)
        out_bytes = out_buf.getvalue()
    return out_bytes, lw, lh, pw, ph, scale


def _get_transport_preference() -> str:
    pref = os.environ.get("MOBILE_CUA_IOS_TRANSPORT", "auto").strip().lower()
    return pref if pref in ("auto", "usb", "wifi") else "auto"


def _get_wifi_address() -> Optional[Tuple[str, int]]:
    host = os.environ.get("MOBILE_CUA_IOS_WIFI_HOST", "").strip()
    port_raw = os.environ.get("MOBILE_CUA_IOS_WIFI_PORT", "").strip()
    if host and port_raw:
        try:
            port = int(port_raw)
            if 1 <= port <= 65535:
                return (host, port)
        except ValueError:
            pass
    return None


def _get_keepalive_interval_sec() -> float:
    raw = os.environ.get("MOBILE_CUA_IOS_KEEPALIVE_SEC", "20").strip()
    try:
        val = float(raw)
        if 0.05 <= val <= 120.0:
            return val
    except ValueError:
        pass
    return 20.0


BROKER_TOKEN = _load_broker_token()

state: Dict[str, Any] = {
    "tunnel": None,
    "rsd": None,
    "sc": None,
    "hid": None,
    "app": None,
    "pb": None,
    "display_uid": None,
    "lock": None,
    "last_fencing_token": 0,
    "stopped": False,
    "transport_mode": "offline",  # "usb" | "wifi" | "offline"
    "last_dims": (0, 0),          # logical (w, h)
    "last_pixel_dims": (0, 0),    # physical pixel (w, h)
    "last_scale": 1.0,
    "keepalive_until": 0.0,
    "keepalive_task": None,
    "keepalive_pulses": 0,
}


def verify_auth(x_broker_token: Optional[str]) -> None:
    global BROKER_TOKEN
    if not BROKER_TOKEN:
        BROKER_TOKEN = _load_broker_token()
    if not BROKER_TOKEN:
        raise HTTPException(
            status_code=503,
            detail="Bridge token not initialized; start broker or set MOBILE_CUA_IOS_BRIDGE_TOKEN",
        )
    if not x_broker_token or not hmac.compare_digest(x_broker_token, BROKER_TOKEN):
        raise HTTPException(status_code=401, detail="Unauthorized broker token")


def verify_fencing(x_lease_id: Optional[str], x_fencing_token: Optional[str]) -> None:
    if not x_lease_id or not x_fencing_token:
        raise HTTPException(status_code=409, detail="Missing leaseId or fencingToken")
    try:
        token = int(x_fencing_token)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="Invalid fencingToken") from exc
    if token < state["last_fencing_token"]:
        raise HTTPException(status_code=409, detail="Stale fencingToken rejected")
    state["last_fencing_token"] = token


async def _open_tunnel_for_mode(
    mode: str,
    serial: Optional[str],
    wifi_addr: Optional[Tuple[str, int]],
) -> Tuple[Any, Any, str]:
    """Open a UserspaceRsdTunnel for 'usb' or 'wifi'."""
    tunnel_cls = getattr(userspace_tunnel, "UserspaceRsdTunnel", None)
    if tunnel_cls is None:
        # Backward fallback if an older pymobiledevice3 only exposes establish_userspace_rsd
        rsd = await userspace_tunnel.establish_userspace_rsd(
            serial=serial,
            autopair=True,
            remotepairing=(mode == "wifi"),
            remotepairing_fallback=(mode == "wifi"),
            remotepairing_address=wifi_addr if mode == "wifi" else None,
        )
        return None, rsd, mode

    tunnel = tunnel_cls(
        serial=serial,
        autopair=True,
        remotepairing=(mode == "wifi"),
        remotepairing_fallback=False,
        remotepairing_address=wifi_addr if mode == "wifi" else None,
    )
    try:
        rsd = await tunnel.aopen()
        return tunnel, rsd, mode
    except Exception:
        try:
            await tunnel.aclose()
        except Exception:
            pass
        raise


async def ensure_connected() -> None:
    if not HAS_PMD3 or userspace_tunnel is None:
        raise HTTPException(status_code=503, detail="pymobiledevice3 not installed in this Python runtime")
    if state["rsd"] is not None:
        return

    pref = _get_transport_preference()
    serial = os.environ.get("MOBILE_CUA_IOS_SERIAL", "").strip() or None
    wifi_addr = _get_wifi_address()

    if pref == "usb":
        candidates = ["usb"]
    elif pref == "wifi":
        candidates = ["wifi"]
    else:
        candidates = ["usb", "wifi"]

    last_err: Optional[Exception] = None
    tunnel = None
    rsd = None
    connected_mode = "offline"

    for mode in candidates:
        try:
            tunnel, rsd, connected_mode = await _open_tunnel_for_mode(mode, serial, wifi_addr)
            break
        except Exception as exc:
            last_err = exc
            tunnel = None
            rsd = None

    if rsd is None:
        state["transport_mode"] = "offline"
        raise last_err if last_err is not None else RuntimeError("Unable to open iOS RSD tunnel")

    sc = hid = app_svc = pb = None
    try:
        sc = ScreenCaptureService(rsd)
        await sc.__aenter__()
        uid = await sc.active_display_unique_id()
        hid = IndigoHIDService(rsd)
        await hid.__aenter__()
        app_svc = AppServiceService(rsd)
        await app_svc.__aenter__()
        pb = PasteboardService(rsd)
        await pb.__aenter__()
    except Exception:
        for obj in (pb, app_svc, hid, sc):
            if obj is not None:
                try:
                    await obj.__aexit__(None, None, None)
                except Exception:
                    pass
        if tunnel is not None:
            try:
                await tunnel.aclose()
            except Exception:
                pass
        elif rsd is not None:
            try:
                await rsd.close()
            except Exception:
                pass
        state["transport_mode"] = "offline"
        raise

    state.update(
        tunnel=tunnel,
        rsd=rsd,
        sc=sc,
        hid=hid,
        app=app_svc,
        pb=pb,
        display_uid=uid,
        stopped=False,
        transport_mode=connected_mode,
    )


async def reset_conn() -> None:
    for k in ("pb", "app", "hid", "sc"):
        obj = state.get(k)
        if obj is not None:
            try:
                await obj.__aexit__(None, None, None)
            except Exception:
                pass
        state[k] = None
    tunnel = state.get("tunnel")
    if tunnel is not None:
        try:
            await tunnel.aclose()
        except Exception:
            pass
        state["tunnel"] = None
    elif state.get("rsd") is not None:
        try:
            await state["rsd"].close()
        except Exception:
            pass
    state.update(
        tunnel=None,
        rsd=None,
        sc=None,
        hid=None,
        app=None,
        pb=None,
        display_uid=None,
        transport_mode="offline",
    )


async def send_keepalive_pulse(hid: Any) -> bool:
    """
    Send a harmless off-canvas / edge-corner micro-tap to reset iOS idle auto-lock timer
    without triggering visible UI controls.
    """
    if hid is None:
        return False
    await hid.tap(0.0, 0.0, 0.01, DIGITIZER_TARGET_MAIN_SCREEN)
    return True


async def _keepalive_loop(interval_sec: Optional[float] = None) -> None:
    try:
        while True:
            interval = interval_sec if interval_sec is not None else _get_keepalive_interval_sec()
            now = time.monotonic()
            if state["stopped"] or now >= state["keepalive_until"]:
                break
            sleep_s = min(interval, max(0.01, state["keepalive_until"] - now))
            await asyncio.sleep(sleep_s)
            if state["stopped"] or time.monotonic() >= state["keepalive_until"]:
                break
            lock = state.get("lock")
            if lock is None:
                continue
            async with lock:
                if state["stopped"] or time.monotonic() >= state["keepalive_until"]:
                    break
                if state["rsd"] is None or state["hid"] is None:
                    continue
                try:
                    sent = await send_keepalive_pulse(state["hid"])
                    if sent:
                        state["keepalive_pulses"] += 1
                except Exception as exc:
                    if "10002" in str(exc) or "locked" in str(exc).lower():
                        # Stop pulsing immediately if device is already locked
                        state["keepalive_until"] = 0.0
                        break
    except asyncio.CancelledError:
        pass
    finally:
        if state.get("keepalive_task") is asyncio.current_task():
            state["keepalive_task"] = None


def arm_keepalive(ttl_sec: float = 120.0, interval_sec: Optional[float] = None) -> bool:
    if ttl_sec <= 0:
        stop_keepalive()
        return False
    state["stopped"] = False
    state["keepalive_until"] = time.monotonic() + float(ttl_sec)
    task = state.get("keepalive_task")
    if task is None or task.done():
        state["keepalive_task"] = asyncio.create_task(_keepalive_loop(interval_sec=interval_sec))
    return True


def stop_keepalive() -> None:
    state["keepalive_until"] = 0.0
    task = state.get("keepalive_task")
    if task is not None and not task.done():
        task.cancel()
    state["keepalive_task"] = None


def _frame_digest(img_bytes: Any) -> Optional[str]:
    if not isinstance(img_bytes, (bytes, bytearray)) or len(img_bytes) < 24:
        return None
    # Fast deterministic digest over raw frame bytes
    return hashlib.blake2b(bytes(img_bytes), digest_size=16).hexdigest()


async def wait_for_stable_frame(
    sc: Any,
    display_uid: Any,
    settle_ms: int = 180,
    max_wait_ms: int = 700,
    poll_ms: int = 120,
) -> Tuple[bool, int]:
    """
    After tap/drag, pause briefly then poll lightweight screenshot digests until
    two consecutive frames match or max_wait_ms expires.
    """
    t0 = time.monotonic()
    settle_s = max(0, int(settle_ms)) / 1000.0
    max_s = max(settle_s, max(0, int(max_wait_ms)) / 1000.0)
    poll_s = max(0.01, int(poll_ms) / 1000.0)

    if settle_s > 0:
        await asyncio.sleep(settle_s)
    if sc is None or display_uid is None:
        return False, int((time.monotonic() - t0) * 1000)

    prev_digest: Optional[str] = None
    while True:
        try:
            resp = await sc.capture_screenshot(display_unique_id=display_uid)
            img = resp.get("image") if isinstance(resp, dict) else None
            digest = _frame_digest(img)
        except Exception:
            return False, int((time.monotonic() - t0) * 1000)

        if digest is not None and prev_digest is not None and digest == prev_digest:
            return True, int((time.monotonic() - t0) * 1000)
        prev_digest = digest

        elapsed = time.monotonic() - t0
        remaining = max_s - elapsed
        if remaining <= 0:
            return False, int(elapsed * 1000)
        await asyncio.sleep(min(poll_s, remaining))


async def with_retry(coro_fn):
    try:
        await ensure_connected()
        return await coro_fn()
    except HTTPException:
        raise
    except Exception as first_err:
        if "10002" in str(first_err):
            raise HTTPException(status_code=423, detail="DEVICE_LOCKED") from first_err
        await reset_conn()
        try:
            await ensure_connected()
            return await coro_fn()
        except Exception as second_err:
            if "10002" in str(second_err):
                raise HTTPException(status_code=423, detail="DEVICE_LOCKED") from second_err
            raise HTTPException(status_code=503, detail="iOS device tunnel unavailable") from second_err


def _update_cached_dims_from_pixels(pw: int, ph: int) -> Tuple[int, int, float]:
    if pw <= 0 or ph <= 0:
        lw, lh = state["last_dims"]
        return lw, lh, state["last_scale"]
    scale = infer_scale_factor(pw, ph)
    eff_scale = scale if (scale > 1.0 and HAS_PIL) else 1.0
    lw = max(1, int(round(pw / eff_scale)))
    lh = max(1, int(round(ph / eff_scale)))
    state["last_pixel_dims"] = (pw, ph)
    state["last_dims"] = (lw, lh)
    state["last_scale"] = eff_scale
    return lw, lh, eff_scale


@asynccontextmanager
async def lifespan(_app: FastAPI):
    state["lock"] = asyncio.Lock()
    try:
        await ensure_connected()
    except Exception:
        pass
    try:
        yield
    finally:
        stop_keepalive()
        await reset_conn()


app = FastAPI(lifespan=lifespan)


class TapReq(BaseModel):
    x: float = Field(..., ge=0.0, le=1.0)
    y: float = Field(..., ge=0.0, le=1.0)
    holdMs: int = Field(80, ge=0, le=2000)
    waitStable: bool = True
    settleMs: int = Field(180, ge=0, le=1500)


class PointModel(BaseModel):
    x: float = Field(..., ge=0.0, le=1.0)
    y: float = Field(..., ge=0.0, le=1.0)


class DragReq(BaseModel):
    from_pt: PointModel = Field(..., alias="from")
    to: PointModel
    durationMs: int = Field(350, ge=50, le=2000)
    steps: int = Field(20, ge=2, le=60)
    edge: str = "none"
    waitStable: bool = True
    settleMs: int = Field(180, ge=0, le=1500)


class LaunchReq(BaseModel):
    appId: str = Field(..., min_length=1, max_length=128)
    kill: bool = False


class ClipboardReq(BaseModel):
    text: str = Field(..., max_length=4096)


class KeepaliveReq(BaseModel):
    enabled: bool = True
    ttlSec: int = Field(120, ge=0, le=600)


@app.get("/v1/health")
async def v1_health(x_broker_token: Optional[str] = Header(default=None)):
    verify_auth(x_broker_token)
    if state["rsd"] is None:
        async with state["lock"]:
            try:
                await ensure_connected()
            except Exception:
                return JSONResponse(
                    status_code=503,
                    content={"ok": False, "code": "DEVICE_OFFLINE", "transportMode": "offline"},
                )
    return {
        "ok": True,
        "code": "OK",
        "connected": state["rsd"] is not None,
        "transportMode": state["transport_mode"],
    }


@app.get("/v1/capabilities")
async def v1_capabilities(x_broker_token: Optional[str] = Header(default=None)):
    verify_auth(x_broker_token)
    async with state["lock"]:
        try:
            await ensure_connected()
        except Exception:
            return {
                "l0Online": UNAVAILABLE,
                "l0Launch": UNAVAILABLE,
                "l0SystemInfo": UNAVAILABLE,
                "l0ClipboardWrite": UNAVAILABLE,
                "l1UiTree": UNVERIFIED,
                "l2Capture": UNAVAILABLE,
                "l2Touch": UNAVAILABLE,
                "guardForegroundApp": UNVERIFIED,
                "guardLockState": UNVERIFIED,
                "guardHumanInput": UNVERIFIED,
                "transportMode": "offline",
            }
        guard = await probe_lock_and_foreground(state["rsd"], state["sc"], state["display_uid"])
        if guard["width"] and guard["height"]:
            _update_cached_dims_from_pixels(guard["width"], guard["height"])
        return {
            "l0Online": AVAILABLE,
            "l0Launch": AVAILABLE,
            "l0SystemInfo": AVAILABLE,
            "l0ClipboardWrite": AVAILABLE,
            "l1UiTree": UNVERIFIED,
            "l2Capture": AVAILABLE if guard["width"] > 0 else UNAVAILABLE,
            "l2Touch": AVAILABLE,
            "transportMode": state["transport_mode"],
            **guard["capabilities"],
        }


@app.get("/v1/state")
async def v1_state(x_broker_token: Optional[str] = Header(default=None)):
    verify_auth(x_broker_token)
    async with state["lock"]:
        try:
            await ensure_connected()
        except Exception:
            return {
                "connected": False,
                "locked": None,
                "foregroundApp": None,
                "orientation": 0,
                "width": 0,
                "height": 0,
                "pixelWidth": 0,
                "pixelHeight": 0,
                "scaleFactor": 1.0,
                "transportMode": "offline",
                "humanTouch": None,
            }
        guard = await probe_lock_and_foreground(state["rsd"], state["sc"], state["display_uid"])
        if guard["width"] and guard["height"]:
            _update_cached_dims_from_pixels(guard["width"], guard["height"])
        lw, lh = state["last_dims"]
        pw, ph = state["last_pixel_dims"]
        return {
            "connected": True,
            "locked": guard["locked"],
            "foregroundApp": guard["foregroundApp"],
            "orientation": 0,
            "width": lw,
            "height": lh,
            "pixelWidth": pw,
            "pixelHeight": ph,
            "scaleFactor": state["last_scale"],
            "transportMode": state["transport_mode"],
            "humanTouch": guard["humanTouch"],
        }


@app.post("/v1/screenshot")
async def v1_screenshot(
    logical: bool = Query(default=True),
    x_broker_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    async with state["lock"]:
        async def _run():
            resp = await state["sc"].capture_screenshot(display_unique_id=state["display_uid"])
            raw_img = bytes(resp["image"])
            pw, ph = _parse_png_dims(raw_img)
            if logical:
                out_bytes, lw, lh, pw, ph, scale = scale_png_to_logical_points(raw_img)
            else:
                out_bytes, lw, lh, scale = raw_img, pw, ph, 1.0
            if pw > 0 and ph > 0:
                state["last_pixel_dims"] = (pw, ph)
                state["last_dims"] = (lw, lh)
                state["last_scale"] = scale
            headers = {
                "X-Logical-Width": str(lw),
                "X-Logical-Height": str(lh),
                "X-Pixel-Width": str(pw),
                "X-Pixel-Height": str(ph),
                "X-Scale-Factor": str(scale),
                "X-Transport-Mode": str(state["transport_mode"]),
            }
            return Response(content=out_bytes, media_type="image/png", headers=headers)
        return await with_retry(_run)


@app.post("/v1/keepalive")
async def v1_keepalive(
    req: KeepaliveReq,
    x_broker_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    if req.enabled and req.ttlSec > 0:
        arm_keepalive(ttl_sec=req.ttlSec)
    else:
        stop_keepalive()
    active = state.get("keepalive_task") is not None and time.monotonic() < state["keepalive_until"]
    return {"ok": True, "code": "OK", "enabled": active, "pulses": state["keepalive_pulses"]}


@app.post("/v1/tap")
async def v1_tap(
    req: TapReq,
    x_broker_token: Optional[str] = Header(default=None),
    x_lease_id: Optional[str] = Header(default=None),
    x_fencing_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    verify_fencing(x_lease_id, x_fencing_token)
    arm_keepalive(ttl_sec=120.0)
    async with state["lock"]:
        async def _run():
            t0 = time.time()
            await state["hid"].tap(req.x, req.y, req.holdMs / 1000.0, DIGITIZER_TARGET_MAIN_SCREEN)
            settled = False
            settle_elapsed = 0
            if req.waitStable:
                settled, settle_elapsed = await wait_for_stable_frame(
                    state["sc"], state["display_uid"], settle_ms=req.settleMs
                )
            return {
                "ok": True,
                "code": "OK",
                "ms": int((time.time() - t0) * 1000),
                "settled": settled,
                "settleMs": settle_elapsed,
            }
        return await with_retry(_run)


@app.post("/v1/drag")
async def v1_drag(
    req: DragReq,
    x_broker_token: Optional[str] = Header(default=None),
    x_lease_id: Optional[str] = Header(default=None),
    x_fencing_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    verify_fencing(x_lease_id, x_fencing_token)
    arm_keepalive(ttl_sec=120.0)
    async with state["lock"]:
        async def _run():
            t0 = time.time()
            edge = DIGITIZER_EDGE_BOTTOM if req.edge == "bottom" else DIGITIZER_EDGE_NONE
            await state["hid"].drag(
                req.from_pt.x,
                req.from_pt.y,
                req.to.x,
                req.to.y,
                req.steps,
                req.durationMs / 1000.0,
                edge,
                None,
                DIGITIZER_TARGET_MAIN_SCREEN,
            )
            settled = False
            settle_elapsed = 0
            if req.waitStable:
                settled, settle_elapsed = await wait_for_stable_frame(
                    state["sc"], state["display_uid"], settle_ms=req.settleMs
                )
            return {
                "ok": True,
                "code": "OK",
                "ms": int((time.time() - t0) * 1000),
                "settled": settled,
                "settleMs": settle_elapsed,
            }
        return await with_retry(_run)


@app.post("/v1/launch")
async def v1_launch(
    req: LaunchReq,
    x_broker_token: Optional[str] = Header(default=None),
    x_lease_id: Optional[str] = Header(default=None),
    x_fencing_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    verify_fencing(x_lease_id, x_fencing_token)
    arm_keepalive(ttl_sec=120.0)
    async with state["lock"]:
        async def _run():
            t0 = time.time()
            await state["app"].launch_application(req.appId, [], req.kill, False, {})
            return {"ok": True, "code": "OK", "ms": int((time.time() - t0) * 1000)}
        return await with_retry(_run)


@app.post("/v1/clipboard/write")
async def v1_clipboard_write(
    req: ClipboardReq,
    x_broker_token: Optional[str] = Header(default=None),
    x_lease_id: Optional[str] = Header(default=None),
    x_fencing_token: Optional[str] = Header(default=None),
):
    verify_auth(x_broker_token)
    verify_fencing(x_lease_id, x_fencing_token)
    arm_keepalive(ttl_sec=120.0)
    async with state["lock"]:
        async def _run():
            await state["pb"].set_text(req.text)
            return {"ok": True, "code": "OK", "bytes": len(req.text.encode("utf-8"))}
        return await with_retry(_run)


@app.post("/v1/stop")
async def v1_stop(x_broker_token: Optional[str] = Header(default=None)):
    verify_auth(x_broker_token)
    state["stopped"] = True
    state["last_fencing_token"] += 1
    stop_keepalive()
    return {"ok": True, "code": "STOP_REQUESTED"}


if __name__ == "__main__":
    if sys.platform == "win32" and hasattr(asyncio, "WindowsSelectorEventLoopPolicy"):
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    host = "127.0.0.1"
    port = int(os.environ.get("MOBILE_CUA_IOS_BRIDGE_PORT", "18899"))
    uvicorn.run(app, host=host, port=port, log_level="warning")
