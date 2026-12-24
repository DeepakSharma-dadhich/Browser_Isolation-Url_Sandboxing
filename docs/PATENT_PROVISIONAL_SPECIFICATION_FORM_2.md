# FORM 2
### THE PATENTS ACT, 1970 (39 OF 1970)
### & THE PATENTS RULES, 2003
## PROVISIONAL SPECIFICATION
*(See Section 10 and Rule 13)*

---

### 1. TITLE OF THE INVENTION
**"SYSTEM AND METHOD FOR REAL-TIME EVENT-CORRELATED CONTEXTUAL INPUT SUPPRESSION AND ADAPTIVE THREAT DECOUPLING IN REMOTE BROWSER ISOLATION"**

---

### 2. APPLICANT(S)

| Attribute | Details |
| :--- | :--- |
| **Name** | `[APPLICANT / INVENTOR FULL LEGAL NAME]` *(e.g., DEEPAK SHARMA)* |
| **Nationality** | Indian |
| **Address** | `[APPLICANT RESIDENTIAL OR OFFICE ADDRESS, CITY, STATE, PIN CODE, INDIA]` |

---

### 3. PREAMBLE TO THE DESCRIPTION

> **THE FOLLOWING SPECIFICATION DESCRIBES THE INVENTION.**

---

### 4. FIELD OF THE INVENTION

The present invention relates generally to the technical field of network cybersecurity, cloud computing, and browser security. More specifically, the present invention pertains to systems, architectures, and computer-implemented methods for **Remote Browser Isolation (RBI)**, zero-trust web rendering, dynamic anti-phishing, credential exfiltration prevention, and out-of-band endpoint execution neutralization. 

In particular, the invention provides a low-latency, event-gated protocol interceptor and spatial-semantic evaluation pipeline that operates between a client display compositor and an isolated remote browser execution context to perform real-time, element-level contextual input suppression and adaptive session decoupling.

---

### 5. BACKGROUND OF THE INVENTION & PRIOR ART LIMITATIONS

#### 5.1 Evolution of Remote Browser Isolation (RBI)
Remote Browser Isolation (RBI) is an established enterprise defense paradigm designed to isolate untrusted web code away from endpoint devices. In a conventional RBI deployment, web pages are rendered inside a disposable virtual machine or container running in a remote cloud or enterprise edge datacenter. The user’s endpoint browser interacts with the isolated browser by either:
1. Receiving a continuous visual video/frame stream (Pixel-based streaming, e.g., via WebRTC, JPEG, or H.264 codecs); or
2. Receiving a sanitized Document Object Model (DOM) or serialized 2D vector drawing commands (DOM-based isolation / clientless rendering).

#### 5.2 The Fundamental Flaws of Existing Commercial RBI
Existing commercial implementations of RBI (including architectures deployed by Cloudflare, Menlo Security, Zscaler, and Palo Alto Networks) were engineered around legacy threat models from the early 2010s, primarily targeting drive-by malware downloads, Flash/Java memory corruption, and zero-day browser engine vulnerabilities. 

Modern cyber threats (2024–2026) have fundamentally shifted away from host-level memory exploits toward **Identity-Level Compromise and Asynchronous Human-in-the-Loop Deception**. Existing RBI architectures suffer from critical structural limitations:

1. **Adversary-in-the-Middle (AitM) Phishing Blindspot:** Modern credential theft kits (e.g., *Evilginx3*, *Muraena*) deploy transparent reverse-proxy servers between the victim and legitimate identity providers (such as Microsoft Entra ID or Google Workspace). Because conventional RBI systems only isolate malware, they treat the AitM proxy as a legitimate web application. The remote browser dutifully acquires valid authentication tokens (`ESTSAUTH`, session cookies) and passes them to the threat actor, completely bypassing Multi-Factor Authentication (MFA). Existing RBI is structurally incapable of identifying that the isolated browser is participating in an unauthorized authentication relay.
2. **The "Blunt Hammer" Policy Dilemma:** Current RBI products enforce static, coarse-grained access controls. If a destination URL is uncategorized or deemed untrusted, current systems either:
   - Disallow all keyboard input across the entire tab; or
   - Disable all clipboard copy/paste functionality.
   This binary enforcement destroys business workflows (e.g., entering a business invoice number or interacting with a newly launched SaaS service), inducing policy fatigue and causing administrators to disable isolation.
3. **Dormant and Human-Entropy Cloaked Payloads:** Threat actors routinely deploy multi-stage, client-side encrypted JavaScript that presents an innocuous 404 page or Wikipedia clone to automated sandbox scanners. The phishing DOM only materializes (via client-side WebAssembly or AES decryption) after an active user performs 10–15 seconds of authentic, human-entropy mouse interactions within the isolated session. Traditional pre-navigation reputation scanners fail to detect this post-navigation transition.
4. **Out-of-Band Terminal Hijacking ("ClickFix" Vectors):** Modern scareware and fake CAPTCHA verification overlays instruct the user to press `Win + R`, paste a copied command into the operating system's Run dialog, and press Enter. Conventional RBI clipboard bridges unconditionally synchronize remote clipboard buffers to the host operating system, facilitating direct remote-code execution on the user's host endpoint.
5. **Canvas and WebAssembly (Zero-DOM) Phishing:** Advanced phishing frameworks bypass DOM inspection altogether by painting credential inputs directly onto an HTML5 `<canvas>` via compiled WebAssembly (Wasm). DOM-based inspection engines (such as Menlo ACR) observe zero `<input>` elements, allowing the credential harvesting interface to execute without inspection.

#### 5.3 Limitations of Prior Art Patents
Patent application **US20240211589A1** ("Risk Based Remote Browser Isolation") discloses determining a threat level for a web request prior to execution and assigning the request to different pre-provisioned container pools based on that risk. 

However, US20240211589A1 suffers from critical limitations:
- It relies on static, connection-time risk assignment. Once assigned to a container, the policy remains static.
- It fails to provide element-level, event-gated evaluation during live user interaction.
- It does not disclose spatial-semantic resolution of pixel coordinates into DOM nodes within an asynchronous micro-queue, nor does it address AitM token binding or clipboard terminal taint neutralization.

Accordingly, there is an urgent and unmet technical need for a system and method that transforms the remote browsing pipeline from a passive visual streaming pipe into an **active, event-correlated contextual interceptor** capable of selectively decoupling high-risk input actions without disrupting benign user navigation.

---

### 6. OBJECTS OF THE INVENTION

1. **Primary Object:** To provide a system and method that intercepts client hardware input events (keystrokes, mouse clicks, wheel scrolls, clipboard actions) within an ephemeral sub-millisecond micro-queue before dispatching said events to a remote browser engine via the Chrome DevTools Protocol (CDP).
2. **Subsidiary Object:** To provide a spatial-semantic resolution mechanism that dynamically maps client-side viewport coordinates $(x, y)$ to remote DOM node IDs, classifying the sensitive contextual posture of the target element.
3. **Subsidiary Object:** To implement an Active Input Element Context (AIEC) caching mechanism that eliminates perceptual typing latency by executing security classification on element focus, enabling subsequent keystrokes to process within a sub-millisecond budget ($<0.1\text{ms}$).
4. **Subsidiary Object:** To provide an inline cryptographic and TLS discrepancy engine that correlates visible brand markers with destination Subject Alternative Names (SANs) and Autonomous System Numbers (ASNs) to detect and intercept Adversary-in-the-Middle (AitM) reverse proxies in real time.
5. **Subsidiary Object:** To provide a semantic clipboard taint sanitizer that intercepts remote clipboard serialization events and strips executable host shell syntax (e.g., PowerShell download cradles, Windows Run syntax) before host synchronization.
6. **Subsidiary Object:** To comply strictly with Section 3(k) of the Indian Patents Act, 1970 and the 2025 Computer Related Inventions (CRI) Guidelines by providing a technical solution to a technical problem through concrete technical means, producing a measurable technical effect in network security and memory buffer management.

---

### 7. SUMMARY OF THE INVENTION

The present invention achieves these objects by providing an enterprise-grade architecture comprising an **Inline WebSocket Event Gasket**, an **Active Input Element Context (AIEC) Cache**, a **Real-Time DOM Mutation & Taint Tracker**, and a **Cryptographic Baseline Verifier** operating in tight coordination with a remote headless Chromium instance.

```
+-----------------------------------------------------------------------------------+
|                           SUMMARY OF THE SYSTEM                                   |
+-----------------------------------------------------------------------------------+
| 1. Client Viewport     --> Dispatches raw mouse/key events over WebSocket.        |
| 2. Event Gasket        --> Enqueues event into a 1.5ms evaluation micro-queue.    |
| 3. Spatial-Semantic    --> Translates (x, y) into remote backendNodeId via CDP.   |
| 4. AIEC Evaluator      --> Classifies target node (Password / Text / Canvas / Form)|
| 5. Policy Decoupler    --> Selectively drops keystrokes OR injects canary tokens  |
|                            if node is unauthorized, keeping view/scroll intact.   |
| 6. Clipboard Sanitizer --> Neutralizes host shell scripts from clipboard buffer.  |
+-----------------------------------------------------------------------------------+
```

Unlike conventional systems that enforce binary tab-level restrictions, the present invention decouples input at the **individual DOM node and sub-tree level**. If an employee accesses an untrusted web page displaying an unauthorized login trap, the system:
1. Permits fluid visual rendering and scrolling;
2. Halts or suppresses keystrokes destined for credential input fields;
3. Injects an on-screen Head-Up Display (HUD) alert directly into the screencast composite; and
4. Optionally delivers synthetic, randomized decoy credentials into the remote input buffer to poison the adversary's harvesting repository.

---

### 8. BRIEF DESCRIPTION OF THE DRAWINGS

The accompanying diagrams form an integral part of this provisional specification:

- **FIGURE 1** illustrates the overall high-level system architecture and network topology of the present invention.
- **FIGURE 2** illustrates the structural components of the WebSocket Event Gasket and the Active Input Element Context (AIEC) caching pipeline.
- **FIGURE 3** is a schematic flowchart depicting the Spatial-Semantic Coordinate-to-DOM Inode Resolution process.
- **FIGURE 4** is an end-to-end Sequence Diagram showing the Event-Gated Contextual Verification loop during user click and keypress operations.
- **FIGURE 5** depicts the Dynamic Finite State Machine (FSM) governing state transitions (Clean $\rightarrow$ Suspicious $\rightarrow$ Isolated $\rightarrow$ Decoupled).

---

### 9. DETAILED DESCRIPTION OF THE PREFERRED EMBODIMENTS

Referring now to the details of the invention, the system operates across three primary environments:
1. **The Client Terminal Environment:** A modern browser or thin client executing a lightweight HTML5 Canvas renderer receiving screencast frames and transmitting raw user interaction packets.
2. **The Control Plane & Event Gasket Engine:** An intermediary server managing bi-directional WebSocket tunnels, event prioritization queues, and security state machines.
3. **The Isolated Remote Browser Runtime:** A hardened Linux container running Chromium instances managed via the Chrome DevTools Protocol (CDP) and Playwright execution boundaries.

#### 9.1 The WebSocket Event Gasket & Micro-Queue Pipeline
When the user clicks, moves the cursor, or presses a key on the client canvas, the client browser generates an event payload formatted as:
$$\text{EventPacket} = \{\text{sessionId}, \text{type}, \text{x}, \text{y}, \text{key}, \text{modifiers}, \text{timestamp}\}$$

The WebSocket Event Gasket intercepts this payload. Instead of immediately forwarding the packet to `Input.dispatchKeyEvent` or `Input.dispatchMouseEvent`, the Gasket enqueues the packet into a transient buffer with a maximum latency budget of $t \le 2.0\text{ms}$.

#### 9.2 Spatial-Semantic Coordinate Resolution & AIEC Caching
To eliminate the perceptual latency of querying the remote DOM on every single keypress, the invention utilizes a two-tier resolution strategy:

```
[ User Focuses on Coordinate (x, y) ]
                 │
                 ▼
CDP Command: DOM.getNodeForLocation(x, y)
                 │
                 ▼
Returns: backendNodeId
                 │
                 ▼
CDP Command: DOM.describeNode(backendNodeId)
Extracts: <input type="password" name="passwd" formAction="https://...">
                 │
                 ▼
       [ Populate AIEC Cache ]
Key: sessionId + backendNodeId
Value: { isCredentialField: True, trustStatus: UNTRUSTED, policy: SUPPRESS }
                 │
                 ▼
[ Subsequent Keystrokes ] ──> Fast In-Memory Lookup (<0.05ms) ──> Action Enforced!
```

1. **Phase 1 (Focus / Click Trigger):** When a `mousePressed` event arrives at coordinate $(x, y)$, the Gasket invokes `DOM.getNodeForLocation` via CDP. The returned `backendNodeId` is resolved via `DOM.describeNode` to determine node attributes (`type="password"`, `type="text"`, form action URI, and enclosing container).
2. **Phase 2 (Cache Storage):** The metadata is stored in the **Active Input Element Context (AIEC)** cache.
3. **Phase 3 (Keystroke Gating):** When subsequent `keyDown` or `char` events arrive for that session, the Gasket performs an $O(1)$ memory lookup against the AIEC. If the active element is marked `UNTRUSTED_CREDENTIAL_TRAP`, the key events are dropped or substituted with canary strings without invoking remote CDP execution.

#### 9.3 Inline AitM Reverse-Proxy Fingerprinting
The system continuously monitors the isolated session's network egress. When an HTML page exhibits high visual and DOM similarity to protected enterprise brands (e.g., Microsoft 365, Google Workspace, Okta) as determined by `brand_detector.py`, the Gasket queries `Network.getCertificate`:
- If the cryptographic Subject Alternative Name (SAN), Issuer Common Name, or ASN matches the authentic IdP infrastructure, the domain is marked `AUTHENTIC_IDP`.
- If a brand match is detected on a non-whitelisted domain registered under an automated certificate authority (e.g., Let's Encrypt / ZeroSSL) with reverse-proxy HTTP response headers, the domain is tagged as `AITM_REVERSE_PROXY`.
- Upon this determination, the AIEC immediately locks all text input nodes into `SUPPRESSION_MODE`.

#### 9.4 Semantic Clipboard Taint Sanitization
To prevent ClickFix attacks:
1. When a remote page triggers `navigator.clipboard.writeText()` or the user issues a copy command (`Ctrl+C`), the string buffer is intercepted by the Gasket before serialization.
2. The payload is passed through an Abstract Syntax Tree (AST) shell parser.
3. If patterns matching Windows Run triggers (`powershell.exe`, `-enc`, `IEX`, `mshta`, `rundll32`, `curl -s | bash`) are detected:
   - The executable string is purged from the buffer;
   - A safe forensic log notification is substituted: `"[BrowseGuard Zero-Trust Intercept: Malicious Terminal Command Sanitized]"`; and
   - The user's host operating system remains protected from remote command execution.

---

### 10. DIAGRAMMATIC REPRESENTATION (FIGURES)

```
===================================================================================
FIGURE 1: SYSTEM ARCHITECTURE & COMPONENT TOPOLOGY
===================================================================================

[ Client Browser / Thin Client ]
       │  ▲
       │  │ (1) User Inputs (Clicks, Keys, Clipboard)
       │  │ (2) Compressed Video Frames (Page.screencastFrame)
       ▼  │
┌─────────────────────────────────────────────────────────────────────────────────┐
│ CONTROL PLANE & WEBSOCKET EVENT GASKET                                          │
│                                                                                 │
│   ┌────────────────────────┐      ┌─────────────────────────────────────────┐   │
│   │ WebSocket Hub          │ <--> │ Active Input Element Context (AIEC)     │   │
│   │ (Micro-Queue Gasket)   │      │ Cache (In-Memory Latency Budget Engine) │   │
│   └───────────┬────────────┘      └─────────────────────────────────────────┘   │
│               │                                  ▲                              │
│               ▼                                  │                              │
│   ┌────────────────────────┐      ┌──────────────┴──────────────────────────┐   │
│   │ Policy Decision Engine │ <--> │ AitM TLS & Token Binding Verifier       │   │
│   │ (Suppress / Canary)    │      │ (Cryptographic Discrepancy Engine)      │   │
│   └───────────┬────────────┘      └─────────────────────────────────────────┘   │
└───────────────┼─────────────────────────────────────────────────────────────────┘
                │
                │ (CDP Over UNIX Socket / TCP)
                ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ ISOLATED HEADLESS CHROMIUM RUNTIME (Worker Container)                          │
│                                                                                 │
│   ┌────────────────────────────────┐     ┌──────────────────────────────────┐   │
│   │ CDP Session Manager            │     │ Real-Time DOM Mutation Observer  │   │
│   │ (Input / Screencast / Network) │     │ (Asynchronous Taint Tracker)     │   │
│   └────────────────────────────────┘     └──────────────────────────────────┘   │
│                                                                                 │
│   ┌────────────────────────────────┐     ┌──────────────────────────────────┐   │
│   │ Network Egress Firewall        │     │ VRAM Optical Element Mapper      │   │
│   │ (NetworkGuard SSRF Prevention) │     │ (Canvas / Wasm OCR Detector)     │   │
│   └────────────────────────────────┘     └──────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

### 11. SKELETAL CLAIM CONCEPTS (FOR ANCHORING PRIORITY DATE)

*While formal claims are not legally required in a Provisional Specification under Section 10(1) of the Indian Patents Act, the following claim concepts define the inventive boundaries:*

1. A computer-implemented system for real-time contextual threat mitigation in a remote browser isolation environment, comprising:
   - A remote browser instance executing in an isolated runtime decoupled from an endpoint;
   - A display compositor streaming visual rendering frames of said isolated browser to an endpoint client;
   - An inline event gasket intercepting user input interaction events received from said endpoint client within an ephemeral micro-queue prior to dispatching said events to said remote browser;
   - A spatial-semantic evaluator configured to map viewport coordinates of said interaction events to target nodes of an underlying remote Document Object Model (DOM); and
   - A policy execution engine configured to selectively suppress or alter input dispatching to said target nodes based on real-time security context of said target nodes while maintaining continuous visual frame streaming.

2. The system of concept 1, wherein said policy execution engine caches the security classification of a focused target node in an Active Input Element Context (AIEC) memory structure, processing subsequent keystrokes destined for said focused node without repeated DOM location queries.

3. The system of concept 1, further comprising a cryptographic discrepancy engine configured to compare visual brand markers detected within said remote DOM against destination TLS certificate attributes and HTTP response headers to identify Adversary-in-the-Middle (AitM) reverse proxy relays, triggering automatic input suppression.

4. The system of concept 1, further comprising a semantic clipboard taint sanitizer configured to inspect serialized clipboard contents generated within said remote browser for operating system shell syntax and neutralizing executable command strings prior to synchronization with said endpoint.

---

### 12. ABSTRACT OF THE INVENTION

A system and method for real-time event-correlated contextual input suppression and adaptive threat decoupling in Remote Browser Isolation (RBI) environments is disclosed. The system introduces an inline WebSocket Event Gasket positioned between a client display compositor and an isolated remote browser instance. User interaction events (keystrokes, mouse clicks, clipboard buffers) are intercepted in an ephemeral micro-queue ($t \le 2\text{ms}$). A spatial-semantic evaluator maps interaction coordinates to target Document Object Model (DOM) nodes via the Chrome DevTools Protocol (CDP). An Active Input Element Context (AIEC) caching mechanism evaluates the security posture of an element upon focus, enabling subsequent keystrokes to be selectively suppressed, permitted, or substituted with synthetic decoy tokens without perceptual latency. The system further includes an inline cryptographic discrepancy engine to detect Adversary-in-the-Middle (AitM) reverse-proxy phishing and a semantic clipboard taint sanitizer to neutralize host terminal command injection ("ClickFix" lures). The invention provides granular, element-level isolation without disrupting legitimate business browsing workflows.

---

**Dated this 26th day of November, 2026**

`[SIGNATURE OF THE APPLICANT / INVENTOR / AUTHORIZED PATENT AGENT]`
`[NAME OF THE APPLICANT / INVENTOR]`
