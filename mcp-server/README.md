# Chrome DevKit MCP Server & Local Bridge

Local Node.js bridge connecting **Chrome DevKit** (MV3 extension) to **Claude Code**, **Codex CLI**, and **Antigravity** over MCP (`stdio` and `Streamable HTTP`).

For full extension & tool documentation, see the [root README](../README.md).

## 1. Install Dependencies

```bash
cd mcp-server
npm install
```

## 2. Load & Enable Extension in Chrome

1. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** on the repo root folder (or **Reload** if already loaded).
2. Click the **Chrome DevKit** icon:
   - Use **Bật DevTools (Full quyền)** at the top bar to attach `chrome.debugger` on the active tab (enables Network, Console, CDP Input, File Upload, PDF, Emulation, and CSP-bypass JS eval).
   - Open the **MCP** tab to copy your **Auth Token** or **MCP Config (JSON)**, or use the **Start Server / Stop Server** button.

### Optional: Enable 1-Click "Start Server" Button in Extension Popup (Windows)

Chrome blocks extensions from launching `.exe` / `node` processes directly without Native Messaging registration. Run once after loading the extension:

```bash
node mcp-server/install-native-host.js <EXTENSION_ID>
```

After that, clicking **Start Server** / **Stop Server** inside the extension's **MCP** tab launches and stops `bridge.js` automatically (no terminal needed). Note that when Claude Code / Codex / Antigravity uses `index.js` via `stdio`, `index.js` also auto-starts `bridge.js` automatically.

## 3. Connect MCP Clients

### Option A — Stdio MCP (Recommended; auto-starts Local Bridge daemon)

Use the token shown in the extension's **MCP** tab and replace `<PATH_TO_REPO>` with your local clone path:

```json
{
  "mcpServers": {
    "chrome-devkit": {
      "command": "node",
      "args": ["<PATH_TO_REPO>/mcp-server/index.js"],
      "env": {
        "CHROME_DEVKIT_PORT": "17389",
        "CHROME_DEVKIT_TOKEN": "<PASTE_TOKEN_FROM_EXTENSION>"
      }
    }
  }
}
```

Multiple MCP clients (Claude Code + Codex + Antigravity) can run simultaneously: each `stdio` instance shares the single background `bridge.js` daemon on `127.0.0.1:17389`.

### Option B — Standalone Bridge + Streamable HTTP MCP

Start the bridge manually:

```bash
node mcp-server/bridge.js --port 17389 --token <PASTE_TOKEN_FROM_EXTENSION>
```

Endpoints:
- Extension WebSocket: `ws://127.0.0.1:17389/extension`
- Streamable HTTP MCP: `http://127.0.0.1:17389/mcp` (pass `Authorization: Bearer <TOKEN>`)
- RPC HTTP: `http://127.0.0.1:17389/rpc` (pass `Authorization: Bearer <TOKEN>`)
- Health check: `http://127.0.0.1:17389/health`

## 4. Run Tests

```bash
npm test
```
