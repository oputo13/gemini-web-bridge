<p align="center">
  <img src="./assets/banner.jpg" alt="Gemini Web Bridge Banner" width="100%" />
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

# Gemini Web Bridge

> A minimal, zero-dependency, single-site local bridge (experimental · personal local use only): dispatches heavy text, code drafting, and image generation tasks from your local AI Agent / CLI to your logged-in desktop Chrome Gemini web session, and atomically saves the Markdown and generated images back to disk.

## ⚠️ Disclaimer & Terms of Service Notice
- **Unofficial Project**: This project is not affiliated with, endorsed by, or authorized by Google LLC.
- **Terms of Service Risk**: Automating web interfaces may be restricted by Google's Terms of Service and could result in rate limits or account restrictions. This tool is intended **strictly for low-frequency personal local use**. Do not use it for bulk scraping, concurrent abuse, quota circumvention, or proxy resale.
- **Data Flow**: Prompts are sent directly through your logged-in Google account in local Chrome to `gemini.google.com`. Local job archives are stored in `jobs/` (excluded via `.gitignore` — never commit personal data).
- **Untrusted Output**: Treat web-generated text and code as untrusted output; your main agent should always review before integrating or executing.

---

## Architecture

```mermaid
flowchart LR
    A["AI Agent / CLI<br/>(dispatch.py)"] -- "127.0.0.1 + X-Bridge-Token" --> B["Local HTTP Bridge<br/>(bridge_server.py)"]
    B -- "MV3 Service Worker<br/>chrome-extension:// + Token" --> C["Dedicated Background Tab<br/>gemini.google.com (/app or /image)"]
    C -- "Markdown + Original Images" --> B
    B -- "Atomic Write" --> D["Local Disk<br/>jobs/ & outputs/"]
```

## Key Features
- **Zero External Dependencies**: Both `bridge_server.py` and `dispatch.py` use only the Python 3.9+ standard library; the extension is pure Manifest V3 JavaScript.
- **Dual Modes**:
  - `chat` mode (default): opens `https://gemini.google.com/app` for long-form writing, deep research, initial code drafts, and self-contained subtasks — converts DOM directly into clean Markdown without touching your system clipboard.
  - `image` mode (`--image`): navigates directly to `https://gemini.google.com/image`, filters out static template images, and losslessly downloads newly generated images to disk.
- **Safe Dual-Slot Concurrency (`v1.3.0`)**: Supports `--max-concurrency` (default `2`, hard cap `2`) and `--dispatch-interval` (default `3.0s` stagger). Chat/code tasks run in parallel across side-by-side `930x760` desktop popup windows (preventing macOS window occlusion throttling and mobile DOM fallback), while `--image` tasks remain strictly serialized. Includes active `output_path` conflict rejection, per-slot `storage.session` keys with `runId` ownership guards, Service Worker `bgSleep` timer anti-throttling, and structured timeout diagnostics.
- **Non-Intrusive Dedicated Windows**: Maintains isolated bridge popup windows without hijacking your active Gemini chats or touching the system clipboard.
- **Hardened Local Security Model (`v1.3.0`)**:
  - Loopback-only binding (`127.0.0.1` / `localhost`) with strict `Host` header validation against DNS rebinding.
  - Auto-generated `0600` random local token (`.bridge_token`); all endpoints enforce `X-Bridge-Token` authentication.
  - Strict Origin isolation (`/jobs*` allows local CLI without `Origin` only; `/ext/*` allows `chrome-extension://` only) + `Connection: close` on all rejected requests to prevent HTTP/1.1 request smuggling.
  - Safe output allowlist restricted by default to `jobs/` and `outputs/`, with hard protection against overwriting source files.

---

## Extension Permissions Disclosure
`extension/manifest.json` requests only the permissions needed to operate:
- `tabs`, `scripting`, `storage`, `alarms`: manage the dedicated background Gemini tab, inject content scripts, store the pairing token, and keep MV3 polling alive.
- `host_permissions`:
  - `https://gemini.google.com/*`: execute tasks in your logged-in Gemini session.
  - `https://lh3.google.com/*`, `https://*.googleusercontent.com/*`, `https://*.ggpht.com/*`: download generated original images.
  - `http://127.0.0.1:18765/*`: communicate with the local loopback bridge server.

---

## Quick Start (macOS / Windows / Linux)

### Prerequisites
- Python 3.9+ (`python3` or `python`)
- Desktop Google Chrome signed into `https://gemini.google.com/`

### 1. Start the local bridge and get your pairing token
```bash
git clone https://github.com/oputo13/gemini-web-bridge.git
cd gemini-web-bridge

# Automatically starts bridge_server.py in the background, creates .bridge_token, and prints it
python3 dispatch.py --show-token
```
*(On Windows, replace `python3` with `python`.)*

### 2. Load the Chrome extension and pair once
1. Open `chrome://extensions/` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` directory inside this repository.
3. Click the **Gemini Web Bridge** toolbar icon, paste the token from Step 1, and click **Save / Pair**.
4. Open any logged-in `https://gemini.google.com/` tab. When the badge turns green (`ON`), you are ready.

### 3. Dispatch tasks
```bash
# Check server & extension health
python3 dispatch.py --health

# Text / research / initial code draft (saved atomically to outputs/result.md)
python3 dispatch.py \
  --prompt-file ./prompt.md \
  --out ./outputs/result.md \
  --timeout 300

# Dedicated image generation mode (uses /image and saves original images)
python3 dispatch.py \
  --image \
  --prompt "Minimalist flat-style white ceramic coffee cup on a warm wooden desk, soft natural sunlight, 1:1" \
  --image-dir ./outputs/images \
  --timeout 180
```

---

## Optional Configuration
- **Allow writing to an external workspace directory**:
  ```bash
  # macOS / Linux (colon-separated)
  export GEMINI_BRIDGE_ALLOWED_ROOTS="/path/to/your/workspace"
  python3 bridge_server.py

  # Windows PowerShell (semicolon-separated)
  $env:GEMINI_BRIDGE_ALLOWED_ROOTS="D:\MyWorkspace"
  python bridge_server.py
  ```
- **Pin a single Chrome Extension ID**: pass `--extension-id <your-extension-id>` or set `GEMINI_BRIDGE_EXTENSION_ID`.
- **Useful CLI flags**: `--model <keyword>`, `--strict-model`, `--reuse-chat`, `--print-text`, `--no-autostart`.

## Uninstall & Cleanup
1. Remove **Gemini Web Bridge** from `chrome://extensions/`.
2. Stop the `bridge_server.py` process and delete the repository directory (including local `jobs/`, `outputs/`, `.bridge_token`, and `bridge.log`).

## License
[MIT](./LICENSE)
