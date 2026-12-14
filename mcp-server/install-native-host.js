#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

export const NATIVE_HOST_NAME = "com.chromedevkit.bridge";

export function parseExtensionId(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--id" && argv[i + 1]) return argv[i + 1].trim();
    if (!argv[i].startsWith("-")) return argv[i].trim();
  }
  return "";
}

export function buildNativeManifest({ extensionId, cmdPath }) {
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error(
      `Extension ID không hợp lệ: "${extensionId}". Hãy copy đúng 32 ký tự ID từ chrome://extensions hoặc từ tab MCP trong popup.`
    );
  }
  return {
    name: NATIVE_HOST_NAME,
    description: "Chrome DevKit Local MCP Bridge Launcher",
    path: cmdPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`]
  };
}

export async function installNativeHost(extensionId, { baseDir = __dirname, skipRegistry = false } = {}) {
  const absDir = resolve(baseDir);
  const cmdPath = join(absDir, "native-host.cmd");
  const manifestPath = join(absDir, `${NATIVE_HOST_NAME}.json`);
  const hostScriptPath = join(absDir, "native-host.js");

  const manifest = buildNativeManifest({ extensionId, cmdPath });
  const cmdContent = `@echo off\r\n"${process.execPath}" "${hostScriptPath}" %*\r\n`;

  await writeFile(cmdPath, cmdContent, "utf8");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const registeredBrowsers = [];
  if (!skipRegistry && process.platform === "win32") {
    const regKeys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`
    ];
    for (const key of regKeys) {
      try {
        await execFileAsync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
        registeredBrowsers.push(key);
      } catch {
        // ignore if reg.exe fails for an individual key
      }
    }
  }

  return { cmdPath, manifestPath, registeredBrowsers };
}

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  const extId = parseExtensionId();
  if (!extId) {
    console.error("Cách dùng: node install-native-host.js <CHROME_EXTENSION_ID>");
    console.error("Mẹo: Vào tab MCP trong popup Chrome DevKit rồi bấm nút 'Copy lệnh cài Start Server'.");
    process.exit(1);
  }
  installNativeHost(extId)
    .then((res) => {
      console.log("Đã cài đặt Native Messaging Host thành công!");
      console.log(`- Launcher : ${res.cmdPath}`);
      console.log(`- Manifest : ${res.manifestPath}`);
      console.log(`- Registry : ${res.registeredBrowsers.length} key(s)`);
      console.log("Bây giờ bạn có thể bấm nút 'Start Server' trực tiếp trong popup Chrome DevKit!");
    })
    .catch((err) => {
      console.error(`Lỗi cài đặt: ${err.message}`);
      process.exit(1);
    });
}
