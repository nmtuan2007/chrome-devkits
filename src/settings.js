export const FORMAT_META = {
  netscape: {
    id: "netscape",
    label: "Netscape (.txt)",
    shortLabel: "Netscape",
    ext: "txt",
    mime: "text/plain",
    desc: "Compatible with yt-dlp, curl, wget, aria2"
  },
  json: {
    id: "json",
    label: "JSON (.json)",
    shortLabel: "JSON",
    ext: "json",
    mime: "application/json",
    desc: "Compatible with Puppeteer, Playwright, EditThisCookie"
  },
  header: {
    id: "header",
    label: "Cookie Header (.txt)",
    shortLabel: "Header",
    ext: "txt",
    mime: "text/plain",
    desc: "HTTP Header string: Cookie: key=val; ..."
  },
  curl: {
    id: "curl",
    label: "cURL Snippet (.sh)",
    shortLabel: "cURL",
    ext: "sh",
    mime: "text/x-shellscript",
    desc: "cURL command with Cookie & User-Agent"
  }
};

export const DEFAULT_SETTINGS = {
  language: "en",
  downloadSubfolder: "ChromeDevKit",
  filenameTemplate: "{domain}_cookies.{ext}",
  defaultFormat: "netscape",
  conflictAction: "overwrite",
  alwaysSaveAs: false,
  autoRootDomain: true,
  includeSubdomains: true,
  includeSessionCookies: true,
  includeExpiredCookies: false,
  netscapeHeader: true,
  pinnedDomains: [],
  theme: "midnight",
  mcpEnabled: true,
  mcpBridgeUrl: "ws://127.0.0.1:17389",
  mcpToken: "",
  mcpAutoAttachDebugger: true,
  mcpReadOnly: false,
  mcpAllowDebugger: true,
  mcpAllowJsEval: true,
  mcpAllowCookiesWrite: true
};

export function generateMcpToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function sanitizeBridgeUrl(raw) {
  if (typeof raw !== "string") return DEFAULT_SETTINGS.mcpBridgeUrl;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_SETTINGS.mcpBridgeUrl;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return DEFAULT_SETTINGS.mcpBridgeUrl;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return DEFAULT_SETTINGS.mcpBridgeUrl;
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return DEFAULT_SETTINGS.mcpBridgeUrl;
  }
}

const STORAGE_KEY = "chromeDevkitSettings_v2";

/**
 * Strip path traversal and OS-unsafe characters from a relative download subfolder.
 */
export function sanitizeSubfolder(raw) {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized
    .split("/")
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, "").trim())
    .filter((seg) => seg && seg !== "." && seg !== "..");
  return segments.join("/");
}

/**
 * Sanitize a single filename (no path separators or illegal OS characters).
 */
export function sanitizeFilename(raw, fallbackExt = "txt") {
  if (typeof raw !== "string") return `cookies.${fallbackExt}`;
  let cleaned = raw
    .replace(/[\\/<>:"|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  cleaned = cleaned.replace(/^\.+/, "");
  if (!cleaned) return `cookies.${fallbackExt}`;
  return cleaned;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Resolve filename template tokens into a safe relative Chrome Downloads path.
 */
export function buildDownloadPath(settings, context = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  const formatId = FORMAT_META[context.format || merged.defaultFormat]
    ? context.format || merged.defaultFormat
    : "netscape";
  const meta = FORMAT_META[formatId];

  const now = context.now instanceof Date ? context.now : new Date();
  const dateStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const timeStr = `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;

  const rawDomain = (context.domain || "site").replace(/^\.+/, "") || "site";
  const rawHost = (context.host || rawDomain).replace(/^\.+/, "") || rawDomain;

  const template = (merged.filenameTemplate || DEFAULT_SETTINGS.filenameTemplate).trim();
  const interpolate = (str) =>
    str
      .replace(/\{domain\}/gi, rawDomain)
      .replace(/\{host\}/gi, rawHost)
      .replace(/\{date\}/gi, dateStr)
      .replace(/\{time\}/gi, timeStr)
      .replace(/\{format\}/gi, formatId)
      .replace(/\{ext\}/gi, meta.ext);

  const filename = sanitizeFilename(interpolate(template), meta.ext);
  const subfolder = sanitizeSubfolder(interpolate(merged.downloadSubfolder || ""));
  const fullRelativePath = subfolder ? `${subfolder}/${filename}` : filename;

  return {
    subfolder,
    filename,
    fullRelativePath,
    displayPath: `Downloads/${fullRelativePath}`
  };
}

function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  if (!["en", "vi"].includes(s.language)) {
    s.language = DEFAULT_SETTINGS.language;
  }
  if (!FORMAT_META[s.defaultFormat]) s.defaultFormat = DEFAULT_SETTINGS.defaultFormat;
  if (!["overwrite", "uniquify", "prompt"].includes(s.conflictAction)) {
    s.conflictAction = DEFAULT_SETTINGS.conflictAction;
  }
  if (!["midnight", "aurora", "light"].includes(s.theme)) {
    s.theme = DEFAULT_SETTINGS.theme;
  }
  s.downloadSubfolder = sanitizeSubfolder(s.downloadSubfolder);
  if (typeof s.filenameTemplate !== "string" || !s.filenameTemplate.trim()) {
    s.filenameTemplate = DEFAULT_SETTINGS.filenameTemplate;
  }
  if (!Array.isArray(s.pinnedDomains)) {
    s.pinnedDomains = [];
  } else {
    s.pinnedDomains = [...new Set(s.pinnedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  }
  s.mcpEnabled = Boolean(s.mcpEnabled);
  s.mcpBridgeUrl = sanitizeBridgeUrl(s.mcpBridgeUrl);
  s.mcpToken = typeof s.mcpToken === "string" ? s.mcpToken.trim() : "";
  s.mcpAutoAttachDebugger = Boolean(s.mcpAutoAttachDebugger);
  s.mcpReadOnly = Boolean(s.mcpReadOnly);
  s.mcpAllowDebugger = Boolean(s.mcpAllowDebugger);
  s.mcpAllowJsEval = Boolean(s.mcpAllowJsEval);
  s.mcpAllowCookiesWrite = Boolean(s.mcpAllowCookiesWrite);
  return s;
}

export const SETTINGS_STORAGE_KEY = STORAGE_KEY;

export async function loadSettings() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    const raw = res?.[STORAGE_KEY];
    const normalized = normalizeSettings(raw);
    if (!normalized.mcpToken) {
      normalized.mcpToken = generateMcpToken();
      await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    }
    return normalized;
  }
  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(partial) {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...partial });
  if (!next.mcpToken) {
    next.mcpToken = current.mcpToken || generateMcpToken();
  }
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  }
  return next;
}

export async function resetSettings() {
  const current = await loadSettings();
  const next = { ...DEFAULT_SETTINGS, mcpToken: current.mcpToken || generateMcpToken() };
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  }
  return next;
}
