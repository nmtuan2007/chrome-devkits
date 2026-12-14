const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
  "com.vn", "net.vn", "org.vn", "edu.vn", "gov.vn", "info.vn",
  "com.au", "net.au", "org.au", "edu.au",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp",
  "com.cn", "net.cn", "org.cn", "com.tw", "com.hk",
  "com.sg", "co.kr", "com.br", "co.in", "co.id", "co.th",
  "com.my", "com.ph", "com.mx", "co.nz"
]);

const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "msclkid", "twclid", "yclid",
  "mc_cid", "mc_eid", "igshid", "si", "_hsenc", "_hsmi",
  "vero_conv", "vero_id", "spm_id_from", "vd_source", "ref_src",
  "ref_url", "mkt_tok"
]);

export function isIpAddress(host) {
  if (!host) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(":") || (host.startsWith("[") && host.endsWith("]"))) return true;
  return false;
}

export function isRestrictedUrl(url) {
  if (!url || typeof url !== "string") return true;
  const lower = url.trim().toLowerCase();
  if (
    lower.startsWith("chrome://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("view-source:") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("file://")
  ) {
    return true;
  }
  if (
    lower.startsWith("https://chromewebstore.google.com") ||
    lower.startsWith("https://chrome.google.com/webstore")
  ) {
    return true;
  }
  return false;
}

export function extractHostFromUrl(url) {
  if (!url || typeof url !== "string") {
    return { valid: false, host: "", origin: "", protocol: "", pathname: "" };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { valid: false, host: "", origin: "", protocol: parsed.protocol, pathname: "" };
    }
    return {
      valid: true,
      host: parsed.hostname.toLowerCase(),
      origin: parsed.origin,
      protocol: parsed.protocol,
      pathname: parsed.pathname
    };
  } catch {
    return { valid: false, host: "", origin: "", protocol: "", pathname: "" };
  }
}

export function normalizeDomainInput(input) {
  if (!input || typeof input !== "string") return "";
  let val = input.trim().toLowerCase();
  if (!val) return "";
  if (val.includes("://")) {
    const extracted = extractHostFromUrl(val);
    if (extracted.valid) return extracted.host;
  }
  val = val.replace(/^\.+/, "").split("/")[0].split(":")[0].trim();
  return val;
}

export function getRootDomain(host) {
  const clean = normalizeDomainInput(host);
  if (!clean) return "";
  if (clean === "localhost" || isIpAddress(clean)) return clean;

  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;

  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function cleanTrackingParams(url) {
  try {
    const parsed = new URL(url);
    let removed = 0;
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
        removed++;
      }
    }
    return { url: parsed.toString(), removed };
  } catch {
    return { url: url || "", removed: 0 };
  }
}
