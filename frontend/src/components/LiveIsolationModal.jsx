import { useEffect, useRef, useState, useCallback } from "react";
import { buildAuthenticatedWsUrl } from "../utils/wsUrl";

/**
 * Interactive Remote Browser Isolation (RBI) Player Modal.
 *
 * Renders real-time JPEG screencast frames from the isolated Chromium worker,
 * intercepts and dispatches mouse/wheel/keyboard events over WebSockets,
 * completely isolating the user from malicious scripts and zero-day browser exploits.
 */
export default function LiveIsolationModal({ initialUrl, targetUrl, currentUser, onClose }) {
  const effectiveUrl = (initialUrl || targetUrl || "").toString().trim() || "https://example.com";
  const [currentUrl, setCurrentUrl] = useState(effectiveUrl);
  const [pageTitle, setPageTitle] = useState("Initializing Isolated Browser...");
  const [status, setStatus] = useState("connecting"); // "connecting" | "active" | "error" | "terminated"
  const [errorMessage, setErrorMessage] = useState("");
  const [fps, setFps] = useState(0);
  const [timeLeft, setTimeLeft] = useState(120);
  const [dlpPolicy, setDlpPolicy] = useState({
    readOnly: false,
    blockClipboard: true,
    blockDownloads: true,
    blockRightClick: true,
    watermark: true,
    locked: false
  });
  const [dlpAlert, setDlpAlert] = useState(null);
  const [dlpBlockedCount, setDlpBlockedCount] = useState(0);
  const [savingReport, setSavingReport] = useState(false);

  const canvasRef = useRef(null);
  const wsRef = useRef(null);
  const frameCountRef = useRef(0);
  const lastFpsTimeRef = useRef(0);
  const imgRef = useRef(new Image());
  const sessionIdRef = useRef("");
  const isMountedRef = useRef(true);
  const dlpPolicyRef = useRef(dlpPolicy);
  const dlpToastTimerRef = useRef(null);

  useEffect(() => {
    dlpPolicyRef.current = dlpPolicy;
  }, [dlpPolicy]);

  const analystLabel =
    currentUser?.email || currentUser?.fullName || currentUser?.full_name || "SOC ANALYST";

  const showDlpToast = useCallback((rule, message, increment = true) => {
    if (increment) {
      setDlpBlockedCount((prev) => prev + 1);
    }
    setDlpAlert({ rule, message });
    if (dlpToastTimerRef.current) {
      clearTimeout(dlpToastTimerRef.current);
    }
    dlpToastTimerRef.current = setTimeout(() => {
      setDlpAlert(null);
    }, 3800);
  }, []);

  const drawWatermark = useCallback((ctx, width, height) => {
    const sid = sessionIdRef.current ? sessionIdRef.current.slice(0, 14) : "RBI-ISOLATED";
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ") + "Z";
    const watermarkText = `${analystLabel} • ${sid} • ${stamp} • ZERO-TRUST DLP`;

    ctx.save();
    ctx.font = "600 13px ui-monospace, SFMono-Regular, monospace";
    ctx.fillStyle = "rgba(148, 163, 184, 0.16)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.translate(width / 2, height / 2);
    ctx.rotate(-0.42);
    for (let y = -height; y <= height; y += 170) {
      for (let x = -width; x <= width; x += 460) {
        ctx.fillText(watermarkText, x, y);
      }
    }
    ctx.restore();
  }, [analystLabel]);

  // Countdown timer for interactive isolation
  useEffect(() => {
    if (status !== "active") return;
    const interval = setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [status]);

  const handleExtendTime = () => {
    setTimeLeft((prev) => prev + 60);
  };

  const urlToLaunchRef = useRef(effectiveUrl);

  useEffect(() => {
    urlToLaunchRef.current = currentUrl || effectiveUrl;
  }, [currentUrl, effectiveUrl]);

  const getAuthHeaders = useCallback(() => {
    const token = localStorage.getItem("bg_jwt_token");
    const params = new URLSearchParams(window.location.search);
    const extToken = params.get("ext_token") || params.get("token") || localStorage.getItem("bg_ext_token") || "";
    return token
      ? { Authorization: `Bearer ${token}` }
      : (extToken ? { "X-Extension-Token": extToken } : {});
  }, []);

  const initSession = useCallback(async (urlToLaunch) => {
    try {
      await Promise.resolve();
      if (!isMountedRef.current) return;
      setStatus("connecting");
      setErrorMessage("");

      let target = (urlToLaunch || urlToLaunchRef.current || "https://example.com").toString().trim();
      if (!target) {
        target = "https://example.com";
      }
      if (!/^https?:\/\//i.test(target)) {
        target = `https://${target}`;
      }
      setCurrentUrl(target);
      urlToLaunchRef.current = target;

      const authHeaders = getAuthHeaders();

      // Terminate any previous session before launching a new one
      if (sessionIdRef.current) {
        fetch(`/api/v1/rbi/${sessionIdRef.current}/terminate`, {
          method: "POST",
          headers: authHeaders
        }).catch(() => {});
        sessionIdRef.current = "";
      }
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // Ignore WebSocket close errors during teardown
        }
        wsRef.current = null;
      }

      const resp = await fetch("/api/v1/rbi/launch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders
        },
        body: JSON.stringify({ url: target, dlpPolicy: dlpPolicyRef.current })
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error?.message || errData.error || `HTTP ${resp.status}`);
      }

      const data = await resp.json();
      if (!isMountedRef.current) return;

      sessionIdRef.current = data.data.session_id;
      if (data.data.dlp_policy) {
        setDlpPolicy(data.data.dlp_policy);
      }

      // Connect WebSocket (with auth token and environment-aware host)
      const wsUrl = buildAuthenticatedWsUrl(data.data.ws_path);
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!isMountedRef.current) return;
        setStatus("active");
      };

      ws.onmessage = async (event) => {
        if (!isMountedRef.current) return;
        try {
          const rawText = event.data instanceof Blob ? await event.data.text() : event.data;
          const msg = JSON.parse(rawText);
          if (msg.type === "frame" && msg.data) {
            frameCountRef.current++;
            const now = Date.now();
            if (!lastFpsTimeRef.current) {
              lastFpsTimeRef.current = now;
            } else if (now - lastFpsTimeRef.current >= 1000) {
              setFps(frameCountRef.current);
              frameCountRef.current = 0;
              lastFpsTimeRef.current = now;
            }

            if (msg.url) setCurrentUrl(msg.url);
            if (msg.title) setPageTitle(msg.title);

            // Render frame to canvas (plus Citrix-style session watermark if enabled)
            const canvas = canvasRef.current;
            if (canvas) {
              const ctx = canvas.getContext("2d");
              imgRef.current.onload = () => {
                ctx.drawImage(imgRef.current, 0, 0, canvas.width, canvas.height);
                if (dlpPolicyRef.current.watermark) {
                  drawWatermark(ctx, canvas.width, canvas.height);
                }
              };
              imgRef.current.src = `data:image/jpeg;base64,${msg.data}`;
            }
          } else if (msg.type === "init") {
            if (msg.dlpPolicy) {
              setDlpPolicy(msg.dlpPolicy);
            }
          } else if (msg.type === "policy") {
            if (msg.dlpPolicy) {
              setDlpPolicy(msg.dlpPolicy);
            }
          } else if (msg.type === "dlp_blocked") {
            showDlpToast(msg.rule || "DLP-POLICY", msg.message || "Action blocked by DLP policy.", true);
          } else if (msg.type === "completed") {
            setSavingReport(false);
            showDlpToast(
              "FORENSIC-SAVED",
              `Report saved to PostgreSQL (Verdict: ${msg.verdict || "UNKNOWN"}, Score: ${msg.risk_score ?? 0})`,
              false
            );
          } else if (msg.type === "state") {
            if (msg.url) setCurrentUrl(msg.url);
            if (msg.title) setPageTitle(msg.title);
          }
        } catch (e) {
          console.error("Frame parse error:", e);
        }
      };

      ws.onerror = (e) => {
        console.error("RBI WebSocket Error:", e);
        if (isMountedRef.current) {
          setStatus("error");
          setErrorMessage("WebSocket connection to isolation sandbox failed.");
        }
      };

      ws.onclose = () => {
        if (isMountedRef.current) {
          setStatus((prev) => (prev === "error" ? "error" : "terminated"));
        }
      };
    } catch (err) {
      if (!isMountedRef.current) return;
      setStatus("error");
      setErrorMessage(err.message || "Failed to initialize isolation sandbox.");
    }
  }, [drawWatermark, showDlpToast, getAuthHeaders]);

  // Start session on mount ONLY
  useEffect(() => {
    isMountedRef.current = true;
    const launchTimer = setTimeout(() => {
      if (isMountedRef.current) {
        initSession(effectiveUrl);
      }
    }, 0);

    return () => {
      clearTimeout(launchTimer);
      isMountedRef.current = false;
      if (dlpToastTimerRef.current) {
        clearTimeout(dlpToastTimerRef.current);
      }
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // Ignore WebSocket close errors on unmount
        }
      }
      if (sessionIdRef.current) {
        fetch(`/api/v1/rbi/${sessionIdRef.current}/terminate`, {
          method: "POST",
          headers: getAuthHeaders()
        }).catch(() => {});
      }
    };
  }, [effectiveUrl, initSession, getAuthHeaders]);

  // Translate client canvas coordinates to isolated viewport coordinates (1280x800)
  const getCanvasCoords = useCallback((e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = 1280 / rect.width;
    const scaleY = 800 / rect.height;
    return {
      x: Math.round((e.clientX - rect.left) * scaleX),
      y: Math.round((e.clientY - rect.top) * scaleY)
    };
  }, []);

  // Mouse handlers
  const handleMouseDown = useCallback((e) => {
    if (status !== "active" || !wsRef.current) return;
    if (e.button === 2 && (dlpPolicy.blockRightClick || dlpPolicy.readOnly)) {
      e.preventDefault();
      showDlpToast("DLP-CONTEXT", "Right-click context menu is disabled by Citrix DLP policy.");
      return;
    }
    const { x, y } = getCanvasCoords(e);
    const buttonMap = ["left", "middle", "right"];
    wsRef.current.send(JSON.stringify({
      type: "mouse",
      eventType: "mousePressed",
      x,
      y,
      button: buttonMap[e.button] || "left",
      clickCount: 1
    }));
  }, [status, getCanvasCoords, dlpPolicy.blockRightClick, dlpPolicy.readOnly, showDlpToast]);

  const handleMouseUp = useCallback((e) => {
    if (status !== "active" || !wsRef.current) return;
    if (e.button === 2 && (dlpPolicy.blockRightClick || dlpPolicy.readOnly)) {
      e.preventDefault();
      return;
    }
    const { x, y } = getCanvasCoords(e);
    const buttonMap = ["left", "middle", "right"];
    wsRef.current.send(JSON.stringify({
      type: "mouse",
      eventType: "mouseReleased",
      x,
      y,
      button: buttonMap[e.button] || "left",
      clickCount: 1
    }));
  }, [status, getCanvasCoords, dlpPolicy.blockRightClick, dlpPolicy.readOnly]);

  const handleMouseMove = useCallback((e) => {
    if (status !== "active" || !wsRef.current) return;
    const { x, y } = getCanvasCoords(e);
    wsRef.current.send(JSON.stringify({
      type: "mouse",
      eventType: "mouseMoved",
      x,
      y,
      button: "none",
      clickCount: 0
    }));
  }, [status, getCanvasCoords]);

  const handleWheel = useCallback((e) => {
    if (status !== "active" || !wsRef.current) return;
    e.preventDefault();
    const { x, y } = getCanvasCoords(e);
    wsRef.current.send(JSON.stringify({
      type: "wheel",
      x,
      y,
      deltaX: e.deltaX,
      deltaY: e.deltaY
    }));
  }, [status, getCanvasCoords]);

  const sendSanitizedPaste = useCallback(async () => {
    if (status !== "active" || !wsRef.current) return;
    if (dlpPolicy.readOnly) {
      showDlpToast("DLP-READONLY", "Read-Only Mode active: clipboard paste is blocked.");
      return;
    }
    if (dlpPolicy.blockClipboard) {
      showDlpToast("DLP-CLIPBOARD", "Citrix DLP: Clipboard paste is blocked in this session.");
      return;
    }
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = window.prompt("Enter plain text to paste into isolated browser (HTML/scripts stripped):") || "";
    }
    if (text) {
      wsRef.current.send(JSON.stringify({ type: "clipboard_paste", text }));
    }
  }, [status, dlpPolicy.readOnly, dlpPolicy.blockClipboard, showDlpToast]);

  const handleKeyDown = useCallback((e) => {
    if (status !== "active" || !wsRef.current) return;
    if (e.ctrlKey || e.metaKey) {
      const lower = e.key.toLowerCase();
      if (lower === "v") {
        e.preventDefault();
        sendSanitizedPaste();
        return;
      }
      if (["c", "x", "s", "p"].includes(lower)) {
        e.preventDefault();
        showDlpToast("DLP-CLIPBOARD", "Citrix DLP: Copy, Cut, Save & Print are disabled.");
        return;
      }
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (dlpPolicy.readOnly) {
      e.preventDefault();
      showDlpToast("DLP-READONLY", "Read-Only Mode active: keyboard input is blocked.");
      return;
    }
    wsRef.current.send(JSON.stringify({
      type: "key",
      eventType: "keyDown",
      key: e.key,
      code: e.code,
      text: e.key.length === 1 ? e.key : "",
      keyCode: e.keyCode
    }));
  }, [status, dlpPolicy.readOnly, sendSanitizedPaste, showDlpToast]);

  const togglePolicyFlag = useCallback((key) => {
    if (dlpPolicyRef.current.locked) {
      showDlpToast("DLP-LOCKED", "Organization DLP policy is locked by Administrator.");
      return;
    }
    const nextValue = !dlpPolicyRef.current[key];
    const nextPolicy = { ...dlpPolicyRef.current, [key]: nextValue };
    setDlpPolicy(nextPolicy);

    if (status === "active" && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: "update_policy",
        policy: { [key]: nextValue }
      }));
    }

    if (key === "watermark") {
      const canvas = canvasRef.current;
      if (canvas && imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
        const ctx = canvas.getContext("2d");
        ctx.drawImage(imgRef.current, 0, 0, canvas.width, canvas.height);
        if (nextValue) {
          drawWatermark(ctx, canvas.width, canvas.height);
        }
      }
    }
  }, [status, drawWatermark, showDlpToast]);

  const handleSaveForensicReport = useCallback(() => {
    if (status !== "active" || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    setSavingReport(true);
    wsRef.current.send(JSON.stringify({ type: "finish_analysis" }));
  }, [status]);

  const handleViewportClipboardEvent = useCallback((evtType, e) => {
    e.preventDefault();
    if (evtType === "paste" && !dlpPolicy.blockClipboard && !dlpPolicy.readOnly) {
      const pasted = e.clipboardData?.getData("text/plain") || "";
      if (pasted && status === "active" && wsRef.current) {
        wsRef.current.send(JSON.stringify({ type: "clipboard_paste", text: pasted }));
      }
      return;
    }
    showDlpToast(
      dlpPolicy.readOnly ? "DLP-READONLY" : "DLP-CLIPBOARD",
      `Citrix DLP: ${evtType.toUpperCase()} operation is blocked in isolated view.`
    );
  }, [dlpPolicy.blockClipboard, dlpPolicy.readOnly, status, showDlpToast]);

  const handleContextMenu = useCallback((e) => {
    if (dlpPolicy.blockRightClick || dlpPolicy.readOnly) {
      e.preventDefault();
      showDlpToast("DLP-CONTEXT", "Context menu & image saving are disabled by DLP policy.");
    }
  }, [dlpPolicy.blockRightClick, dlpPolicy.readOnly, showDlpToast]);

  const handleBack = () => {
    if (status === "active" && wsRef.current) {
      wsRef.current.send(JSON.stringify({ type: "back" }));
    }
  };

  const handleForward = () => {
    if (status === "active" && wsRef.current) {
      wsRef.current.send(JSON.stringify({ type: "forward" }));
    }
  };

  const handleNavigateSubmit = (e) => {
    e.preventDefault();
    let target = (currentUrl || "").trim();
    if (!target) return;
    if (!target.startsWith("http://") && !target.startsWith("https://")) {
      target = "https://" + target;
      setCurrentUrl(target);
    }
    if (status === "active" && wsRef.current) {
      wsRef.current.send(JSON.stringify({ type: "navigate", url: target }));
    } else {
      initSession(target);
    }
  };

  const handleReload = () => {
    if (status === "active" && wsRef.current) {
      wsRef.current.send(JSON.stringify({ type: "reload" }));
    }
  };

  return (
    <div className="rbi-modal-overlay">
      <div className="rbi-window">
        {/* Top Control Bar */}
        <header className="rbi-header">
          <div className="rbi-title-group">
            <span className="rbi-shield-icon">🛡️</span>
            <div>
              <div className="rbi-heading">BrowseGuard Remote Browser Isolation (RBI)</div>
              <div className="rbi-subheading">{pageTitle}</div>
            </div>
          </div>

          <div className="rbi-badges">
            <span className="rbi-badge live">● {status === "active" ? `LIVE (${fps} FPS)` : status.toUpperCase()}</span>
            <span
              className="rbi-badge"
              style={{
                background: timeLeft < 30 ? "rgba(220, 38, 38, 0.25)" : "rgba(37, 99, 235, 0.2)",
                color: timeLeft < 30 ? "#fca5a5" : "#60a5fa",
                borderColor: timeLeft < 30 ? "#dc2626" : "rgba(59, 130, 246, 0.4)",
                fontWeight: 700
              }}
            >
              ⏱️ {Math.floor(timeLeft / 60)}:{(timeLeft % 60).toString().padStart(2, "0")}
            </span>
            <button
              type="button"
              className="rbi-nav-btn"
              onClick={handleExtendTime}
              style={{
                padding: "2px 8px",
                fontSize: "0.75rem",
                borderRadius: "4px",
                background: "#0284c7",
                color: "#fff",
                fontWeight: 700
              }}
              title="Add 60 seconds to interactive isolation session"
            >
              +60s Extend
            </button>
            <span className="rbi-badge secure">🔒 Zero-Trust Stream</span>
            <span className="rbi-badge filter">🛡️ SSRF Egress Filter: Active</span>
          </div>

          <button type="button" className="rbi-close-btn" onClick={onClose}>
            ✕ Exit Isolation
          </button>
        </header>

        {/* Browser Nav Address Bar */}
        <div className="rbi-nav-bar" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <button
            type="button"
            className="rbi-nav-btn"
            onClick={handleBack}
            title="Go Back"
            style={{ padding: "4px 10px", fontSize: "0.85rem", cursor: "pointer" }}
          >
            ◀
          </button>
          <button
            type="button"
            className="rbi-nav-btn"
            onClick={handleForward}
            title="Go Forward"
            style={{ padding: "4px 10px", fontSize: "0.85rem", cursor: "pointer" }}
          >
            ▶
          </button>
          <button
            type="button"
            className="rbi-nav-btn"
            onClick={handleReload}
            title="Reload page"
            style={{ padding: "4px 10px", fontSize: "0.85rem", cursor: "pointer" }}
          >
            🔄
          </button>
          <form className="rbi-url-form" onSubmit={handleNavigateSubmit} style={{ flex: 1, display: "flex", gap: "6px" }}>
            <input
              type="text"
              className="rbi-url-input"
              value={currentUrl}
              onChange={(e) => setCurrentUrl(e.target.value)}
              placeholder="Enter destination URL..."
              autoComplete="off"
            />
            <button type="submit" className="rbi-go-btn" style={{ cursor: "pointer", fontWeight: 700 }}>
              Navigate ➔
            </button>
          </form>
        </div>

        {/* Citrix-Style DLP & Isolation Policy Bar */}
        <div className="rbi-dlp-bar">
          <div className="rbi-dlp-controls">
            <span className="rbi-dlp-label">DLP Policy</span>
            {dlpPolicy.locked && (
              <span className="rbi-dlp-pill warn" title="Organization Administrator has locked DLP settings">
                🔐 Org-Locked
              </span>
            )}
            <button
              type="button"
              className={`rbi-dlp-pill ${dlpPolicy.readOnly ? "warn" : "enforced"}`}
              onClick={() => togglePolicyFlag("readOnly")}
              title={dlpPolicy.locked ? "Locked by Organization Administrator" : "Toggle Read-Only mode (blocks typing, form submission, and right-click)"}
            >
              {dlpPolicy.readOnly ? "👁️ Read-Only: ON" : "⌨️ Mode: Interactive"}
            </button>
            <button
              type="button"
              className={`rbi-dlp-pill ${dlpPolicy.blockClipboard ? "enforced" : "warn"}`}
              onClick={() => togglePolicyFlag("blockClipboard")}
              title={dlpPolicy.locked ? "Locked by Organization Administrator" : "Toggle Citrix-style Clipboard Isolation"}
            >
              {dlpPolicy.blockClipboard ? "🔒 Clipboard: Blocked" : "📋 Clipboard: Sanitized Paste"}
            </button>
            {!dlpPolicy.blockClipboard && !dlpPolicy.readOnly && (
              <button
                type="button"
                className="rbi-dlp-pill action"
                onClick={sendSanitizedPaste}
                title="Paste plain text safely into the isolated browser"
              >
                📥 Paste Plain Text
              </button>
            )}
            <button
              type="button"
              className={`rbi-dlp-pill ${dlpPolicy.blockDownloads ? "enforced" : "warn"}`}
              onClick={() => togglePolicyFlag("blockDownloads")}
              title={dlpPolicy.locked ? "Locked by Organization Administrator" : "Cancel all remote file downloads before touching disk"}
            >
              {dlpPolicy.blockDownloads ? "🚫 Downloads: Blocked" : "⬇️ Downloads: Allowed"}
            </button>
            <button
              type="button"
              className={`rbi-dlp-pill ${dlpPolicy.blockRightClick ? "enforced" : "warn"}`}
              onClick={() => togglePolicyFlag("blockRightClick")}
              title={dlpPolicy.locked ? "Locked by Organization Administrator" : "Disable right-click context menu & canvas saving"}
            >
              {dlpPolicy.blockRightClick ? "🖱️ Right-Click: Blocked" : "🖱️ Right-Click: Allowed"}
            </button>
            <button
              type="button"
              className={`rbi-dlp-pill ${dlpPolicy.watermark ? "enforced" : ""}`}
              onClick={() => togglePolicyFlag("watermark")}
              title={dlpPolicy.locked ? "Locked by Organization Administrator" : "Toggle user/session watermark overlay on streamed pixels"}
            >
              {dlpPolicy.watermark ? "💧 Watermark: ON" : "💧 Watermark: OFF"}
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              className="rbi-dlp-pill action"
              disabled={status !== "active" || savingReport}
              onClick={handleSaveForensicReport}
              title="Run forensic threat analyzer on this RBI session and save report to PostgreSQL"
            >
              {savingReport ? "⏳ Saving Report..." : "📊 Save Forensic Report"}
            </button>
            <span className="rbi-dlp-counter" title="Total DLP policy violations intercepted in this session">
              🛡️ DLP Blocked: {dlpBlockedCount}
            </span>
          </div>
        </div>

        {/* Viewport Canvas */}
        <div
          className="rbi-viewport"
          onWheel={handleWheel}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onCopy={(e) => handleViewportClipboardEvent("copy", e)}
          onCut={(e) => handleViewportClipboardEvent("cut", e)}
          onPaste={(e) => handleViewportClipboardEvent("paste", e)}
          onContextMenu={handleContextMenu}
        >
          {dlpAlert && (
            <div className="rbi-dlp-toast" role="status">
              <span>🛡️ [{dlpAlert.rule}]</span>
              <span>{dlpAlert.message}</span>
            </div>
          )}
          {status === "connecting" && (
            <div className="rbi-loading-curtain">
              <div className="spinner"></div>
              <h3>Initializing Isolated Chromium Sandbox...</h3>
              <p>Spinning up isolated browser process with fail-closed network filters.</p>
            </div>
          )}

          {status === "error" && (
            <div className="rbi-loading-curtain error">
              <span style={{ fontSize: "3rem" }}>⚠️</span>
              <h3>Unable to Connect to Isolation Sandbox</h3>
              <p>{errorMessage}</p>
              <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => initSession(currentUrl)}
                  style={{
                    background: "linear-gradient(135deg, #0ea5e9, #00e5ff)",
                    color: "#060d1b",
                    fontWeight: 800,
                    border: "none",
                    boxShadow: "0 0 12px rgba(0, 229, 255, 0.3)"
                  }}
                >
                  🔄 Retry Launch
                </button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={onClose}
                  style={{
                    background: "rgba(30, 41, 59, 0.8)",
                    border: "1px solid rgba(255, 255, 255, 0.2)",
                    color: "#cbd5e1"
                  }}
                >
                  Close Window
                </button>
              </div>
            </div>
          )}

          {status === "terminated" && (
            <div className="rbi-loading-curtain">
              <span style={{ fontSize: "3rem" }}>🔒</span>
              <h3>Isolation Session Terminated</h3>
              <p>The remote sandbox process has been cleanly destroyed.</p>
              <button type="button" className="primary-button" onClick={onClose} style={{ marginTop: "16px" }}>
                Close Window
              </button>
            </div>
          )}

          <canvas
            ref={canvasRef}
            width={1280}
            height={800}
            className={`rbi-canvas${dlpPolicy.readOnly ? " read-only" : ""}`}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onMouseMove={handleMouseMove}
            onContextMenu={handleContextMenu}
          />
        </div>

        {/* Footer info banner */}
        <footer className="rbi-footer">
          <span>
            🛡️ <strong>Zero Attack Surface:</strong> Active web code is executing inside an isolated container. Your endpoint only receives safe JPEG screencast pixels
            {dlpPolicy.blockClipboard ? " with copy/paste & downloads locked." : "."}
          </span>
          <span className="rbi-resolution">Resolution: 1280 × 800</span>
        </footer>
      </div>
    </div>
  );
}
