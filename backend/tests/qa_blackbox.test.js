"use strict";

const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const API = "http://127.0.0.1:3000";
const SECRET = process.env.JWT_SECRET;
const INGEST = process.env.INGEST_SECRET || "bg_internal_worker_ingest_secret_2026";
const ORG = "00000000-0000-0000-0000-000000000001";

const adminTok = jwt.sign(
  { userId: "00000000-0000-0000-0000-000000000099", email: "qa-admin@test.local", role: "ADMIN", orgId: ORG },
  SECRET,
  { expiresIn: "1h" }
);
const analystTok = jwt.sign(
  { userId: "00000000-0000-0000-0000-000000000098", email: "qa-analyst@test.local", role: "ANALYST", orgId: ORG },
  SECRET,
  { expiresIn: "1h" }
);
const otherOrgTok = jwt.sign(
  { userId: "00000000-0000-0000-0000-000000000097", email: "qa-other@test.local", role: "ADMIN", orgId: "00000000-0000-0000-0000-000000000099" },
  SECRET,
  { expiresIn: "1h" }
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error("FAIL: " + msg);
};

async function run() {
  let sid1 = null;
  let sid2 = null;
  const check = async (name, fn) => {
    await fn();
    console.log("PASS:", name);
  };

  try {
    await check("BB-01 Backend Health + DB Connected", async () => {
      const r = await fetch(API + "/api/health");
      const j = await r.json();
      assert(r.status === 200 && j.status === "healthy" && j.database.status === "connected", JSON.stringify(j));
    });

    await check("BB-02 Frontend Vite Serving on :5173", async () => {
      const r = await fetch("http://127.0.0.1:5173/");
      const t = await r.text();
      assert(r.status === 200 && t.includes("BrowseGuard"), "Missing BrowseGuard HTML");
    });

    await check("BB-03 Worker Control Auth (:9220 rejects missing secret, allows valid)", async () => {
      const bad = await fetch("http://127.0.0.1:9220/internal/rbi/health");
      const ok = await fetch("http://127.0.0.1:9220/internal/rbi/health", {
        headers: { "X-Ingest-Secret": INGEST }
      });
      assert(bad.status === 403 && ok.status === 200, `${bad.status}/${ok.status}`);
    });

    await check("BB-04 Admin DLP RBAC (401 anon, 403 analyst, 200 admin)", async () => {
      const r0 = await fetch(API + "/api/v1/admin/dlp-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const r1 = await fetch(API + "/api/v1/admin/dlp-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + analystTok },
        body: JSON.stringify({ locked: false })
      });
      const r2 = await fetch(API + "/api/v1/admin/dlp-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + adminTok },
        body: JSON.stringify({
          readOnly: true,
          blockClipboard: true,
          blockDownloads: true,
          blockRightClick: true,
          watermark: true,
          locked: false
        })
      });
      assert(r0.status === 401 && r1.status === 403 && r2.status === 200, `${r0.status}/${r1.status}/${r2.status}`);
    });

    await check("BB-05 Live RBI Text WS Frames + DLP Rules (EGRESS, READONLY, CONTEXT, CLIPBOARD, DOWNLOAD)", async () => {
      const lr = await fetch(API + "/api/v1/rbi/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "bg_live_email_gateway_default" },
        body: JSON.stringify({
          url: "http://127.0.0.1:3000/api/health",
          dlpPolicy: { readOnly: true, blockClipboard: true, blockDownloads: true, blockRightClick: true }
        })
      });
      const lj = await lr.json();
      assert(lr.status === 200, JSON.stringify(lj));
      sid1 = lj.data.session_id;

      const ws = new WebSocket("ws://127.0.0.1:3000" + lj.data.ws_path);
      const rules = new Set();
      let sawTextFrame = false;
      let sawBinary = false;

      await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("WS frame timeout")), 15000);
        ws.on("message", (d, isBin) => {
          if (isBin) sawBinary = true;
          const m = JSON.parse(d.toString("utf8"));
          if (m.type === "dlp_blocked") rules.add(m.rule);
          if (m.type === "frame") {
            sawTextFrame = true;
            clearTimeout(t);
            res();
          }
        });
        ws.on("error", rej);
      });

      ws.on("message", (d, isBin) => {
        if (isBin) sawBinary = true;
        const m = JSON.parse(d.toString("utf8"));
        if (m.type === "dlp_blocked") rules.add(m.rule);
      });

      ws.send(JSON.stringify({ type: "key", eventType: "keyDown", key: "a", code: "KeyA", text: "a", keyCode: 65 }));
      ws.send(JSON.stringify({ type: "mouse", eventType: "mousePressed", x: 10, y: 10, button: "right", clickCount: 1 }));
      await sleep(300);
      ws.send(JSON.stringify({ type: "update_policy", policy: { readOnly: false } }));
      await sleep(250);
      ws.send(JSON.stringify({ type: "clipboard_paste", text: "blocked" }));
      ws.send(JSON.stringify({ type: "navigate", url: "file:///etc/passwd" }));

      const html = `<!doctype html><html><body><a id="d" href="data:text/plain;base64,SGVsbG8=" download="qa_test.txt">d</a><script>try{alert(1)}catch(e){}try{document.execCommand("copy")}catch(e){}setTimeout(()=>document.getElementById("d").click(),200);</script></body></html>`;
      ws.send(JSON.stringify({ type: "navigate", url: "data:text/html;base64," + Buffer.from(html).toString("base64") }));

      for (let i = 0; i < 20; i++) {
        if (rules.has("DLP-DOWNLOAD") && rules.has("DLP-CLIPBOARD") && rules.has("DLP-EGRESS")) break;
        await sleep(250);
      }

      ws.close();
      assert(sawTextFrame && !sawBinary, `WS frame opcode failure: text=${sawTextFrame} bin=${sawBinary}`);
      for (const req of ["DLP-EGRESS", "DLP-READONLY", "DLP-CONTEXT", "DLP-CLIPBOARD", "DLP-DOWNLOAD"]) {
        assert(rules.has(req), `Missing ${req} in [${[...rules].join(", ")}]`);
      }
    });

    await check("BB-06 Org-Locked DLP Overrides Launch + Cross-Org Terminate 403 + WS DLP-LOCKED", async () => {
      await fetch(API + "/api/v1/admin/dlp-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + adminTok },
        body: JSON.stringify({
          readOnly: true,
          blockClipboard: true,
          blockDownloads: true,
          blockRightClick: true,
          watermark: true,
          locked: true
        })
      });

      const lr = await fetch(API + "/api/v1/rbi/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "bg_live_email_gateway_default" },
        body: JSON.stringify({
          url: "https://example.com",
          dlpPolicy: { readOnly: false, blockClipboard: false, locked: false }
        })
      });
      const lj = await lr.json();
      sid2 = lj.data.session_id;
      assert(lj.data.dlp_policy.locked === true && lj.data.dlp_policy.readOnly === true, JSON.stringify(lj.data.dlp_policy));

      const badTerm = await fetch(API + "/api/v1/rbi/" + sid2 + "/terminate", {
        method: "POST",
        headers: { Authorization: "Bearer " + otherOrgTok }
      });
      assert(badTerm.status === 403, `Expected 403 cross-org terminate, got ${badTerm.status}`);

      const ws = new WebSocket("ws://127.0.0.1:3000" + lj.data.ws_path);
      let gotLock = false;
      await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("DLP-LOCKED timeout")), 12000);
        ws.on("message", (d) => {
          const m = JSON.parse(d.toString("utf8"));
          if (m.type === "init") {
            ws.send(JSON.stringify({ type: "update_policy", policy: { readOnly: false } }));
          }
          if (m.type === "dlp_blocked" && m.rule === "DLP-LOCKED") {
            gotLock = true;
            clearTimeout(t);
            res();
          }
        });
        ws.on("error", rej);
      });
      ws.close();
      assert(gotLock, "Did not receive DLP-LOCKED");
    });

    await check("BB-07 Fast Scan Benign (example.com -> SAFE)", async () => {
      const s = await fetch(API + "/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com" })
      });
      const sj = await s.json();
      const id = sj.session_id || sj.data?.session_id;
      assert(s.status === 202 && id, JSON.stringify(sj));
      let result = null;
      for (let i = 0; i < 25; i++) {
        await sleep(1000);
        const st = await fetch(API + "/api/analyze/" + id + "/status");
        const stj = await st.json();
        const d = stj.data || stj;
        if (d.status === "completed" || d.status === "completed_with_errors" || d.status === "failed") {
          result = d;
          break;
        }
      }
      assert(result && result.status === "completed" && result.verdict === "SAFE", JSON.stringify(result));
    });

    await check("BB-08 Fast Scan SSRF Cloud Metadata (169.254.169.254 -> MALICIOUS 100)", async () => {
      const s = await fetch(API + "/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" })
      });
      const sj = await s.json();
      const id = sj.session_id || sj.data?.session_id;
      assert(s.status === 202 && id, JSON.stringify(sj));
      let result = null;
      for (let i = 0; i < 25; i++) {
        await sleep(1000);
        const st = await fetch(API + "/api/analyze/" + id + "/status");
        const stj = await st.json();
        const d = stj.data || stj;
        if (d.status === "completed" || d.status === "completed_with_errors" || d.status === "failed") {
          result = d;
          break;
        }
      }
      assert(result && result.verdict === "MALICIOUS" && Number(result.risk_score) >= 90, JSON.stringify(result));
    });

    console.log("BLACKBOX_ALL_8_PASSED");
  } finally {
    if (sid1) {
      await fetch(API + "/api/v1/rbi/" + sid1 + "/terminate", {
        method: "POST",
        headers: { "X-API-Key": "bg_live_email_gateway_default" }
      }).catch(() => {});
    }
    if (sid2) {
      await fetch(API + "/api/v1/rbi/" + sid2 + "/terminate", {
        method: "POST",
        headers: { "X-API-Key": "bg_live_email_gateway_default" }
      }).catch(() => {});
    }
    await fetch(API + "/api/v1/admin/dlp-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + adminTok },
      body: JSON.stringify({
        readOnly: false,
        blockClipboard: true,
        blockDownloads: true,
        blockRightClick: true,
        watermark: true,
        locked: false
      })
    }).catch(() => {});
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
