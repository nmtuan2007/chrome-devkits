#!/usr/bin/env node
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { defineTools } from "./tools.js";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg === "--token" && argv[i + 1]) out.token = argv[++i];
    else if (arg === "--quiet") out.quiet = true;
  }
  return out;
}

const cliArgs = parseArgs(process.argv.slice(2));
const HOST = "127.0.0.1";
const PORT = Number(cliArgs.port || process.env.CHROME_DEVKIT_PORT || 17389);
const EXPECTED_TOKEN = (cliArgs.token ?? process.env.CHROME_DEVKIT_TOKEN ?? "").trim();
const COMMAND_TIMEOUT_MS = 35000;

function safeTokenEquals(a, b) {
  if (!b) return true; // no token configured on bridge
  if (!a) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

/* ==========================================================================
   Active Extension Connection & Pending Command Tracker
   ========================================================================== */

let activeExtension = null; // { ws, authenticated, extensionId, version, capabilities, connectedAt }
const pendingCommands = new Map(); // id -> { resolve, reject, timer }

function rejectAllPending(reason) {
  for (const [id, entry] of pendingCommands.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pendingCommands.delete(id);
  }
}

export function callExtension(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!activeExtension || activeExtension.ws.readyState !== 1) {
      reject(
        new Error(
          "Chrome DevKit extension chưa kết nối tới Local Bridge. Hãy mở Chrome và đảm bảo MCP Bridge đang bật trong popup Chrome DevKit."
        )
      );
      return;
    }
    if (!activeExtension.authenticated) {
      reject(new Error("Chrome DevKit extension chưa xác thực thành công (kiểm tra Auth Token)."));
      return;
    }

    const id = randomUUID();
    const timer = setTimeout(() => {
      pendingCommands.delete(id);
      reject(new Error(`Timeout (${COMMAND_TIMEOUT_MS}ms) khi chờ Chrome DevKit xử lý lệnh '${method}'.`));
    }, COMMAND_TIMEOUT_MS);

    pendingCommands.set(id, { resolve, reject, timer });
    activeExtension.ws.send(
      JSON.stringify({
        type: "command",
        id,
        method,
        params
      })
    );
  });
}

/* ==========================================================================
   HTTP + Streamable HTTP MCP + WebSocket Server
   ========================================================================== */

export function createBridgeServer({ port = PORT, expectedToken = EXPECTED_TOKEN, quiet = cliArgs.quiet } = {}) {
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${HOST}:${port}`);

    if (reqUrl.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        host: HOST,
        port,
        tokenProtected: Boolean(expectedToken),
        extensionConnected: Boolean(activeExtension && activeExtension.ws.readyState === 1 && activeExtension.authenticated),
        extensionId: activeExtension?.extensionId || null,
        extensionVersion: activeExtension?.version || null,
        capabilitiesCount: activeExtension?.capabilities?.length || 0,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000)
      });
      return;
    }

    // Token check for /rpc and /mcp
    if (expectedToken) {
      const authHeader = req.headers.authorization || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const queryToken = reqUrl.searchParams.get("token") || "";
      if (!safeTokenEquals(bearer || queryToken, expectedToken)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing bridge token." });
        return;
      }
    }

    if (reqUrl.pathname === "/rpc" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        if (!body?.method) {
          sendJson(res, 400, { ok: false, error: "Missing 'method' field." });
          return;
        }
        const result = await callExtension(body.method, body.params || {});
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    if (reqUrl.pathname === "/mcp") {
      try {
        const parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
        const mcpServer = new McpServer({
          name: "chrome-devkit-mcp",
          version: "2.1.0"
        });
        defineTools(mcpServer, callExtension);

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined
        });

        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: err?.message || String(err) },
            id: null
          });
        }
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found. Endpoints: /health, /rpc, /mcp, /extension (WS)" });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url || "/", `http://${HOST}:${port}`);
    if (reqUrl.pathname !== "/extension") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    // Security: Block web pages from connecting to local extension WebSocket
    const origin = req.headers.origin || "";
    if (origin && !origin.startsWith("chrome-extension://")) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const queryToken = reqUrl.searchParams.get("token") || "";
    if (expectedToken && !safeTokenEquals(queryToken, expectedToken)) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "auth_error", error: "Auth Token không khớp với Local Bridge." }));
        ws.close(4001, "Invalid token");
      });
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    if (activeExtension?.ws && activeExtension.ws !== ws) {
      try {
        activeExtension.ws.close(1000, "Replaced by newer connection");
      } catch {
        // ignore
      }
      rejectAllPending("Chrome DevKit reconnected.");
    }

    const conn = {
      ws,
      authenticated: !expectedToken,
      extensionId: null,
      version: null,
      capabilities: [],
      connectedAt: Date.now()
    };
    activeExtension = conn;

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }

      if (msg.type === "hello") {
        if (expectedToken && !safeTokenEquals(msg.token, expectedToken)) {
          conn.authenticated = false;
          ws.send(JSON.stringify({ type: "auth_error", error: "Auth Token không khớp với Local Bridge." }));
          ws.close(4001, "Invalid token");
          return;
        }
        conn.authenticated = true;
        conn.extensionId = msg.extensionId || null;
        conn.version = msg.version || null;
        conn.capabilities = Array.isArray(msg.capabilities) ? msg.capabilities : [];
        ws.send(JSON.stringify({ type: "welcome", port }));
        if (!quiet) {
          console.error(
            `[ChromeDevKit Bridge] Extension connected (${conn.extensionId || "unknown"} v${conn.version || "?"}) with ${conn.capabilities.length} commands`
          );
        }
        return;
      }

      if (msg.type === "response" && msg.id) {
        const pending = pendingCommands.get(msg.id);
        if (!pending) return;
        pendingCommands.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Extension command failed"));
        }
      }
    });

    ws.on("close", () => {
      if (activeExtension?.ws === ws) {
        activeExtension = null;
        rejectAllPending("Chrome DevKit extension disconnected.");
        if (!quiet) {
          console.error("[ChromeDevKit Bridge] Extension disconnected");
        }
      }
    });
  });

  return {
    server,
    wss,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, HOST, () => {
          server.removeListener("error", reject);
          const actualPort = server.address()?.port || port;
          if (!quiet) {
            console.error(`[ChromeDevKit Bridge] Listening on http://${HOST}:${actualPort}`);
            console.error(`  - Extension WebSocket : ws://${HOST}:${actualPort}/extension`);
            console.error(`  - Streamable HTTP MCP : http://${HOST}:${actualPort}/mcp`);
            console.error(`  - Token Auth          : ${expectedToken ? "ENABLED" : "DISABLED (Origin-protected)"}`);
          }
          resolve({ host: HOST, port: actualPort });
        });
      });
    },
    stop() {
      rejectAllPending("Bridge stopped.");
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
      return new Promise((resolve) => {
        wss.close(() => {
          server.close(() => resolve());
        });
      });
    }
  };
}

// Run standalone if invoked directly
const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  const bridge = createBridgeServer();
  bridge.start().catch((err) => {
    console.error(`[ChromeDevKit Bridge] Fatal error: ${err.message}`);
    process.exit(1);
  });
}
