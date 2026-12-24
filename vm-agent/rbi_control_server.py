"""
Internal HTTP Control Server for Remote Browser Isolation (RBI) Worker Delegation.

Runs inside the isolated vm-agent worker container so the lightweight Node.js
backend can launch and terminate Playwright RBI sessions over the Docker network
without bundling Chromium inside the backend container.
"""

from __future__ import annotations

import base64
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from typing import Any

from utils.logging_utils import configure_logging

logger = configure_logging("vm_agent.rbi_control")

INGEST_SECRET = os.getenv("INGEST_SECRET", "bg_internal_worker_ingest_secret_2026")
RBI_BIND_HOST = os.getenv("RBI_BIND_HOST", "0.0.0.0")
BASE_DIR = Path(__file__).resolve().parent
RBI_SERVER_PATH = BASE_DIR / "rbi_server.py"

_sessions_lock = threading.Lock()
_active_sessions: dict[str, dict[str, Any]] = {}
_next_port = 9225


def _allocate_port() -> int:
    global _next_port
    port = _next_port
    _next_port += 1
    if _next_port > 9350:
        _next_port = 9225
    return port


def _wait_for_port(port: int, timeout_seconds: float = 8.0) -> bool:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.4):
                return True
        except OSError:
            time.sleep(0.25)
    return False


def terminate_session(session_id: str) -> bool:
    with _sessions_lock:
        record = _active_sessions.pop(session_id, None)
    if not record:
        return False

    timer = record.get("timer")
    if timer:
        timer.cancel()

    proc = record.get("process")
    if proc and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    logger.info("Terminated worker RBI session %s", session_id)
    return True


def launch_session(payload: dict[str, Any]) -> dict[str, Any]:
    url = str(payload.get("url") or "https://example.com").strip()
    session_id = str(payload.get("sessionId") or f"rbi_{int(time.time() * 1000)}").strip()
    record_evidence = bool(payload.get("recordEvidence", True))
    dlp_policy = payload.get("dlpPolicy") if isinstance(payload.get("dlpPolicy"), dict) else {}

    with _sessions_lock:
        existing = _active_sessions.get(session_id)
        if existing and existing["process"].poll() is None:
            return {
                "session_id": session_id,
                "port": existing["port"],
                "dlp_policy": existing["dlp_policy"],
            }
        port = _allocate_port()

    policy_b64 = base64.b64encode(json.dumps(dlp_policy).encode("utf-8")).decode("ascii")
    args = [
        sys.executable,
        str(RBI_SERVER_PATH),
        "--url",
        url,
        "--host",
        RBI_BIND_HOST,
        "--port",
        str(port),
        "--session-id",
        session_id,
        "--dlp-policy-b64",
        policy_b64,
    ]
    if record_evidence:
        args.append("--save-report")

    proc = subprocess.Popen(
        args,
        cwd=str(BASE_DIR),
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )

    if not _wait_for_port(port):
        try:
            proc.kill()
        except Exception:
            pass
        raise RuntimeError(f"RBI worker subprocess timed out listening on port {port}")

    reaper = threading.Timer(180.0, terminate_session, args=(session_id,))
    reaper.daemon = True
    reaper.start()

    with _sessions_lock:
        _active_sessions[session_id] = {
            "session_id": session_id,
            "port": port,
            "process": proc,
            "dlp_policy": dlp_policy,
            "timer": reaper,
        }

    logger.info("Spawned worker RBI session %s on %s:%d", session_id, RBI_BIND_HOST, port)
    return {
        "session_id": session_id,
        "port": port,
        "dlp_policy": dlp_policy,
    }


def _cleanup_all_sessions() -> None:
    with _sessions_lock:
        session_ids = list(_active_sessions.keys())
    for sid in session_ids:
        terminate_session(sid)


class _RbiControlHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _is_authorized(self) -> bool:
        provided = self.headers.get("X-Ingest-Secret", "")
        return bool(provided) and hmac.compare_digest(provided, INGEST_SECRET)

    def do_GET(self) -> None:
        if self.path == "/internal/rbi/health":
            if not self._is_authorized():
                self._send_json(403, {"success": False, "error": "FORBIDDEN"})
                return
            with _sessions_lock:
                alive_count = sum(1 for r in _active_sessions.values() if r["process"].poll() is None)
            self._send_json(200, {"success": True, "active_sessions": alive_count})
            return
        self._send_json(404, {"success": False, "error": "NOT_FOUND"})

    def do_POST(self) -> None:
        if not self._is_authorized():
            self._send_json(403, {"success": False, "error": "FORBIDDEN"})
            return

        content_len = int(self.headers.get("Content-Length", "0") or "0")
        raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception:
            self._send_json(400, {"success": False, "error": "INVALID_JSON"})
            return

        if self.path == "/internal/rbi/launch":
            try:
                data = launch_session(payload if isinstance(payload, dict) else {})
                self._send_json(200, {"success": True, "data": data})
            except Exception as exc:
                logger.exception("Failed to launch RBI worker session: %s", exc)
                self._send_json(500, {"success": False, "error": str(exc)})
            return

        if self.path.startswith("/internal/rbi/") and self.path.endswith("/terminate"):
            parts = self.path.strip("/").split("/")
            if len(parts) == 4:
                session_id = parts[2]
                terminated = terminate_session(session_id)
                self._send_json(200, {"success": True, "terminated": terminated})
                return

        self._send_json(404, {"success": False, "error": "NOT_FOUND"})


def start_rbi_control_server(host: str = "0.0.0.0", port: int | None = None) -> ThreadingHTTPServer:
    listen_port = port or int(os.getenv("RBI_CONTROL_PORT", "9220"))
    server = ThreadingHTTPServer((host, listen_port), _RbiControlHandler)
    thread = threading.Thread(target=server.serve_forever, name="rbi-control-http", daemon=True)
    thread.start()
    logger.info("Worker RBI Control Server listening on http://%s:%d", host, listen_port)
    return server


def stop_rbi_control_server(server: ThreadingHTTPServer | None) -> None:
    if server:
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass
    _cleanup_all_sessions()
