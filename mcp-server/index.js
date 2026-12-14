#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defineTools } from "./tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";
const PORT = Number(process.env.CHROME_DEVKIT_PORT || 17389);
const TOKEN = (process.env.CHROME_DEVKIT_TOKEN || "").trim();
const BASE_URL = `http://${HOST}:${PORT}`;

async function checkBridgeHealth() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const res = await fetch(`${BASE_URL}/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function ensureBridgeRunning() {
  const existing = await checkBridgeHealth();
  if (existing?.ok) return existing;

  const bridgePath = join(__dirname, "bridge.js");
  const child = spawn(process.execPath, [bridgePath, "--quiet"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      CHROME_DEVKIT_PORT: String(PORT),
      CHROME_DEVKIT_TOKEN: TOKEN
    }
  });
  child.unref();

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const health = await checkBridgeHealth();
    if (health?.ok) return health;
  }

  throw new Error(`Không thể khởi động Local Bridge tại ${BASE_URL}.`);
}

async function callBridgeRpc(method, params = {}) {
  await ensureBridgeRunning();

  const headers = {
    "Content-Type": "application/json"
  };
  if (TOKEN) {
    headers.Authorization = `Bearer ${TOKEN}`;
  }

  const res = await fetch(`${BASE_URL}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({ method, params })
  });

  const data = await res.json().catch(() => null);
  if (res.status === 401) {
    throw new Error(
      "Local Bridge từ chối kết nối (401 Unauthorized). Auth Token trong MCP client không khớp với tiến trình Bridge đang chạy."
    );
  }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Bridge RPC error (${res.status})`);
  }
  return data.result;
}

async function main() {
  // Pre-warm bridge daemon in background so Chrome extension can connect right away
  ensureBridgeRunning().catch((err) => {
    console.error(`[ChromeDevKit MCP] Bridge warmup note: ${err.message}`);
  });

  const server = new McpServer({
    name: "chrome-devkit-mcp",
    version: "2.1.0"
  });

  defineTools(server, callBridgeRpc);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[ChromeDevKit MCP] Fatal error:", err);
  process.exit(1);
});
