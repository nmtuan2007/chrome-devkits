# Chrome DevKit

**Chrome DevKit** (v2.1.0) is a Manifest V3 Chrome Extension paired with a **Local Node.js MCP Server & WebSocket Bridge**. It provides fast browser-popup workflows for Cookies, Storage, JWT, and cURL, while enabling AI agents (**Claude Code**, **Codex CLI**, **Antigravity**, etc.) to inspect and automate the browser via the **Model Context Protocol (MCP)** and **Chrome DevTools Protocol (CDP)**.

---

## Key Features

### Chrome Extension (Popup UI)
- **Full Cookie Management**: View, search, filter (`All` / `Auth` / `Session`), create, edit, and delete cookies (including `HttpOnly`, `Secure`, `SameSite`, and `expirationDate`).
- **Multi-Format Export & Import**: Export cookies as **Netscape** (`.txt` — compatible with `yt-dlp`, `curl`, `wget`, `aria2`), **JSON** (`.json` — Puppeteer, Playwright), **Cookie Header** (`.txt`), or **cURL Snippet** (`.sh`), with configurable subfolders and filename templates (`{domain}`, `{host}`, `{date}`, `{time}`, `{format}`, `{ext}`).
- **Storage Inspector & Quick Tools**: Inspect, search, add, edit, delete, and export JSON for `localStorage` and `sessionStorage`; one-click **Copy Clean URL** (strips `utm_`, `fbclid`, `gclid`), **Copy cURL** (with cookies & User-Agent), **Copy User-Agent**, and **Clear Site Data**.
- **JWT Decoder**: Automatically scans active tab cookies and storage for JWTs and decodes headers, payloads, and expiration status.
- **DevTools Power Bar & Themes**: Attach/detach `chrome.debugger` directly from the popup, pin frequently used domains, and switch between 3 themes (`Midnight`, `Aurora`, `Crisp Light`).

### MCP Server & Local Bridge (`mcp-server/`)
- **Dual MCP Transport Support**: Works over `stdio` (`mcp-server/index.js`, auto-spawns `bridge.js` in the background) and `Streamable HTTP` (`http://127.0.0.1:17389/mcp`).
- **31 MCP Tools** across 5 categories: Browser & Tabs, DOM & JS Execution, Cookies & Storage & JWT, DevTools CDP (Network, Console, Emulation, Raw CDP), and Downloads.
- **1-Click Start/Stop Server in Popup (Windows)**: Optional Native Messaging Host registration (`com.chromedevkit.bridge`) for Chrome, Edge, and Brave so you can launch/stop the bridge directly from the extension popup without opening a terminal.
- **Layered Local Security**:
  - Binds strictly to `127.0.0.1` (loopback only).
  - Enforces `chrome-extension://` `Origin` checks on WebSocket upgrades to block arbitrary web pages.
  - Verifies **Auth Token** using constant-time `timingSafeEqual`.
  - Granular permission switches in the popup: toggle DevTools/CDP access, JS execution (`MAIN`/`ISOLATED`), Cookie & Storage writes, or a temporary **Read-Only Lock**.

---

## Architecture

```text
┌────────────────────────────────────┐
│  AI Client (Claude / Codex / AGY)  │
└─────────────────┬──────────────────┘
                  │ MCP (stdio or Streamable HTTP /mcp)
                  ▼
┌────────────────────────────────────┐
│  mcp-server/index.js  (stdio)      │
│  mcp-server/bridge.js (127.0.0.1)  │◄── Native Messaging (optional, Windows)
└─────────────────┬──────────────────┘
                  │ WebSocket ws://127.0.0.1:17389/extension
                  │ (Origin check + Bearer/Query Token)
                  ▼
┌────────────────────────────────────┐
│  Chrome DevKit Extension (MV3)     │
│  src/background.js + chrome.* APIs │
│  + chrome.debugger (CDP)           │
└────────────────────────────────────┘
```

---

## Requirements

- **Node.js** `>= 20` (Node 20 or 22 LTS recommended)
- **Chromium-based browser**: Google Chrome, Microsoft Edge, or Brave

---

## Quick Start

### 1. Clone the repository & install dependencies

```bash
git clone git@github.com:nmtuan2007/chrome-devkits.git
cd chrome-devkits/mcp-server
npm install
```

### 2. Load the Extension in your browser

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the repository root folder (`chrome-devkits/`).
4. Open the **Chrome DevKit** popup and switch to the **MCP** tab to copy your **Auth Token** (or click **Copy MCP Config (JSON)**).

### 3. (Optional) Enable the 1-Click Start/Stop Server button on Windows

Browsers block extensions from spawning local Node.js processes directly unless a Native Messaging Host is registered. Run this once (replace `<EXTENSION_ID>` with your 32-character extension ID):

```bash
node mcp-server/install-native-host.js <EXTENSION_ID>
```

> **Tip:** The **MCP** tab in the Chrome DevKit popup includes a **Copy lệnh cài 1 lần** button pre-filled with your Extension ID.

Once installed, you can start and stop `bridge.js` directly from the popup in Chrome, Edge, or Brave.

---

## MCP Client Configuration

### Option A — Stdio MCP (Recommended)

`mcp-server/index.js` automatically detects and spawns `bridge.js` as a detached background daemon when needed, allowing multiple MCP clients (Claude Code, Codex CLI, Antigravity) to share a single bridge on `127.0.0.1:17389`.

```json
{
  "mcpServers": {
    "chrome-devkit": {
      "command": "node",
      "args": ["/path/to/chrome-devkits/mcp-server/index.js"],
      "env": {
        "CHROME_DEVKIT_PORT": "17389",
        "CHROME_DEVKIT_TOKEN": "<PASTE_TOKEN_FROM_EXTENSION>"
      }
    }
  }
}
```

### Option B — Standalone Bridge + Streamable HTTP MCP

Start the bridge manually:

```bash
node mcp-server/bridge.js --port 17389 --token <PASTE_TOKEN_FROM_EXTENSION>
```

Available endpoints:
- **Extension WebSocket:** `ws://127.0.0.1:17389/extension`
- **Streamable HTTP MCP:** `http://127.0.0.1:17389/mcp` (`Authorization: Bearer <TOKEN>`)
- **HTTP RPC:** `POST http://127.0.0.1:17389/rpc` (`Authorization: Bearer <TOKEN>`)
- **Health check:** `GET http://127.0.0.1:17389/health`

---

## Available MCP Tools (31 Tools)

<details>
<summary><strong>1. Browser &amp; Tab Control (8 tools)</strong></summary>

| Tool | Description |
| --- | --- |
| `browser_list_tabs` | List all open browser tabs with `id`, `url`, `title`, `active`, and `debuggerAttached` |
| `browser_get_active_tab` | Get details for the currently active tab |
| `browser_navigate` | Navigate a tab (`goto`, `reload`, `back`, `forward`) |
| `browser_open_tab` | Open a new browser tab |
| `browser_close_tab` | Close a tab by `tabId` |
| `browser_activate_tab` | Focus and activate a specific tab and its window |
| `browser_screenshot` | Capture a visible or full-page screenshot (via CDP), optionally saving to `savePath` |
| `browser_print_pdf` | Export the current page to PDF via CDP, optionally saving to `savePath` |

</details>

<details>
<summary><strong>2. DOM, Page Content &amp; JS Execution (6 tools)</strong></summary>

| Tool | Description |
| --- | --- |
| `page_get_content` | Inspect page content in `snapshot`, `text`, or `html` mode |
| `page_query_elements` | Query DOM elements by CSS selector or XPath with attributes, text, visibility, and bounding boxes |
| `page_execute_js` | Execute arbitrary JavaScript (`MAIN` or `ISOLATED` world) with `async/await` support; uses CDP `Runtime.evaluate` to bypass CSP when DevTools is attached |
| `page_interact` | Interact with page UI (`click`, `dblclick`, `fill`, `type`, `select`, `check`, `hover`, `scroll`, `press_key`, `wait_for_selector`) using trusted CDP input when attached |
| `page_upload_file` | Upload local file(s) directly to `<input type="file">` via CDP without an OS file picker |
| `page_fetch` | Perform an HTTP `fetch()` inside the page's authenticated session or from the extension background (bypasses CORS) |

</details>

<details>
<summary><strong>3. Cookies, Storage, JWT &amp; Site Data (8 tools)</strong></summary>

| Tool | Description |
| --- | --- |
| `cookies_get` | Read all cookies (including `HttpOnly`, `Secure`, `SameSite`) in `json`, `netscape`, `header`, or `curl` format |
| `cookies_set` | Create or update cookies from structured objects or raw JSON / Netscape / Header text |
| `cookies_delete` | Delete a cookie by name or clear all cookies for a domain |
| `storage_get` | Read `localStorage`, `sessionStorage`, `document.cookie`, and optional IndexedDB database names |
| `storage_set` | Write key-value entries into `localStorage` or `sessionStorage` |
| `storage_delete` | Remove specific keys or clear `localStorage` / `sessionStorage` |
| `jwt_inspect` | Decode a provided JWT or automatically scan cookies and storage on the active tab |
| `site_clear_data` | Clear cookies, `localStorage`, `sessionStorage`, IndexedDB, serviceWorkers, and optionally cache for an origin |

</details>

<details>
<summary><strong>4. DevTools &amp; Chrome Debugger Protocol — CDP (7 tools)</strong></summary>

| Tool | Description |
| --- | --- |
| `devtools_status` | Check whether `chrome.debugger` is attached and how many network/console events are buffered |
| `devtools_toggle` | Attach or detach `chrome.debugger` on a tab |
| `devtools_get_network` | List captured HTTP/XHR/Fetch network requests (headers, status, method, `postData`) |
| `devtools_get_response_body` | Retrieve the response body for a captured `requestId` |
| `devtools_get_console` | Read captured browser console logs and uncaught runtime exceptions |
| `devtools_emulate` | Override viewport/device metrics, User-Agent, offline state, or network latency via CDP |
| `devtools_cdp_command` | Raw CDP escape hatch to invoke any CDP method (`Page.*`, `DOM.*`, `Network.*`, `Fetch.*`, `CSS.*`, `Performance.*`, `Storage.*`) |

</details>

<details>
<summary><strong>5. Downloads (2 tools)</strong></summary>

| Tool | Description |
| --- | --- |
| `downloads_start` | Start a file download through Chrome's download manager using the current browser session |
| `downloads_list` | List recent Chrome downloads and their status |

</details>

---

## Project Structure

```text
chrome-devkits/
├── .github/
│   ├── ISSUE_TEMPLATE/
│   ├── PULL_REQUEST_TEMPLATE.md
│   └── workflows/ci.yml
├── icons/                     # Extension icons (16, 32, 48, 128)
├── mcp-server/
│   ├── test/bridge.test.js    # Integration & unit tests (node:test)
│   ├── bridge.js              # Local HTTP / Streamable HTTP MCP / WebSocket Bridge
│   ├── index.js               # Stdio MCP entrypoint (auto-spawns bridge.js)
│   ├── install-native-host.js # Windows Native Messaging Host installer
│   ├── native-host.js         # Native Messaging launcher for Start/Stop Server
│   ├── tools.js               # 31 MCP tool definitions with Zod schemas
│   ├── package.json
│   └── README.md
├── src/
│   ├── background.js          # MV3 Service Worker, WebSocket client & CDP handlers
│   ├── cookies-codec.js       # Netscape, JSON, Header, cURL encoder/decoder
│   ├── domain.js              # Domain normalization and root-domain helpers
│   ├── jwt.js                 # JWT scanner and decoder
│   ├── popup.js               # Extension popup UI controller
│   └── settings.js            # Settings persistence and token helpers
├── manifest.json              # Chrome Extension Manifest V3
├── popup.html                 # Extension popup markup
├── popup.css                  # Styling & 3 themes (Midnight, Aurora, Crisp Light)
├── CONTRIBUTING.md
├── LICENSE
└── README.md
```

---

## Testing

Run the test suite inside `mcp-server/`:

```bash
cd mcp-server
npm test
```

GitHub Actions (`.github/workflows/ci.yml`) automatically runs `npm test` on both `ubuntu-latest` and `windows-latest` with Node.js 20 and 22.

---

## License

Released under the [MIT License](LICENSE).
