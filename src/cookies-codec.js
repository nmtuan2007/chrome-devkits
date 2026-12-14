import { isJwt } from "./jwt.js";

const AUTH_COOKIE_PATTERN =
  /^(sess|session|sid|sessdata|token|auth|jwt|access_token|refresh_token|id_token|login|csrf|xsrf|phpsessid|jsessionid|asp\.net_sessionid|connect\.sid|__secure-|__host-)/i;

export function isLikelyAuthCookie(name) {
  if (!name) return false;
  return AUTH_COOKIE_PATTERN.test(name) || /(session|token|auth|jwt|secret)/i.test(name);
}

/**
 * Filter cookies according to export/view preferences.
 */
export function filterCookies(cookies, options = {}) {
  const {
    includeSessionCookies = true,
    includeExpiredCookies = false,
    includeSubdomains = true,
    exactHost = ""
  } = options;
  const nowSec = Date.now() / 1000;

  return (cookies || []).filter((c) => {
    if (!includeSessionCookies && (c.session || !c.expirationDate)) return false;
    if (!includeExpiredCookies && c.expirationDate && c.expirationDate < nowSec) return false;
    if (!includeSubdomains && exactHost) {
      const normalized = c.domain.replace(/^\./, "").toLowerCase();
      if (normalized !== exactHost.toLowerCase()) return false;
    }
    return true;
  });
}

export function toNetscape(cookies, { includeHeader = true } = {}) {
  const lines = includeHeader
    ? [
        "# Netscape HTTP Cookie File",
        "# https://curl.se/docs/http-cookies.html",
        "# Generated locally by Chrome DevKit",
        ""
      ]
    : [];

  const seen = new Set();
  for (const c of cookies || []) {
    const key = `${c.domain}\t${c.path || "/"}\t${c.name}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const includeSubdomains = c.domain.startsWith(".") ? "TRUE" : "FALSE";
    const secure = c.secure ? "TRUE" : "FALSE";
    const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    lines.push(
      [
        c.domain,
        includeSubdomains,
        c.path || "/",
        secure,
        expiry,
        c.name,
        c.value ?? ""
      ].join("\t")
    );
  }
  return lines.join("\n") + "\n";
}

export function toJson(cookies) {
  const normalized = (cookies || []).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || "/",
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: c.sameSite || "unspecified",
    session: Boolean(c.session || !c.expirationDate),
    ...(c.expirationDate ? { expirationDate: c.expirationDate } : {})
  }));
  return JSON.stringify(normalized, null, 2);
}

export function toHeaderString(cookies) {
  const seen = new Set();
  const pairs = [];
  for (const c of cookies || []) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    pairs.push(`${c.name}=${c.value ?? ""}`);
  }
  return pairs.join("; ");
}

function escapeShellSingleQuote(str) {
  return String(str).replace(/'/g, `'\\''`);
}

export function toCurlCommand(url, cookies, userAgent = "") {
  const targetUrl = url || "https://example.com";
  const cookieHeader = toHeaderString(cookies);
  const parts = [`curl '${escapeShellSingleQuote(targetUrl)}'`];
  if (cookieHeader) {
    parts.push(`  -H 'Cookie: ${escapeShellSingleQuote(cookieHeader)}'`);
  }
  if (userAgent) {
    parts.push(`  -H 'User-Agent: ${escapeShellSingleQuote(userAgent)}'`);
  }
  return parts.join(" \\\n");
}

export function formatCookiesByType(formatId, cookies, context = {}) {
  switch (formatId) {
    case "json":
      return toJson(cookies);
    case "header":
      return toHeaderString(cookies);
    case "curl":
      return toCurlCommand(context.url, cookies, context.userAgent);
    case "netscape":
    default:
      return toNetscape(cookies, { includeHeader: context.netscapeHeader !== false });
  }
}

/**
 * Build a valid URL for chrome.cookies.set / chrome.cookies.remove.
 */
export function buildCookieUrl(domain, path = "/", secure = false) {
  const cleanDomain = String(domain || "").replace(/^\./, "");
  const protocol = secure ? "https:" : "http:";
  const cleanPath = path && path.startsWith("/") ? path : `/${path || ""}`;
  return `${protocol}//${cleanDomain}${cleanPath}`;
}

/**
 * Parse imported cookies from JSON array, Netscape cookies.txt, or raw Cookie header string.
 */
export function parseImportedCookies(rawText, fallbackUrl = "") {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    return { format: "empty", cookies: [], warnings: ["Input is empty."] };
  }

  const warnings = [];
  let fallbackHost = "";
  let fallbackSecure = true;
  if (fallbackUrl) {
    try {
      const u = new URL(fallbackUrl);
      fallbackHost = u.hostname;
      fallbackSecure = u.protocol === "https:";
    } catch {
      // ignore invalid fallback URL
    }
  }

  // 1. Try JSON
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cookies)
        ? parsed.cookies
        : [parsed];

      const cookies = [];
      for (const item of list) {
        if (!item || typeof item !== "object" || !item.name) continue;
        const domain = item.domain || fallbackHost;
        if (!domain) {
          warnings.push(`Skipped cookie "${item.name}" because domain is missing.`);
          continue;
        }
        const secure = Boolean(item.secure);
        const path = item.path || "/";
        const payload = {
          url: item.url || buildCookieUrl(domain, path, secure),
          name: String(item.name),
          value: item.value !== undefined ? String(item.value) : "",
          domain: String(domain),
          path,
          secure,
          httpOnly: Boolean(item.httpOnly)
        };
        if (item.expirationDate && Number(item.expirationDate) > 0) {
          payload.expirationDate = Number(item.expirationDate);
        }
        if (["no_restriction", "lax", "strict", "unspecified"].includes(item.sameSite)) {
          payload.sameSite = item.sameSite;
        }
        cookies.push(payload);
      }
      return { format: "json", cookies, warnings };
    } catch (err) {
      return { format: "json", cookies: [], warnings: [`Invalid JSON: ${err.message}`] };
    }
  }

  // 2. Try Netscape cookies.txt
  const lines = trimmed.split(/\r?\n/);
  const tabLines = lines.filter((l) => {
    const s = l.trim();
    return s && (!s.startsWith("#") || s.startsWith("#HttpOnly_")) && l.includes("\t");
  });

  if (tabLines.length > 0) {
    const cookies = [];
    for (const rawLine of tabLines) {
      let line = rawLine;
      let httpOnly = false;
      if (line.startsWith("#HttpOnly_")) {
        httpOnly = true;
        line = line.slice("#HttpOnly_".length);
      }
      const cols = line.split("\t");
      if (cols.length < 7) {
        warnings.push(`Netscape line missing columns: ${rawLine.slice(0, 40)}...`);
        continue;
      }
      const [domain, _sub, path, secureStr, expiryStr, name, ...valueParts] = cols;
      if (!domain || !name) continue;
      const secure = secureStr.toUpperCase() === "TRUE";
      const expiry = Number(expiryStr);
      const payload = {
        url: buildCookieUrl(domain, path || "/", secure),
        name,
        value: valueParts.join("\t"),
        domain,
        path: path || "/",
        secure,
        httpOnly
      };
      if (Number.isFinite(expiry) && expiry > 0) {
        payload.expirationDate = expiry;
      }
      cookies.push(payload);
    }
    return { format: "netscape", cookies, warnings };
  }

  // 3. Try raw Cookie Header string: "key1=val1; key2=val2"
  if (trimmed.includes("=")) {
    if (!fallbackHost) {
      return {
        format: "header",
        cookies: [],
        warnings: ["An active domain is required to import a Cookie Header string."]
      };
    }
    const cleanHeader = trimmed.replace(/^cookie:\s*/i, "");
    const cookies = [];
    for (const part of cleanHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!name) continue;
      cookies.push({
        url: buildCookieUrl(fallbackHost, "/", fallbackSecure),
        name,
        value,
        domain: fallbackHost,
        path: "/",
        secure: fallbackSecure,
        httpOnly: false
      });
    }
    return { format: "header", cookies, warnings };
  }

  return {
    format: "unknown",
    cookies: [],
    warnings: ["Unrecognized format (supports JSON, Netscape cookies.txt, or Cookie Header)."]
  };
}

/**
 * Try decoding a cookie/storage value (JWT, JSON, URL-encoded, Base64).
 */
export function tryDecodeValue(value) {
  if (typeof value !== "string" || !value) {
    return { kind: "empty", decoded: "" };
  }
  if (isJwt(value)) {
    return { kind: "jwt", decoded: value };
  }

  // URL decode if changed
  let urlDecoded = value;
  if (/%[0-9A-Fa-f]{2}/.test(value)) {
    try {
      const candidate = decodeURIComponent(value);
      if (candidate !== value) urlDecoded = candidate;
    } catch {
      // ignore malformed URI sequence
    }
  }

  // JSON check
  const trimmed = urlDecoded.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const obj = JSON.parse(trimmed);
      return { kind: "json", decoded: JSON.stringify(obj, null, 2) };
    } catch {
      // not valid JSON
    }
  }

  if (urlDecoded !== value) {
    return { kind: "url", decoded: urlDecoded };
  }

  // Base64 check (only printable UTF-8 result)
  if (/^[A-Za-z0-9+/=_-]{8,}$/.test(trimmed) && trimmed.length % 4 !== 1) {
    try {
      const b64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (/^[\x20-\x7e\r\n\t\u00a0-\uffff]+$/.test(text)) {
        try {
          const parsed = JSON.parse(text);
          return { kind: "base64-json", decoded: JSON.stringify(parsed, null, 2) };
        } catch {
          return { kind: "base64", decoded: text };
        }
      }
    } catch {
      // not valid base64 UTF-8
    }
  }

  return { kind: "raw", decoded: value };
}
