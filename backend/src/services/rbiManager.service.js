"use strict";

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const WebSocket = require("ws");

const INGEST_SECRET = process.env.INGEST_SECRET || "bg_internal_worker_ingest_secret_2026";
const activeSessions = new Map();
let nextPort = 9225;

function getPythonPath() {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  const venvWin = path.resolve(__dirname, "../../../venv/Scripts/python.exe");
  if (fs.existsSync(venvWin)) return venvWin;
  const venvLinux = path.resolve(__dirname, "../../../venv/bin/python");
  if (fs.existsSync(venvLinux)) return venvLinux;
  return process.platform === "win32" ? "python" : "python3";
}

const { query } = require("../config/db");

function getRbiScriptPath() {
  if (process.env.RBI_SCRIPT_PATH) return process.env.RBI_SCRIPT_PATH;
  const relPath = path.resolve(__dirname, "../../../vm-agent/rbi_server.py");
  if (fs.existsSync(relPath)) return relPath;
  const dockerPath = "/app/vm-agent/rbi_server.py";
  if (fs.existsSync(dockerPath)) return dockerPath;
  return relPath;
}

const { DEFAULT_ORG_ID } = require("./analysisRepository");

const DEFAULT_DLP_POLICY = Object.freeze({
  readOnly: false,
  blockClipboard: true,
  blockDownloads: true,
  blockRightClick: true,
  watermark: true,
  locked: false
});

function normalizeDlpPolicy(rawPolicy, fallbackPolicy = DEFAULT_DLP_POLICY) {
  const base = fallbackPolicy && typeof fallbackPolicy === "object" ? fallbackPolicy : DEFAULT_DLP_POLICY;
  const policy = rawPolicy && typeof rawPolicy === "object" ? rawPolicy : {};
  return {
    readOnly: Boolean(policy.readOnly ?? base.readOnly),
    blockClipboard: Boolean(policy.blockClipboard ?? base.blockClipboard),
    blockDownloads: Boolean(policy.blockDownloads ?? base.blockDownloads),
    blockRightClick: Boolean(policy.blockRightClick ?? base.blockRightClick),
    watermark: Boolean(policy.watermark ?? base.watermark),
    locked: Boolean(policy.locked ?? base.locked)
  };
}

async function getOrgDlpPolicy(orgId) {
  const targetOrgId = orgId || DEFAULT_ORG_ID;
  try {
    const res = await query(
      "SELECT rbi_dlp_policy FROM organizations WHERE id = $1 LIMIT 1;",
      [targetOrgId]
    );
    if (res.rows[0]?.rbi_dlp_policy) {
      return normalizeDlpPolicy(res.rows[0].rbi_dlp_policy);
    }
  } catch (err) {
    console.warn("[BrowseGuard RBI] Fallback to default DLP policy:", err.message);
  }
  return { ...DEFAULT_DLP_POLICY };
}

async function updateOrgDlpPolicy(orgId, rawPolicy) {
  const targetOrgId = orgId || DEFAULT_ORG_ID;
  const current = await getOrgDlpPolicy(targetOrgId);
  const nextPolicy = normalizeDlpPolicy(rawPolicy, current);
  await query(
    "UPDATE organizations SET rbi_dlp_policy = $1::jsonb, updated_at = NOW() WHERE id = $2;",
    [JSON.stringify(nextPolicy), targetOrgId]
  );
  return nextPolicy;
}

async function resolveLaunchDlpPolicy(orgId, requestedPolicy) {
  const orgPolicy = await getOrgDlpPolicy(orgId);
  if (orgPolicy.locked) {
    return orgPolicy;
  }
  if (!requestedPolicy || typeof requestedPolicy !== "object") {
    return orgPolicy;
  }
  // Clients cannot self-lock or unlock org enforcement when launching
  return normalizeDlpPolicy({ ...requestedPolicy, locked: false }, orgPolicy);
}

/**
 * Launch an on-demand isolated Remote Browser Isolation (RBI) session.
 */
async function launchRbiSession({ url, sessionId, orgId = DEFAULT_ORG_ID, recordEvidence = true, dlpPolicy = null }) {
  const resolvedOrgId = orgId || DEFAULT_ORG_ID;
  const normalizedPolicy = await resolveLaunchDlpPolicy(resolvedOrgId, dlpPolicy);
  const existing = activeSessions.get(sessionId);
  if (existing && existing.alive) {
    return {
      session_id: sessionId,
      port: existing.port,
      ws_path: `/ws/rbi/${sessionId}`,
      dlp_policy: existing.dlpPolicy || normalizedPolicy
    };
  }

  // Pre-insert analysis record into PostgreSQL so it can be queried by API / frontend
  try {
    await query(
      `INSERT INTO analyses (id, organization_id, submitted_url, status, created_at, started_at)
       VALUES ($1, $2, $3, 'RUNNING', NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET status = 'RUNNING', started_at = NOW()`,
      [sessionId, resolvedOrgId, url]
    );
  } catch (err) {
    console.warn("[BrowseGuard RBI] Note on pre-insert analysis:", err.message);
  }

  // Docker / distributed mode: delegate RBI browser execution to the isolated worker container
  const remoteWorkerUrl = (process.env.RBI_WORKER_URL || "").trim().replace(/\/+$/, "");
  if (remoteWorkerUrl) {
    const resp = await fetch(`${remoteWorkerUrl}/internal/rbi/launch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Secret": INGEST_SECRET
      },
      body: JSON.stringify({
        url,
        sessionId,
        recordEvidence,
        dlpPolicy: normalizedPolicy
      })
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || !body?.data?.port) {
      throw new Error(body?.error || `Remote RBI worker launch failed (HTTP ${resp.status})`);
    }
    const remoteHost = new URL(remoteWorkerUrl).hostname;
    const remotePort = body.data.port;
    const sessionRecord = {
      sessionId,
      orgId: resolvedOrgId,
      port: remotePort,
      remoteHost,
      remoteControlUrl: remoteWorkerUrl,
      alive: true,
      startedAt: Date.now(),
      dlpPolicy: normalizedPolicy
    };
    sessionRecord.reaper = setTimeout(() => {
      console.log(`[BrowseGuard RBI] Reaping idle/abandoned remote session: ${sessionId}`);
      terminateRbiSession(sessionId);
    }, 180000);
    activeSessions.set(sessionId, sessionRecord);

    return {
      session_id: sessionId,
      port: remotePort,
      ws_path: `/ws/rbi/${sessionId}`,
      dlp_policy: normalizedPolicy
    };
  }

  const port = nextPort++;
  if (nextPort > 9350) nextPort = 9225;

  const pythonExec = getPythonPath();
  const scriptPath = getRbiScriptPath();

  console.log(`[BrowseGuard RBI] Spawning interactive browser on port ${port} for session: ${sessionId} (URL: ${url})`);

  const dlpPolicyB64 = Buffer.from(JSON.stringify(normalizedPolicy), "utf8").toString("base64");
  const spawnArgs = [
    scriptPath,
    "--url", url,
    "--port", String(port),
    "--session-id", sessionId,
    "--dlp-policy-b64", dlpPolicyB64
  ];
  if (recordEvidence) {
    spawnArgs.push("--save-report");
  }

  const child = spawn(
    pythonExec,
    spawnArgs,
    {
      cwd: path.resolve(__dirname, "../../../vm-agent"),
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1"
      }
    }
  );

  const sessionRecord = {
    sessionId,
    orgId: resolvedOrgId,
    port,
    process: child,
    alive: true,
    startedAt: Date.now(),
    dlpPolicy: normalizedPolicy
  };

  activeSessions.set(sessionId, sessionRecord);

  child.stdout.on("data", (data) => {
    console.log(`[RBI Worker ${sessionId.slice(0, 8)}] ${data.toString().trim()}`);
  });

  child.stderr.on("data", (data) => {
    console.error(`[RBI Worker Err ${sessionId.slice(0, 8)}] ${data.toString().trim()}`);
  });

  child.on("exit", (code) => {
    console.log(`[RBI Worker ${sessionId.slice(0, 8)}] Exited with code ${code}`);
    if (sessionRecord.reaper) clearTimeout(sessionRecord.reaper);
    sessionRecord.alive = false;
    activeSessions.delete(sessionId);
  });

  // Safety reaper: terminate abandoned interactive sessions after 3 minutes
  sessionRecord.reaper = setTimeout(() => {
    console.log(`[BrowseGuard RBI] Reaping idle/abandoned session: ${sessionId}`);
    terminateRbiSession(sessionId);
  }, 180000);

  // Wait for the Python WebSocket server to be ready
  let ready = false;
  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise((res) => setTimeout(res, 300));
    try {
      const probeWs = new WebSocket(`ws://127.0.0.1:${port}`);
      await new Promise((res, rej) => {
        probeWs.on("open", () => {
          probeWs.close();
          ready = true;
          res();
        });
        probeWs.on("error", rej);
      });
      if (ready) break;
    } catch {}
  }

  if (!ready) {
    child.kill();
    activeSessions.delete(sessionId);
    throw new Error("RBI session initialization timed out waiting for isolated Chromium startup.");
  }

  return {
    session_id: sessionId,
    port,
    ws_path: `/ws/rbi/${sessionId}`,
    dlp_policy: normalizedPolicy
  };
}

/**
 * Bridge incoming client WebSocket to the internal isolated Python browser WebSocket.
 */
function bridgeWebSocketConnection(clientWs, sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session || !session.alive) {
    clientWs.send(JSON.stringify({ type: "error", message: "RBI session not found or expired." }));
    clientWs.close();
    return;
  }

  const targetHost = session.remoteHost || "127.0.0.1";
  const targetWs = new WebSocket(`ws://${targetHost}:${session.port}`);
  const pendingClientMessages = [];

  targetWs.on("open", () => {
    console.log(`[BrowseGuard RBI] Bridge established for session ${sessionId}`);
    while (pendingClientMessages.length > 0 && targetWs.readyState === WebSocket.OPEN) {
      const { data, isBinary } = pendingClientMessages.shift();
      targetWs.send(data, { binary: isBinary });
    }
  });

  // Python Screencast Frames -> Frontend Client (preserve text frame vs binary so browser receives JSON string)
  targetWs.on("message", (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  // Frontend User Inputs -> Python Isolated Browser
  clientWs.on("message", (data, isBinary) => {
    if (targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(data, { binary: isBinary });
    } else if (targetWs.readyState === WebSocket.CONNECTING) {
      pendingClientMessages.push({ data, isBinary });
    }
  });

  clientWs.on("close", () => {
    console.log(`[BrowseGuard RBI] Frontend client disconnected for ${sessionId}`);
    if (targetWs.readyState === WebSocket.OPEN) {
      targetWs.close();
    } else if (targetWs.readyState === WebSocket.CONNECTING) {
      targetWs.terminate();
    }
  });

  targetWs.on("close", () => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close();
    }
  });

  targetWs.on("error", (err) => {
    console.error(`[BrowseGuard RBI] Bridge target error:`, err.message);
  });
}

function canAccessRbiSession(sessionId, orgId) {
  const session = activeSessions.get(sessionId);
  if (!session) return true;
  if (!orgId || !session.orgId) return true;
  return String(session.orgId) === String(orgId);
}

async function terminateRbiSession(sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session) return false;

  if (session.reaper) clearTimeout(session.reaper);
  activeSessions.delete(sessionId);

  if (session.remoteControlUrl) {
    try {
      const resp = await fetch(
        `${session.remoteControlUrl}/internal/rbi/${encodeURIComponent(sessionId)}/terminate`,
        {
          method: "POST",
          headers: { "X-Ingest-Secret": INGEST_SECRET }
        }
      );
      const data = await resp.json().catch(() => ({}));
      return Boolean(data?.terminated ?? resp.ok);
    } catch (err) {
      console.warn(`[BrowseGuard RBI] Remote terminate note for ${sessionId}:`, err.message);
      return false;
    }
  }

  if (session.process) {
    session.process.kill();
    return true;
  }
  return false;
}

function isRbiSessionActive(sessionId) {
  const session = activeSessions.get(sessionId);
  return Boolean(session && session.alive);
}

module.exports = {
  DEFAULT_DLP_POLICY,
  launchRbiSession,
  bridgeWebSocketConnection,
  terminateRbiSession,
  canAccessRbiSession,
  isRbiSessionActive,
  normalizeDlpPolicy,
  getOrgDlpPolicy,
  updateOrgDlpPolicy,
  resolveLaunchDlpPolicy
};
