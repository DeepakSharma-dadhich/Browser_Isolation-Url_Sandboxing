"use strict";

const { spawn } = require("child_process");
const path = require("path");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const API_BASE = "http://127.0.0.1:3000";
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
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error("Timed out waiting for backend /api/health");
}

async function main() {
  const repoRoot = path.resolve(__dirname, "../..");
  const pythonPath = path.join(repoRoot, "venv", "Scripts", "python.exe");
  const vmAgentDir = path.join(repoRoot, "vm-agent");
  const backendDir = path.join(repoRoot, "backend");

  const workerCtrl = spawn(
    pythonPath,
    ["-c", "import time; from rbi_control_server import start_rbi_control_server; s = start_rbi_control_server('127.0.0.1', 9220); time.sleep(60)"],
    {
      cwd: vmAgentDir,
      env: { ...process.env, PYTHONUNBUFFERED: "1", RBI_BIND_HOST: "127.0.0.1" },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  workerCtrl.stdout.on("data", (d) => process.stdout.write(`[worker-ctrl] ${d}`));
  workerCtrl.stderr.on("data", (d) => process.stderr.write(`[worker-ctrl-err] ${d}`));

  await sleep(1200);

  const backendProc = spawn(process.execPath, ["src/app.js"], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: "3000",
      NODE_ENV: "production",
      RBI_WORKER_URL: "http://127.0.0.1:9220"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  backendProc.stdout.on("data", (d) => process.stdout.write(`[backend] ${d}`));
  backendProc.stderr.on("data", (d) => process.stderr.write(`[backend-err] ${d}`));

  const adminToken = jwt.sign(
    { userId: "00000000-0000-0000-0000-000000000099", email: "admin@test.local", role: "ADMIN", orgId: DEFAULT_ORG_ID },
    JWT_SECRET,
    { expiresIn: "1h" }
  );

  let sessionId = null;
  let ws = null;

  try {
    const health = await waitForHealth();
    console.log("Health:", JSON.stringify({ status: health.status, db: health.database?.status }));

    // Launch via delegated worker
    const launchResp = await fetch(`${API_BASE}/api/v1/rbi/launch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "bg_live_email_gateway_default"
      },
      body: JSON.stringify({ url: "https://example.com" })
    });
    const launchJson = await launchResp.json();
    if (!launchResp.ok) {
      throw new Error(`Delegated launch failed: ${JSON.stringify(launchJson)}`);
    }
    sessionId = launchJson.data.session_id;
    console.log("Delegated launch OK:", sessionId, "port:", launchJson.data.port);

    // 1. Confirm unauthenticated WS is rejected in NODE_ENV=production
    const unauthRejected = await new Promise((resolve) => {
      const badWs = new WebSocket(`ws://127.0.0.1:3000${launchJson.data.ws_path}`);
      badWs.on("unexpected-response", (_req, res) => {
        resolve(res.statusCode === 401);
      });
      badWs.on("error", () => resolve(true));
      badWs.on("open", () => {
        badWs.close();
        resolve(false);
      });
    });
    if (!unauthRejected) {
      throw new Error("Expected unauthenticated WS connection to be rejected in production mode");
    }
    console.log("Unauthenticated WS rejected (401) in production mode ✓");

    // 2. Confirm authenticated WS (?token=...) connects and receives frames from delegated worker
    ws = new WebSocket(`ws://127.0.0.1:3000${launchJson.data.ws_path}?token=${encodeURIComponent(adminToken)}`);
    let gotInit = false;
    let gotFrame = false;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Delegated WS stream timeout")), 15000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "init") gotInit = true;
        if (msg.type === "frame") {
          gotFrame = true;
          clearTimeout(t);
          resolve();
        }
      });
      ws.on("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
    if (!gotInit || !gotFrame) {
      throw new Error(`Expected init and frame from delegated worker (gotInit=${gotInit}, gotFrame=${gotFrame})`);
    }
    console.log("Authenticated WS stream received init + live frame from delegated worker ✓");

    // 3. Terminate delegated session
    ws.close();
    ws = null;
    const termResp = await fetch(`${API_BASE}/api/v1/rbi/${sessionId}/terminate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const termJson = await termResp.json();
    if (!termResp.ok || !termJson.terminated) {
      throw new Error(`Expected remote terminate=true, got ${JSON.stringify(termJson)}`);
    }
    sessionId = null;
    console.log("Delegated worker session terminated cleanly ✓");
    console.log("ALL DOCKER WORKER DELEGATION + PRODUCTION WS AUTH TESTS PASSED!");
  } finally {
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
    if (sessionId) {
      try {
        await fetch(`${API_BASE}/api/v1/rbi/${sessionId}/terminate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` }
        });
      } catch { /* ignore */ }
    }
    backendProc.kill();
    workerCtrl.kill();
  }
}

main().catch((err) => {
  console.error("Delegation Test Failed:", err);
  process.exit(1);
});
