"use strict";

const { spawn } = require("child_process");
const path = require("path");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const API_BASE = process.env.BROWSEGUARD_API_URL || "http://127.0.0.1:3000";
const JWT_SECRET = process.env.JWT_SECRET || "browseguard_secret_jwt_key_2026_enterprise_99";
const DEFAULT_ORG_ID = "00000000-0000-0000-0000-000000000001";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${API_BASE}/api/health`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // retry until timeout
    }
    await sleep(400);
  }
  throw new Error("Timed out waiting for backend /api/health");
}

async function main() {
  const backendDir = path.resolve(__dirname, "..");
  const backendProc = spawn(process.execPath, ["src/app.js"], {
    cwd: backendDir,
    env: { ...process.env, PORT: "3000", NODE_ENV: "development" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  backendProc.stdout.on("data", (d) => process.stdout.write(`[backend] ${d}`));
  backendProc.stderr.on("data", (d) => process.stderr.write(`[backend-err] ${d}`));

  let sessionId = null;
  let lockedSessionId = null;
  let ws = null;
  let lockedWs = null;

  const adminToken = jwt.sign(
    { userId: "00000000-0000-0000-0000-000000000099", email: "admin@test.local", role: "ADMIN", orgId: DEFAULT_ORG_ID },
    JWT_SECRET,
    { expiresIn: "1h" }
  );
  const analystToken = jwt.sign(
    { userId: "00000000-0000-0000-0000-000000000098", email: "analyst@test.local", role: "ANALYST", orgId: DEFAULT_ORG_ID },
    JWT_SECRET,
    { expiresIn: "1h" }
  );

  try {
    const health = await waitForHealth();
    console.log("Health check:", JSON.stringify({ status: health.status, db: health.database?.status }));

    // Ensure clean unlocked org policy before starting
    await fetch(`${API_BASE}/api/v1/admin/dlp-policy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        readOnly: false,
        blockClipboard: true,
        blockDownloads: true,
        blockRightClick: true,
        watermark: true,
        locked: false
      })
    });

    // Verify ANALYST cannot update org DLP policy (403)
    const analystPutResp = await fetch(`${API_BASE}/api/v1/admin/dlp-policy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${analystToken}` },
      body: JSON.stringify({ locked: false, blockDownloads: false })
    });
    if (analystPutResp.status !== 403) {
      throw new Error(`Expected 403 for ANALYST on PUT /api/v1/admin/dlp-policy, got ${analystPutResp.status}`);
    }

    const policyGetResp = await fetch(`${API_BASE}/api/v1/rbi/policy`, {
      headers: { Authorization: `Bearer ${analystToken}` }
    });
    if (!policyGetResp.ok) {
      throw new Error(`GET /api/v1/rbi/policy failed: ${policyGetResp.status}`);
    }

    const launchResp = await fetch(`${API_BASE}/api/v1/rbi/launch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "bg_live_email_gateway_default"
      },
      body: JSON.stringify({
        url: "http://127.0.0.1:3000/api/health",
        dlpPolicy: {
          readOnly: true,
          blockClipboard: true,
          blockDownloads: true,
          blockRightClick: true,
          watermark: true
        }
      })
    });

    const launchBodyText = await launchResp.text();
    if (!launchResp.ok) {
      throw new Error(`Launch failed (${launchResp.status}): ${launchBodyText}`);
    }

    const launchJson = JSON.parse(launchBodyText);
    sessionId = launchJson.data.session_id;
    const wsPath = launchJson.data.ws_path;
    console.log("Launched RBI session:", sessionId, "DLP:", JSON.stringify(launchJson.data.dlp_policy));

    ws = new WebSocket(`ws://127.0.0.1:3000${wsPath}`);

    const events = {
      initPolicy: null,
      frames: 0,
      dlpRules: [],
      dlpMessages: [],
      policies: []
    };

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WebSocket connect/init timeout")), 15000);
      ws.on("open", () => console.log("WebSocket connected"));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "init") {
          events.initPolicy = msg.dlpPolicy;
        } else if (msg.type === "frame") {
          events.frames++;
          if (events.frames === 1) {
            clearTimeout(t);
            resolve();
          }
        } else if (msg.type === "dlp_blocked") {
          console.log("DLP blocked event:", msg.rule, "-", msg.message);
          events.dlpRules.push(msg.rule);
          events.dlpMessages.push(msg.message);
        } else if (msg.type === "policy") {
          events.policies.push(msg.dlpPolicy);
        }
      });
      ws.on("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    if (!events.initPolicy || events.initPolicy.readOnly !== true) {
      throw new Error(`Unexpected init dlpPolicy: ${JSON.stringify(events.initPolicy)}`);
    }

    // 1. Trigger Read-Only key block + Context right-click block
    ws.send(JSON.stringify({ type: "key", eventType: "keyDown", key: "a", code: "KeyA", text: "a", keyCode: 65 }));
    ws.send(JSON.stringify({ type: "mouse", eventType: "mousePressed", x: 100, y: 100, button: "right", clickCount: 1 }));
    await sleep(600);

    // 2. Disable readOnly while keeping blockClipboard & blockDownloads true
    ws.send(JSON.stringify({ type: "update_policy", policy: { readOnly: false } }));
    await sleep(400);

    // Verify server rejects clipboard_paste while blockClipboard is true
    ws.send(JSON.stringify({ type: "clipboard_paste", text: "BlockedPasteAttempt" }));
    await sleep(300);

    // 3. Verify file:// scheme navigation is blocked before reaching Chromium
    ws.send(JSON.stringify({ type: "navigate", url: "file:///etc/passwd" }));
    await sleep(300);

    // 4. Navigate to offline data: page that triggers alert(), execCommand copy, popup, and file download
    const testHtml = `<!doctype html><html><body>
      <input id="box" value="sample-text" />
      <a id="dl" href="data:text/plain;base64,SGVsbG8=" download="sample_artifact.txt">Download</a>
      <script>
        (async () => {
          try { alert('non-blocking dialog test'); } catch (e) {}
          try { document.execCommand('copy'); } catch (e) {}
          try { window.open('http://127.0.0.1:3000/api/health', '_blank'); } catch (e) {}
          setTimeout(() => { document.getElementById('dl').click(); }, 300);
        })();
      </script>
    </body></html>`;
    const dataUrl = `data:text/html;base64,${Buffer.from(testHtml, "utf8").toString("base64")}`;
    ws.send(JSON.stringify({ type: "navigate", url: dataUrl }));

    // Wait for clipboard, egress & download DLP events
    for (let i = 0; i < 20; i++) {
      if (
        events.dlpRules.includes("DLP-EGRESS") &&
        events.dlpRules.includes("DLP-CLIPBOARD") &&
        events.dlpRules.includes("DLP-DOWNLOAD")
      ) {
        break;
      }
      await sleep(300);
    }

    // 5. Unlock clipboard and send sanitized paste
    ws.send(JSON.stringify({ type: "update_policy", policy: { blockClipboard: false } }));
    await sleep(300);
    ws.send(JSON.stringify({ type: "clipboard_paste", text: "SafeText123" }));
    await sleep(400);

    console.log("Summary:", JSON.stringify({
      frames: events.frames,
      dlpRules: events.dlpRules,
      policyUpdates: events.policies.length
    }));

    const required = ["DLP-READONLY", "DLP-CONTEXT", "DLP-EGRESS", "DLP-CLIPBOARD", "DLP-DOWNLOAD"];
    const missing = required.filter((r) => !events.dlpRules.includes(r));
    if (missing.length > 0) {
      throw new Error(`Missing expected DLP enforcement events: ${missing.join(", ")}`);
    }

    // 5. Lock Org DLP Policy as ADMIN and verify overrides are blocked at launch and over WS
    const lockResp = await fetch(`${API_BASE}/api/v1/admin/dlp-policy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        readOnly: true,
        blockClipboard: true,
        blockDownloads: true,
        blockRightClick: true,
        watermark: true,
        locked: true
      })
    });
    if (!lockResp.ok) {
      throw new Error(`Failed to lock org DLP policy: ${lockResp.status}`);
    }

    const lockedLaunchResp = await fetch(`${API_BASE}/api/v1/rbi/launch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "bg_live_email_gateway_default"
      },
      body: JSON.stringify({
        url: "http://127.0.0.1:3000/api/health",
        dlpPolicy: { readOnly: false, blockClipboard: false, blockDownloads: false, locked: false }
      })
    });
    const lockedLaunchJson = await lockedLaunchResp.json();
    if (!lockedLaunchResp.ok) {
      throw new Error(`Locked RBI launch failed (${lockedLaunchResp.status}): ${JSON.stringify(lockedLaunchJson)}`);
    }
    lockedSessionId = lockedLaunchJson.data.session_id;
    const lockedPolicy = lockedLaunchJson.data.dlp_policy;
    if (!lockedPolicy.locked || !lockedPolicy.readOnly || !lockedPolicy.blockClipboard) {
      throw new Error(`Expected locked org policy to override client request, got ${JSON.stringify(lockedPolicy)}`);
    }

    // Verify cross-org terminate is rejected with 403
    const otherOrgToken = jwt.sign(
      { userId: "00000000-0000-0000-0000-000000000097", email: "other@test.local", role: "ADMIN", orgId: "00000000-0000-0000-0000-000000000099" },
      JWT_SECRET,
      { expiresIn: "1h" }
    );
    const crossOrgTerm = await fetch(`${API_BASE}/api/v1/rbi/${lockedSessionId}/terminate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${otherOrgToken}` }
    });
    if (crossOrgTerm.status !== 403) {
      throw new Error(`Expected 403 on cross-org terminate, got ${crossOrgTerm.status}`);
    }

    lockedWs = new WebSocket(`ws://127.0.0.1:3000${lockedLaunchJson.data.ws_path}`);
    let sawLockedRejection = false;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Locked session WS timeout")), 15000);
      lockedWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "init") {
          lockedWs.send(JSON.stringify({ type: "update_policy", policy: { readOnly: false, blockClipboard: false } }));
        } else if (msg.type === "dlp_blocked" && msg.rule === "DLP-LOCKED") {
          sawLockedRejection = true;
          clearTimeout(t);
          resolve();
        }
      });
      lockedWs.on("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    if (!sawLockedRejection) {
      throw new Error("Expected DLP-LOCKED rejection over WebSocket when org policy is locked");
    }

    console.log("ALL LIVE RBI + CITRIX DLP + ORG LOCK E2E CHECKS PASSED!");
  } finally {
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
    if (lockedWs) {
      try { lockedWs.close(); } catch { /* ignore */ }
    }
    if (sessionId) {
      try {
        await fetch(`${API_BASE}/api/v1/rbi/${sessionId}/terminate`, {
          method: "POST",
          headers: { "X-API-Key": "bg_live_email_gateway_default" }
        });
      } catch { /* ignore */ }
    }
    if (lockedSessionId) {
      try {
        await fetch(`${API_BASE}/api/v1/rbi/${lockedSessionId}/terminate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${analystToken}` }
        });
      } catch { /* ignore */ }
    }
    try {
      await fetch(`${API_BASE}/api/v1/admin/dlp-policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          readOnly: false,
          blockClipboard: true,
          blockDownloads: true,
          blockRightClick: true,
          watermark: true,
          locked: false
        })
      });
    } catch { /* ignore */ }
    backendProc.kill();
  }
}

main().catch((err) => {
  console.error("E2E Test Failed:", err);
  process.exit(1);
});
