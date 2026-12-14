import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";

export function encodeNativeMessage(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function readNativeMessage(stream = process.stdin) {
  return new Promise((resolvePromise, reject) => {
    let buffer = Buffer.alloc(0);

    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const msgLen = buffer.readUInt32LE(0);
      if (msgLen > 1024 * 1024) {
        cleanup();
        reject(new Error("Native message exceeds 1MB limit"));
        return;
      }
      if (buffer.length < 4 + msgLen) return;
      const body = buffer.subarray(4, 4 + msgLen).toString("utf8");
      cleanup();
      try {
        resolvePromise(JSON.parse(body));
      } catch (err) {
        reject(new Error(`Invalid native JSON: ${err.message}`));
      }
    }

    function onEnd() {
      cleanup();
      reject(new Error("EOF before complete native message"));
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    function cleanup() {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    }

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

async function checkHealth(port) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const res = await fetch(`http://${HOST}:${port}/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function handleNativeRequest(req) {
  const port = Number(req?.port || 17389);
  const token = typeof req?.token === "string" ? req.token.trim() : "";
  const action = req?.action || "start_bridge";

  if (action === "status") {
    const health = await checkHealth(port);
    return { ok: true, running: Boolean(health?.ok), health };
  }

  if (action === "stop_bridge") {
    const health = await checkHealth(port);
    if (!health?.ok) {
      return { ok: true, stopped: false, message: "Bridge đang không chạy." };
    }
    if (!health.pid) {
      return { ok: false, error: "Không lấy được PID của tiến trình Bridge." };
    }
    try {
      process.kill(health.pid);
    } catch (err) {
      return { ok: false, error: `Không thể dừng PID ${health.pid}: ${err.message}` };
    }
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (!(await checkHealth(port))) {
        return { ok: true, stopped: true, pid: health.pid, port };
      }
    }
    return { ok: true, stopped: true, pid: health.pid, port };
  }

  if (action === "start_bridge") {
    const existing = await checkHealth(port);
    if (existing?.ok) {
      // If bridge is running with a different token setting, restart it with the extension's token
      if (Boolean(existing.tokenProtected) === Boolean(token)) {
        return { ok: true, alreadyRunning: true, pid: existing.pid, port };
      }
      if (existing.pid) {
        try {
          process.kill(existing.pid);
          await new Promise((r) => setTimeout(r, 300));
        } catch {
          // ignore
        }
      }
    }

    const bridgePath = join(__dirname, "bridge.js");
    const child = spawn(process.execPath, [bridgePath, "--quiet"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        CHROME_DEVKIT_PORT: String(port),
        CHROME_DEVKIT_TOKEN: token
      }
    });
    child.unref();

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const health = await checkHealth(port);
      if (health?.ok) {
        return { ok: true, started: true, pid: health.pid, port };
      }
    }
    return { ok: false, error: `Bridge không phản hồi trên ${HOST}:${port} sau 4 giây.` };
  }

  return { ok: false, error: `Unsupported native action: ${action}` };
}

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  readNativeMessage()
    .then((req) => handleNativeRequest(req))
    .catch((err) => ({ ok: false, error: err?.message || String(err) }))
    .then((res) => {
      process.stdout.write(encodeNativeMessage(res), () => {
        process.exit(0);
      });
    });
}
