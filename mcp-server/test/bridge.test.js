import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createBridgeServer } from "../bridge.js";
import { encodeNativeMessage, readNativeMessage, handleNativeRequest } from "../native-host.js";
import { buildNativeManifest, installNativeHost } from "../install-native-host.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const TEST_TOKEN = "test-secret-token-12345";

function connectMockExtension(port, { token = TEST_TOKEN, origin = "chrome-extension://abcdefghijklmnop" } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}`, {
      headers: origin ? { Origin: origin } : {}
    });

    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          extensionId: "abcdefghijklmnop",
          version: "2.1.0",
          token,
          capabilities: ["browser_get_active_tab", "devtools_toggle", "cookies_get", "browser_screenshot"]
        })
      );
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type === "welcome") {
        resolve(ws);
      } else if (msg.type === "auth_error") {
        reject(new Error(`auth_error: ${msg.error}`));
      } else if (msg.type === "command") {
        if (msg.method === "browser_get_active_tab") {
          ws.send(
            JSON.stringify({
              type: "response",
              id: msg.id,
              ok: true,
              result: { id: 42, url: "https://example.com", title: "Example", debuggerAttached: true }
            })
          );
        } else if (msg.method === "devtools_toggle") {
          ws.send(
            JSON.stringify({
              type: "response",
              id: msg.id,
              ok: true,
              result: { attached: Boolean(msg.params?.enabled ?? true), tabId: 42 }
            })
          );
        } else if (msg.method === "browser_screenshot") {
          ws.send(
            JSON.stringify({
              type: "response",
              id: msg.id,
              ok: true,
              result: {
                tabId: 42,
                url: "https://example.com",
                fullPage: Boolean(msg.params?.fullPage),
                mimeType: "image/png",
                dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
              }
            })
          );
        } else {
          ws.send(
            JSON.stringify({
              type: "response",
              id: msg.id,
              ok: false,
              error: `Mock unhandled method: ${msg.method}`
            })
          );
        }
      }
    });

    ws.on("error", reject);
  });
}

test("manifest.json is valid MV3 with required permissions and background worker", async () => {
  const raw = await readFile(join(REPO_ROOT, "manifest.json"), "utf8");
  const manifest = JSON.parse(raw);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background?.service_worker, "src/background.js");
  assert.equal(manifest.background?.type, "module");
  for (const perm of ["cookies", "scripting", "tabs", "debugger", "webNavigation", "browsingData", "alarms"]) {
    assert.ok(manifest.permissions.includes(perm), `Missing permission: ${perm}`);
  }
});

test("bridge enforces Origin and Token security, serves RPC, Streamable HTTP MCP, and Stdio MCP", async () => {
  const bridge = createBridgeServer({ port: 0, expectedToken: TEST_TOKEN, quiet: true });
  const { port } = await bridge.start();

  try {
    // 1. Health check before extension connects
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health1 = await healthRes.json();
    assert.equal(health1.ok, true);
    assert.equal(health1.extensionConnected, false);

    // 2. Reject non-extension Origin on WebSocket
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const evilWs = new WebSocket(`ws://127.0.0.1:${port}/extension?token=${TEST_TOKEN}`, {
            headers: { Origin: "https://evil.example.com" }
          });
          evilWs.on("open", () => resolve("unexpected"));
          evilWs.on("error", reject);
        })
    );

    // 3. Reject invalid token on /rpc
    const unauthRpc = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
      body: JSON.stringify({ method: "browser_get_active_tab" })
    });
    assert.equal(unauthRpc.status, 401);

    // 4. Connect mock extension
    const extWs = await connectMockExtension(port);
    const health2 = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health2.extensionConnected, true);
    assert.equal(health2.extensionId, "abcdefghijklmnop");

    // 5. Verify Streamable HTTP MCP endpoint (/mcp)
    const httpTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      }
    });
    const httpClient = new Client({ name: "test-http-client", version: "1.0.0" });
    await httpClient.connect(httpTransport);

    const toolsList = await httpClient.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    assert.ok(toolNames.includes("browser_get_active_tab"));
    assert.ok(toolNames.includes("devtools_toggle"));
    assert.ok(toolNames.includes("devtools_cdp_command"));
    assert.ok(toolNames.includes("page_execute_js"));
    assert.ok(toolNames.includes("cookies_get"));
    assert.ok(toolNames.length >= 25, `Expected >= 25 tools, got ${toolNames.length}`);

    const shotRes = await httpClient.callTool({ name: "browser_screenshot", arguments: { fullPage: true } });
    assert.equal(shotRes.content[0].type, "image");
    assert.equal(shotRes.content[0].mimeType, "image/png");

    await httpClient.close();

    // 6. Verify Stdio MCP server (index.js) talking to running bridge
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [join(REPO_ROOT, "mcp-server", "index.js")],
      env: {
        ...process.env,
        CHROME_DEVKIT_PORT: String(port),
        CHROME_DEVKIT_TOKEN: TEST_TOKEN
      }
    });
    const stdioClient = new Client({ name: "test-stdio-client", version: "1.0.0" });
    await stdioClient.connect(stdioTransport);

    const activeRes = await stdioClient.callTool({ name: "browser_get_active_tab", arguments: {} });
    const parsedTab = JSON.parse(activeRes.content[0].text);
    assert.equal(parsedTab.id, 42);
    assert.equal(parsedTab.debuggerAttached, true);

    const toggleRes = await stdioClient.callTool({ name: "devtools_toggle", arguments: { enabled: true } });
    const parsedToggle = JSON.parse(toggleRes.content[0].text);
    assert.equal(parsedToggle.attached, true);

    await stdioClient.close();
    extWs.close();
  } finally {
    await bridge.stop();
  }
});

test("stdio entrypoint auto-spawns local bridge daemon when not running", async () => {
  const autoPort = 17941;
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [join(REPO_ROOT, "mcp-server", "index.js")],
    env: {
      ...process.env,
      CHROME_DEVKIT_PORT: String(autoPort),
      CHROME_DEVKIT_TOKEN: TEST_TOKEN
    }
  });

  const client = new Client({ name: "test-autospawn", version: "1.0.0" });
  await client.connect(stdioTransport);

  let daemonPid = null;
  try {
    // Wait briefly for warmup spawn if needed, then listTools + health check
    const tools = await client.listTools();
    assert.ok(tools.tools.length >= 25);

    for (let i = 0; i < 15; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${autoPort}/health`);
        if (res.ok) {
          const data = await res.json();
          if (data.ok && data.pid) {
            daemonPid = data.pid;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(daemonPid, "Expected auto-spawned bridge daemon to expose /health with pid");
  } finally {
    await client.close();
    if (daemonPid) {
      try {
        process.kill(daemonPid);
      } catch {
        // ignore if already exited
      }
    }
  }
});

test("native-host framing and start/status/stop bridge lifecycle", async () => {
  const sample = { action: "start_bridge", port: 17942, token: TEST_TOKEN };
  const framed = encodeNativeMessage(sample);
  const stream = new PassThrough();
  const readPromise = readNativeMessage(stream);
  stream.end(framed);
  const decoded = await readPromise;
  assert.deepEqual(decoded, sample);

  let startedPid = null;
  try {
    const startRes = await handleNativeRequest({ action: "start_bridge", port: 17942, token: TEST_TOKEN });
    assert.equal(startRes.ok, true);
    assert.ok(startRes.pid);
    startedPid = startRes.pid;

    const statusRes = await handleNativeRequest({ action: "status", port: 17942 });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.running, true);
    assert.equal(statusRes.health.pid, startedPid);

    const stopRes = await handleNativeRequest({ action: "stop_bridge", port: 17942 });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    startedPid = null;
  } finally {
    if (startedPid) {
      try {
        process.kill(startedPid);
      } catch {
        // ignore
      }
    }
  }
});

test("install-native-host validates extension ID and writes manifest + cmd files", async () => {
  assert.throws(() => buildNativeManifest({ extensionId: "bad-id", cmdPath: "C:\\test.cmd" }));

  const tempDir = await mkdtemp(join(tmpdir(), "cdk-native-"));
  try {
    const extId = "abcdefghijklmnopabcdefghijklmnop";
    const res = await installNativeHost(extId, { baseDir: tempDir, skipRegistry: true });
    const manifest = JSON.parse(await readFile(res.manifestPath, "utf8"));
    const cmdText = await readFile(res.cmdPath, "utf8");

    assert.equal(manifest.name, "com.chromedevkit.bridge");
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extId}/`]);
    assert.equal(manifest.path, res.cmdPath);
    assert.ok(cmdText.includes("native-host.js"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
