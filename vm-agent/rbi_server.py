"""
BrowseGuard Interactive Remote Browser Isolation (RBI) & Live Detonation Server.

Provides real-time interactive browser isolation and on-demand threat forensics:
- Streams live visual rendering via Chrome DevTools Protocol (CDP) screencast frames (JPEG).
- Translates client mouse, wheel, keyboard, and navigation inputs via CDP Input dispatching.
- Applies anti-detection stealth mocks so Cloudflare and anti-bot systems do not lock out the sandbox.
- Captures live network traffic, console logs, redirect chains, and DOM snapshots.
- On user command or session end, runs the full forensic threat engine and saves the authoritative
  report and MITRE ATT&CK verdict directly into PostgreSQL.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
from datetime import datetime, timezone
import html
import json
import logging
import os
from pathlib import Path
import sys
import time
from typing import Any

from playwright.async_api import (
    async_playwright,
    Browser,
    BrowserContext,
    Page,
    CDPSession,
    Request,
    Response,
)
import websockets

from services.db_queue_service import DbQueueService
from services.decision_engine import make_decision
from services.network_guard import NetworkGuard
from services.report_builder import build_report
from services.threat_analyzer import analyze_threats
from session_manager import SessionManager, SessionPaths, utc_now_iso
from utils.logging_utils import configure_logging

logger = configure_logging("browseguard.rbi_server")

# Active clients connected to this session
connected_clients: set[Any] = set()

DEFAULT_DLP_POLICY: dict[str, bool] = {
    "readOnly": False,
    "blockClipboard": True,
    "blockDownloads": True,
    "blockRightClick": True,
    "watermark": True,
    "locked": False,
}


def normalize_dlp_policy(raw_policy: dict[str, Any] | None = None) -> dict[str, bool]:
    policy = dict(DEFAULT_DLP_POLICY)
    if isinstance(raw_policy, dict):
        for key in DEFAULT_DLP_POLICY:
            if key in raw_policy:
                policy[key] = bool(raw_policy[key])
    return policy


class RBISession:
    def __init__(
        self,
        initial_url: str,
        session_id: str | None = None,
        width: int = 1280,
        height: int = 800,
        browser_channel: str | None = None,
        save_report: bool = True,
        dlp_policy: dict[str, Any] | None = None,
    ):
        self.initial_url = initial_url
        self.session_id = session_id or f"session_{int(time.time())}_{os.urandom(4).hex()}"
        self.width = width
        self.height = height
        self.browser_channel = browser_channel or os.getenv("SANDBOX_BROWSER_CHANNEL", "chrome")
        self.save_report = save_report
        self.dlp_policy: dict[str, bool] = normalize_dlp_policy(dlp_policy)
        self.dlp_audit_events: list[dict[str, Any]] = []

        self.session_manager = SessionManager()
        self.session_paths: SessionPaths = self.session_manager.create_session(self.session_id)
        self.db_queue = DbQueueService()

        self.playwright: Any = None
        self.browser: Browser | None = None
        self.context: BrowserContext | None = None
        self.page: Page | None = None
        self.cdp: CDPSession | None = None
        self.running = False
        self.latest_url = initial_url
        self.latest_title = "BrowseGuard Isolated Browser"

        self.started_at = utc_now_iso()
        self.guard = NetworkGuard(requested_url=self.initial_url)
        self.captured_requests: list[dict[str, Any]] = []
        self.redirect_chain: list[str] = [initial_url]
        self.console_logs: list[dict[str, Any]] = []
        self.dialog_records: list[dict[str, Any]] = []
        self.last_status_code = 200

    async def start(self) -> None:
        self.running = True
        self.playwright = await async_playwright().start()

        launch_args = [
            "--disable-dev-shm-usage",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-blink-features=AutomationControlled",
            "--allow-running-insecure-content",
            "--disable-features=BlockInsecurePrivateNetworkRequests",
            "--ignore-certificate-errors",
        ]

        logger.info("Launching isolated Chromium for RBI session %s. Target: %s", self.session_id, self.initial_url)
        candidate_channels: list[str | None] = []
        for ch in (self.browser_channel or None, None, "chrome", "msedge"):
            if ch not in candidate_channels:
                candidate_channels.append(ch)
        last_exc: Exception | None = None
        for ch in candidate_channels:
            try:
                if ch:
                    self.browser = await self.playwright.chromium.launch(
                        channel=ch,
                        headless=True,
                        args=launch_args,
                    )
                else:
                    self.browser = await self.playwright.chromium.launch(
                        headless=True,
                        args=launch_args,
                    )
                break
            except Exception as exc:
                last_exc = exc
                logger.warning("Channel launch failed (%s), trying next fallback", exc)
        if not self.browser:
            raise last_exc or RuntimeError("Failed to launch isolated Chromium for RBI session")

        # Realistic Windows 10/11 Chrome User Agent without custom bot tags
        clean_ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        )

        har_file = self.session_paths.network_dir / "traffic.har"
        self.context = await self.browser.new_context(
            viewport={"width": self.width, "height": self.height},
            user_agent=clean_ua,
            ignore_https_errors=True,
            record_har_path=str(har_file),
            record_har_mode="minimal",
            locale="en-US",
            timezone_id="America/New_York",
        )

        # Anti-detection stealth init script to bypass Cloudflare / Bot detectors
        await self.context.add_init_script("""
            Object.defineProperty(navigator, 'webdriver', {
                get: () => undefined
            });
            window.chrome = {
                runtime: {},
                loadTimes: function() {},
                csi: function() {},
                app: {}
            };
            Object.defineProperty(navigator, 'plugins', {
                get: () => [1, 2, 3, 4, 5]
            });
            Object.defineProperty(navigator, 'languages', {
                get: () => ['en-US', 'en']
            });
            Object.defineProperty(navigator, 'hardwareConcurrency', {
                get: () => 8
            });
            Object.defineProperty(navigator, 'deviceMemory', {
                get: () => 8
            });
        """)

        # Citrix-style DLP guard script injected before any page JS runs
        initial_policy_json = json.dumps(self.dlp_policy)
        await self.context.add_init_script(f"""
            (() => {{
                window.__bgDlpPolicy = {initial_policy_json};
                const isBlocked = (key) => Boolean(window.__bgDlpPolicy && window.__bgDlpPolicy[key]);
                const notifyBlock = (rule, detail) => {{
                    try {{
                        console.warn('__BG_DLP__:' + rule + ':' + detail);
                    }} catch (_) {{}}
                }};

                // 1. Block Clipboard API (prevents ClickFix clipboard hijacking & data exfil)
                const denyClipboard = (op) => () => {{
                    if (isBlocked('blockClipboard') || isBlocked('readOnly')) {{
                        notifyBlock('DLP-CLIPBOARD', 'Blocked remote clipboard ' + op + ' attempt');
                        return Promise.reject(new DOMException('Blocked by BrowseGuard DLP Policy', 'NotAllowedError'));
                    }}
                    return Promise.resolve('');
                }};
                if (typeof Clipboard !== 'undefined' && Clipboard.prototype) {{
                    for (const op of ['writeText', 'write', 'readText', 'read']) {{
                        try {{
                            Object.defineProperty(Clipboard.prototype, op, {{ value: denyClipboard(op), configurable: true }});
                        }} catch (_) {{}}
                    }}
                }}
                if (navigator.clipboard) {{
                    for (const op of ['writeText', 'write', 'readText', 'read']) {{
                        try {{
                            Object.defineProperty(navigator.clipboard, op, {{ value: denyClipboard(op), configurable: true }});
                        }} catch (_) {{}}
                    }}
                }}

                // 2. Block legacy document.execCommand copy/cut/paste
                const origExecCommand = Document.prototype.execCommand;
                Document.prototype.execCommand = function(cmd, showUI, value) {{
                    const lower = String(cmd || '').toLowerCase();
                    if ((lower === 'copy' || lower === 'cut' || lower === 'paste') && (isBlocked('blockClipboard') || isBlocked('readOnly'))) {{
                        notifyBlock('DLP-CLIPBOARD', 'Blocked remote execCommand(' + lower + ')');
                        return false;
                    }}
                    return origExecCommand.apply(this, arguments);
                }};

                // 3. Block DOM copy/cut/paste events
                for (const evtName of ['copy', 'cut', 'paste']) {{
                    window.addEventListener(evtName, (e) => {{
                        if (isBlocked('blockClipboard') || isBlocked('readOnly')) {{
                            e.preventDefault();
                            e.stopImmediatePropagation();
                            notifyBlock('DLP-CLIPBOARD', 'Blocked remote ' + evtName + ' event');
                        }}
                    }}, true);
                }}

                // 4. Block right-click contextmenu inside remote page
                window.addEventListener('contextmenu', (e) => {{
                    if (isBlocked('blockRightClick') || isBlocked('readOnly')) {{
                        e.preventDefault();
                        e.stopImmediatePropagation();
                    }}
                }}, true);

                // 5. Enforce Read-Only mode against text entry & form submissions
                window.addEventListener('beforeinput', (e) => {{
                    if (isBlocked('readOnly')) {{
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        notifyBlock('DLP-READONLY', 'Blocked input in Read-Only mode');
                    }}
                }}, true);

                window.addEventListener('submit', (e) => {{
                    if (isBlocked('readOnly')) {{
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        notifyBlock('DLP-READONLY', 'Blocked form submission in Read-Only mode');
                    }}
                }}, true);
            }})();
        """)

        self.page = await self.context.new_page()

        # Attach SSRF protection route handler across the entire BrowserContext (main page + popups)
        guard = self.guard

        async def route_interceptor(route):
            req = route.request
            is_allowed, reason = guard.evaluate_url(req.url)
            if not is_allowed:
                logger.warning("RBI SSRF Blocked request to %s: %s", req.url, reason)
                guard.blocked_requests.append({
                    "timestamp": utc_now_iso(),
                    "url": req.url,
                    "method": req.method,
                    "resource_type": req.resource_type,
                    "reason": reason,
                    "is_navigation_request": req.is_navigation_request(),
                })
                if req.is_navigation_request():
                    safe_reason = html.escape(str(reason or "EGRESS_BLOCKED"))
                    safe_url = html.escape(str(req.url))
                    custom_html = f"""<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>BrowseGuard Security Egress Intercept</title>
    <style>
        body {{ background: #070d19; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }}
        .card {{ background: #0f172a; border: 1px solid #ef4444; border-radius: 12px; padding: 36px; max-width: 540px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.6); text-align: center; }}
        h1 {{ color: #ef4444; font-size: 20px; margin-top: 0; display: flex; align-items: center; justify-content: center; gap: 8px; }}
        p {{ color: #94a3b8; font-size: 14px; line-height: 1.6; margin: 16px 0; }}
        .badge {{ background: #450a0a; color: #fca5a5; padding: 6px 12px; border-radius: 6px; font-family: monospace; font-size: 13px; word-break: break-all; display: inline-block; }}
    </style>
</head>
<body>
    <div class="card">
        <h1>🛡️ Restricted Internal Egress Blocked</h1>
        <p>BrowseGuard Zero-Trust Network Guard prevented an egress attempt to an internal host, link-local, or private IP network address.</p>
        <div class="badge">{safe_reason}</div>
        <p style="font-size: 12px; color: #64748b; margin-top: 24px;">Target URL: {safe_url}</p>
    </div>
</body>
</html>"""
                    await route.fulfill(status=403, content_type="text/html", body=custom_html)
                else:
                    await route.abort("blockedbyclient")
            else:
                await route.continue_()

        await self.context.route("**/*", route_interceptor)

        # Capture network telemetry
        def on_request(request: Request):
            self.captured_requests.append({
                "url": request.url,
                "method": request.method,
                "resource_type": request.resource_type,
                "headers": dict(request.headers),
                "timestamp": utc_now_iso(),
            })

        def on_response(response: Response):
            if response.request.is_navigation_request() and response.frame == self.page.main_frame:
                self.last_status_code = response.status

        self.page.on("request", on_request)
        self.page.on("response", on_response)

        # Capture & auto-dismiss JS alert/confirm/prompt dialogs so sandbox never freezes
        async def on_dialog(dialog):
            self.dialog_records.append({
                "type": getattr(dialog, "type", "unknown"),
                "message": getattr(dialog, "message", ""),
                "timestamp": utc_now_iso(),
            })
            try:
                await dialog.dismiss()
            except Exception:
                pass

        self.page.on("dialog", on_dialog)

        # Capture console messages & remote DLP violation signals
        def on_console(msg):
            text = msg.text or ""
            if text.startswith("__BG_DLP__:"):
                parts = text.split(":", 2)
                rule = parts[1] if len(parts) > 1 else "DLP-POLICY"
                detail = parts[2] if len(parts) > 2 else "DLP policy blocked remote action"
                asyncio.create_task(self.emit_dlp_block(rule, detail))
                return
            self.console_logs.append({
                "type": msg.type,
                "text": text,
                "timestamp": utc_now_iso(),
            })

        self.page.on("console", on_console)

        # Enforce Download Blocking (Citrix DLP drive/download restriction)
        async def on_download(download):
            filename = getattr(download, "suggested_filename", None) or "unknown_file"
            if self.dlp_policy.get("blockDownloads", True):
                try:
                    await download.cancel()
                except Exception as exc:
                    logger.warning("Download cancel error: %s", exc)
                logger.warning("DLP blocked download of '%s' from %s", filename, getattr(download, "url", ""))
                await self.emit_dlp_block(
                    "DLP-DOWNLOAD",
                    f"Blocked remote file download: {filename}",
                )

        self.page.on("download", on_download)

        # Prevent popup / target="_blank" windows from escaping download or CDP isolation
        async def on_new_page(popup: Page):
            popup.on("download", on_download)
            popup_url = ""
            try:
                popup_url = popup.url or ""
            except Exception:
                pass
            logger.info("Intercepted popup page in RBI session (%s): closing popup", popup_url or "about:blank")
            try:
                await popup.close()
            except Exception:
                pass
            if popup_url and popup_url != "about:blank":
                allowed, reason = self.guard.evaluate_url(popup_url)
                if not allowed:
                    await self.emit_dlp_block("DLP-EGRESS", f"Blocked popup navigation to forbidden URL: {reason}")
                elif self.page and not self.dlp_policy.get("readOnly", False):
                    try:
                        await self.page.goto(popup_url, timeout=20000, wait_until="domcontentloaded")
                    except Exception:
                        pass

        self.context.on("page", on_new_page)

        # Track navigation changes
        async def on_framenavigated(frame):
            if frame == self.page.main_frame:
                new_url = self.page.url
                if new_url not in self.redirect_chain:
                    self.redirect_chain.append(new_url)
                self.latest_url = new_url
                try:
                    self.latest_title = await self.page.title()
                except Exception:
                    pass
                await self.sync_page_dlp_policy()
                await self.broadcast_state()

                # Check if Cloudflare Turnstile appears
                asyncio.create_task(self.check_cloudflare_turnstile())

        self.page.on("framenavigated", on_framenavigated)

        # Connect CDP Session for low-latency screencast
        self.cdp = await self.context.new_cdp_session(self.page)
        self.cdp.on("Page.screencastFrame", self._on_screencast_frame)

        # Start Screencast: format=jpeg, quality=75
        await self.cdp.send(
            "Page.startScreencast",
            {
                "format": "jpeg",
                "quality": 75,
                "maxWidth": self.width,
                "maxHeight": self.height,
                "everyNthFrame": 1,
            },
        )

        # Navigate to initial URL (pre-checked against NetworkGuard so non-HTTP schemes like file:// are blocked)
        logger.info("Navigating to initial URL: %s", self.initial_url)
        allowed_init, init_reason = self.guard.evaluate_url(self.initial_url)
        if not allowed_init:
            logger.warning("Blocked initial RBI URL %s: %s", self.initial_url, init_reason)
            self.guard.blocked_requests.append({
                "timestamp": utc_now_iso(),
                "url": self.initial_url,
                "method": "GET",
                "resource_type": "document",
                "reason": init_reason,
                "is_navigation_request": True,
            })
            await self.emit_dlp_block("DLP-EGRESS", f"Blocked forbidden destination URL: {init_reason}")
        else:
            try:
                await self.page.goto(self.initial_url, timeout=25000, wait_until="domcontentloaded")
                self.latest_url = self.page.url
                self.latest_title = await self.page.title()
            except Exception as exc:
                logger.warning("Initial navigation warning: %s", exc)
            await self._push_screenshot_frame()

    async def check_cloudflare_turnstile(self) -> bool:
        """
        Inspect the page for Cloudflare Turnstile iframes or challenges.
        Broadcasts notification to client so analyst can click or auto-solves if possible.
        """
        if not self.page:
            return False

        try:
            found_cf = False
            for frame in self.page.frames:
                frame_url = getattr(frame, "url", "")
                if "challenges.cloudflare.com" in frame_url or "turnstile" in frame_url or "cf-chl" in frame_url:
                    found_cf = True
                    logger.info("Detected Cloudflare Turnstile challenge frame: %s", frame_url)
                    # Notify frontend
                    if connected_clients:
                        msg = json.dumps({
                            "type": "event",
                            "message": "🛡️ Cloudflare Turnstile verification active. Click the verification box to proceed.",
                            "level": "action",
                        })
                        await asyncio.gather(*[client.send(msg) for client in connected_clients], return_exceptions=True)
                    
                    # Attempt soft auto-click if user hasn't clicked yet
                    try:
                        checkbox = await frame.query_selector("input[type='checkbox'], #challenge-stage, .ctp-checkbox-label, div[role='checkbox']")
                        if checkbox:
                            await checkbox.hover(timeout=1000)
                            await checkbox.click(timeout=1000)
                            logger.info("Clicked Cloudflare Turnstile checkbox")
                    except Exception:
                        pass
                    return True

            return found_cf
        except Exception:
            return False

    async def _push_screenshot_frame(self) -> None:
        if not self.cdp:
            return
        try:
            shot = await self.cdp.send("Page.captureScreenshot", {"format": "jpeg", "quality": 75})
            data = shot.get("data") if isinstance(shot, dict) else None
            if data:
                self.latest_frame = data
                await self._broadcast_json({
                    "type": "frame",
                    "data": data,
                    "metadata": {},
                    "url": self.latest_url,
                    "title": self.latest_title,
                    "sessionId": self.session_id,
                })
        except Exception:
            pass

    async def _broadcast_json(self, payload: dict[str, Any]) -> None:
        clients = list(connected_clients)
        if not clients:
            return
        msg = json.dumps(payload)
        await asyncio.gather(
            *[client.send(msg) for client in clients],
            return_exceptions=True,
        )

    async def _on_screencast_frame(self, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        data = params.get("data")
        metadata = params.get("metadata", {})

        # Acknowledge frame to CDP immediately to receive the next frame
        if self.cdp and session_id is not None:
            try:
                await self.cdp.send("Page.screencastFrameAck", {"sessionId": session_id})
            except Exception:
                pass

        if data:
            self.latest_frame = data

        # Broadcast frame to connected frontend clients
        if data:
            await self._broadcast_json({
                "type": "frame",
                "data": data,
                "metadata": metadata,
                "url": self.latest_url,
                "title": self.latest_title,
                "sessionId": self.session_id,
            })

    async def emit_dlp_block(self, rule: str, message: str) -> None:
        event_record = {
            "rule": rule,
            "message": message,
            "url": self.latest_url,
            "timestamp": utc_now_iso(),
        }
        self.dlp_audit_events.append(event_record)
        logger.info("[DLP Enforce] %s: %s", rule, message)
        await self._broadcast_json({
            "type": "dlp_blocked",
            "rule": rule,
            "message": message,
            "count": len(self.dlp_audit_events),
            "timestamp": event_record["timestamp"],
        })

    async def sync_page_dlp_policy(self) -> None:
        if not self.page:
            return
        try:
            await self.page.evaluate(
                "(policy) => { window.__bgDlpPolicy = policy; }",
                self.dlp_policy,
            )
        except Exception:
            pass

    async def broadcast_state(self) -> None:
        await self._broadcast_json({
            "type": "state",
            "url": self.latest_url,
            "title": self.latest_title,
            "sessionId": self.session_id,
        })

    async def handle_client_message(self, data: dict[str, Any]) -> None:
        if not isinstance(data, dict):
            return
        msg_type = data.get("type")

        # Live DLP Policy Update from analyst/control plane (always enforced, even during browser startup)
        if msg_type == "update_policy":
            if self.dlp_policy.get("locked", False):
                await self.emit_dlp_block(
                    "DLP-LOCKED",
                    "Organization DLP policy is locked by Administrator and cannot be overridden.",
                )
                await self._broadcast_json({"type": "policy", "dlpPolicy": self.dlp_policy})
                return
            incoming = data.get("policy")
            if isinstance(incoming, dict):
                sanitized_incoming = {k: v for k, v in incoming.items() if k != "locked"}
                self.dlp_policy = normalize_dlp_policy({**self.dlp_policy, **sanitized_incoming})
                await self.sync_page_dlp_policy()
                await self._broadcast_json({"type": "policy", "dlpPolicy": self.dlp_policy})
            return

        if not self.cdp or not self.page:
            return

        # Mouse Event dispatching
        if msg_type == "mouse":
            event_type = data.get("eventType", "mouseMoved")  # mousePressed, mouseReleased, mouseMoved
            x = int(data.get("x", 0))
            y = int(data.get("y", 0))
            button = data.get("button", "none")  # left, right, middle, none
            click_count = int(data.get("clickCount", 1))

            if button == "right" and (self.dlp_policy.get("blockRightClick", True) or self.dlp_policy.get("readOnly", False)):
                if event_type == "mousePressed":
                    await self.emit_dlp_block("DLP-CONTEXT", "Right-click context menu is disabled by DLP policy.")
                return

            await self.cdp.send(
                "Input.dispatchMouseEvent",
                {
                    "type": event_type,
                    "x": x,
                    "y": y,
                    "button": button,
                    "clickCount": click_count,
                },
            )

        # Wheel Scroll dispatching
        elif msg_type == "wheel":
            x = int(data.get("x", 0))
            y = int(data.get("y", 0))
            delta_x = float(data.get("deltaX", 0))
            delta_y = float(data.get("deltaY", 0))

            await self.cdp.send(
                "Input.dispatchMouseEvent",
                {
                    "type": "mouseWheel",
                    "x": x,
                    "y": y,
                    "deltaX": delta_x,
                    "deltaY": delta_y,
                },
            )

        # Keyboard Event dispatching
        elif msg_type == "key":
            event_type = data.get("eventType", "keyDown")
            if self.dlp_policy.get("readOnly", False):
                if event_type == "keyDown":
                    await self.emit_dlp_block("DLP-READONLY", "Read-Only Mode active: keyboard input is blocked.")
                return

            key = data.get("key", "")
            code = data.get("code", "")
            text = data.get("text", "")

            await self.cdp.send(
                "Input.dispatchKeyEvent",
                {
                    "type": event_type,
                    "key": key,
                    "code": code,
                    "text": text,
                    "windowsVirtualKeyCode": data.get("keyCode", 0),
                },
            )

        # Sanitized Plain-Text Paste (only when clipboard policy permits)
        elif msg_type == "clipboard_paste":
            if self.dlp_policy.get("readOnly", False):
                await self.emit_dlp_block("DLP-READONLY", "Read-Only Mode active: clipboard paste is blocked.")
                return
            if self.dlp_policy.get("blockClipboard", True):
                await self.emit_dlp_block("DLP-CLIPBOARD", "Clipboard DLP policy blocks pasting into the isolated session.")
                return
            raw_text = str(data.get("text", ""))[:4096]
            clean_text = "".join(ch for ch in raw_text if ch >= " " or ch in "\n\t")
            if clean_text:
                await self.cdp.send("Input.insertText", {"text": clean_text})

        # User Navigation command (validate scheme & SSRF before calling goto)
        elif msg_type == "navigate":
            target_url = str(data.get("url") or "").strip()
            if target_url:
                allowed, reason = self.guard.evaluate_url(target_url)
                if not allowed:
                    logger.warning("RBI blocked navigate to forbidden URL %s: %s", target_url, reason)
                    self.guard.blocked_requests.append({
                        "timestamp": utc_now_iso(),
                        "url": target_url,
                        "method": "GET",
                        "resource_type": "document",
                        "reason": reason,
                        "is_navigation_request": True,
                    })
                    await self.emit_dlp_block("DLP-EGRESS", f"Blocked forbidden navigation: {reason}")
                    return
                logger.info("User requested navigation in live session: %s", target_url)
                try:
                    await self.page.goto(target_url, timeout=25000, wait_until="domcontentloaded")
                    self.latest_url = self.page.url
                    self.latest_title = await self.page.title()
                except Exception as exc:
                    logger.warning("Navigation failed: %s", exc)
                await self._push_screenshot_frame()

        # Back navigation
        elif msg_type == "back":
            try:
                await self.page.go_back(timeout=15000)
                self.latest_url = self.page.url
                self.latest_title = await self.page.title()
            except Exception as exc:
                logger.warning("Go back error: %s", exc)
            await self._push_screenshot_frame()

        # Forward navigation
        elif msg_type == "forward":
            try:
                await self.page.go_forward(timeout=15000)
                self.latest_url = self.page.url
                self.latest_title = await self.page.title()
            except Exception as exc:
                logger.warning("Go forward error: %s", exc)
            await self._push_screenshot_frame()

        # Reload
        elif msg_type == "reload":
            try:
                await self.page.reload(timeout=15000)
                self.latest_url = self.page.url
                self.latest_title = await self.page.title()
            except Exception as exc:
                logger.warning("Reload failed: %s", exc)
            await self._push_screenshot_frame()

        # Solve Cloudflare Turnstile on demand
        elif msg_type == "solve_turnstile":
            await self.check_cloudflare_turnstile()

        # Finish analysis and generate forensic report
        elif msg_type == "finish_analysis":
            logger.info("Client requested to finalize analysis for session %s", self.session_id)
            await self.finalize_and_save_analysis()

    async def finalize_and_save_analysis(self) -> dict[str, Any]:
        """
        Extract all evidence accumulated during the interactive session,
        run the threat analyzer, generate report.json, and commit to PostgreSQL.
        """
        if not self.save_report or not self.page:
            return {}

        logger.info("Finalizing forensic analysis for interactive session %s...", self.session_id)
        screenshot_path = self.session_paths.screenshots_dir / "final_page.png"
        dom_path = self.session_paths.html_dir / "page.html"
        har_path = self.session_paths.network_dir / "traffic.har"

        try:
            # Capture final screenshot
            await self.page.screenshot(path=str(screenshot_path), full_page=False)
            self.session_paths.screenshot_file.parent.mkdir(parents=True, exist_ok=True)
            with open(screenshot_path, "rb") as sf:
                with open(self.session_paths.screenshot_file, "wb") as df:
                    df.write(sf.read())
        except Exception as exc:
            logger.warning("Failed to save final screenshot: %s", exc)

        try:
            # Capture DOM HTML
            content = await self.page.content()
            dom_path.parent.mkdir(parents=True, exist_ok=True)
            with open(dom_path, "w", encoding="utf-8") as hf:
                hf.write(content)
        except Exception as exc:
            logger.warning("Failed to save DOM HTML: %s", exc)
            content = ""

        completed_at = utc_now_iso()

        # Build evidence dictionary
        evidence = {
            "target": {
                "submitted_url": self.initial_url,
                "final_url": self.latest_url,
                "page_title": self.latest_title,
                "status_code": self.last_status_code,
            },
            "execution": {
                "session_id": self.session_id,
                "status": "completed",
                "started_at": self.started_at,
                "completed_at": completed_at,
                "browser_engine": "chromium",
            },
            "html": {
                "source": content,
                "title": self.latest_title,
            },
            "network": {
                "requests": self.captured_requests,
                "redirect_chain": self.redirect_chain,
            },
            "redirects": {
                "chain": self.redirect_chain,
            },
            "console": {
                "messages": self.console_logs,
            },
            "dialogs": {
                "records": self.dialog_records,
            },
            "network_guard": self.guard.get_data(),
            "dlp": {
                "policy": self.dlp_policy,
                "blocked_events": self.dlp_audit_events,
            },
        }

        # Run Threat Analysis & Decision Engine
        analysis = analyze_threats(evidence)
        decision = make_decision(
            risk_score=analysis.get("risk_score", 0),
            analysis_status="completed",
            critical_finding_count=analysis.get("critical_finding_count", 0),
            high_finding_count=analysis.get("high_finding_count", 0),
        )

        report_data = {
            "evidence": evidence,
            "analysis": analysis,
            "decision": decision,
        }

        # Build report.json
        report_path = build_report(
            session_path=self.session_paths,
            session_id=self.session_id,
            report_data=report_data,
        )

        # Commit to PostgreSQL
        try:
            self.db_queue.complete_job(
                session_id=self.session_id,
                report=report_data,
                screenshot_path=screenshot_path if screenshot_path.exists() else None,
                har_path=har_path if har_path.exists() else None,
                dom_path=dom_path if dom_path.exists() else None,
            )
            logger.info("Successfully persisted interactive analysis %s to PostgreSQL", self.session_id)
        except Exception as db_err:
            logger.error("Failed to commit interactive analysis to PostgreSQL: %s", db_err)

        # Broadcast completed status to connected clients
        await self._broadcast_json({
            "type": "completed",
            "session_id": self.session_id,
            "status": "completed",
            "verdict": decision.get("verdict"),
            "risk_score": analysis.get("risk_score"),
            "report_path": str(report_path),
        })

        return report_data

    async def stop(self) -> None:
        self.running = False
        logger.info("Terminating RBI Session %s...", self.session_id)
        try:
            if self.cdp:
                await self.cdp.detach()
            if self.context:
                await self.context.close()
            if self.browser:
                await self.browser.close()
            if self.playwright:
                await self.playwright.stop()
        except Exception as exc:
            logger.warning("Cleanup error: %s", exc)


async def main():
    parser = argparse.ArgumentParser(description="BrowseGuard Interactive RBI & Live Detonation Server")
    parser.add_argument("--url", default="https://example.com", help="Initial destination URL")
    parser.add_argument("--host", default=os.getenv("RBI_BIND_HOST", "127.0.0.1"), help="WebSocket bind host")
    parser.add_argument("--port", type=int, default=9223, help="WebSocket server port")
    parser.add_argument("--session-id", default=None, help="Analysis session ID")
    parser.add_argument("--width", type=int, default=1280, help="Viewport width")
    parser.add_argument("--height", type=int, default=800, help="Viewport height")
    parser.add_argument("--save-report", action="store_true", default=True, help="Save report and findings on complete")
    parser.add_argument("--dlp-policy-b64", default="", help="Base64-encoded JSON DLP policy")
    parser.add_argument("--read-only", action="store_true", default=False, help="Force Read-Only isolation mode")
    args = parser.parse_args()

    parsed_policy: dict[str, Any] = {}
    if args.dlp_policy_b64:
        try:
            decoded = base64.b64decode(args.dlp_policy_b64).decode("utf-8")
            loaded = json.loads(decoded)
            if isinstance(loaded, dict):
                parsed_policy = loaded
        except Exception as exc:
            logger.warning("Failed to parse --dlp-policy-b64 (%s), using defaults", exc)
    if args.read_only:
        parsed_policy["readOnly"] = True

    session = RBISession(
        initial_url=args.url,
        session_id=args.session_id,
        width=args.width,
        height=args.height,
        save_report=args.save_report,
        dlp_policy=parsed_policy,
    )

    async def ws_handler(websocket: Any):
        connected_clients.add(websocket)
        logger.info("Client connected to RBI WebSocket stream %s. Total: %d", session.session_id, len(connected_clients))

        # Send initial state
        await websocket.send(json.dumps({
            "type": "init",
            "url": session.latest_url,
            "title": session.latest_title,
            "width": session.width,
            "height": session.height,
            "sessionId": session.session_id,
            "dlpPolicy": session.dlp_policy,
        }))

        if getattr(session, "latest_frame", None):
            await websocket.send(json.dumps({
                "type": "frame",
                "data": session.latest_frame,
                "url": session.latest_url,
                "title": session.latest_title,
                "sessionId": session.session_id,
            }))

        try:
            async for message in websocket:
                try:
                    payload = json.loads(message)
                    await session.handle_client_message(payload)
                except Exception as exc:
                    logger.error("Error handling message: %s", exc)
        finally:
            connected_clients.discard(websocket)
            logger.info("Client disconnected from RBI stream %s. Total: %d", session.session_id, len(connected_clients))

    server = await websockets.serve(ws_handler, args.host, args.port)
    logger.info("BrowseGuard RBI Server listening on ws://%s:%d (Session: %s, Target: %s)", args.host, args.port, session.session_id, args.url)

    # Initialize isolated Chromium session
    await session.start()

    try:
        await asyncio.Future()  # run forever until cancelled
    except (asyncio.CancelledError, KeyboardInterrupt):
        pass
    finally:
        server.close()
        await server.wait_closed()
        await session.stop()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
