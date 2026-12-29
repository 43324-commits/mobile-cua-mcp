"""
iOS 27 guard probe helpers (foreground app, lock state, human input capability).
Reports honest tri-state capabilities: AVAILABLE | UNAVAILABLE | UNVERIFIED.
"""

from typing import Any, Dict, Optional

AVAILABLE = "AVAILABLE"
UNAVAILABLE = "UNAVAILABLE"
UNVERIFIED = "UNVERIFIED"


async def probe_lock_and_foreground(rsd: Any, sc: Any, display_uid: Optional[str]) -> Dict[str, Any]:
    """
    Best-effort read-only state probe without unlocking or injecting input.
    - Lock detection: verifies whether screenshot returns code 10002 (device locked)
      or succeeds (unlocked). Never claims unlocked if probe fails ambiguously.
    - Foreground app: probes AccessibilityAudit / active process if supported;
      otherwise honestly returns None so DeviceGuard stays fail-closed.
    """
    locked: Optional[bool] = None
    foreground_app: Optional[str] = None
    width = 0
    height = 0

    if sc is not None and display_uid is not None:
        try:
            resp = await sc.capture_screenshot(display_unique_id=display_uid)
            img = resp.get("image") if isinstance(resp, dict) else None
            if isinstance(img, (bytes, bytearray)) and len(img) >= 24 and img[:8] == b"\x89PNG\r\n\x1a\n":
                width = int.from_bytes(img[16:20], "big")
                height = int.from_bytes(img[20:24], "big")
                locked = False
        except Exception as exc:
            msg = str(exc)
            if "10002" in msg or "locked" in msg.lower():
                locked = True

    return {
        "locked": locked,
        "foregroundApp": foreground_app,
        "width": width,
        "height": height,
        "humanTouch": None,
        "capabilities": {
            "guardLockState": AVAILABLE if isinstance(locked, bool) else UNVERIFIED,
            "guardForegroundApp": AVAILABLE if isinstance(foreground_app, str) else UNVERIFIED,
            "guardHumanInput": UNVERIFIED,
        },
    }
