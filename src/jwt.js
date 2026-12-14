export function isJwt(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(trimmed);
}

function decodeBase64Url(segment) {
  let b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  if (pad === 2) b64 += "==";
  else if (pad === 3) b64 += "=";
  else if (pad === 1) throw new Error("Invalid Base64URL length");

  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function formatDurationMs(ms) {
  const abs = Math.abs(ms);
  const sec = Math.floor(abs / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ${min % 60}m`;
  const days = Math.floor(hr / 24);
  return `${days}d ${hr % 24}h`;
}

export function decodeJwt(rawToken) {
  const token = (rawToken || "").trim();
  if (!isJwt(token)) {
    return {
      valid: false,
      errorCode: "invalid_format",
      error: "Invalid JWT format (expected header.payload.signature)."
    };
  }

  try {
    const [rawHeader, rawPayload, signature] = token.split(".");
    const header = JSON.parse(decodeBase64Url(rawHeader));
    const payload = JSON.parse(decodeBase64Url(rawPayload));

    const nowSec = Math.floor(Date.now() / 1000);
    let expStatus = "no-exp";
    let expText = "No expiration (exp)";
    let expDiffMs = null;
    let expiresAt = null;
    let issuedAt = null;

    if (typeof payload.iat === "number") {
      issuedAt = new Date(payload.iat * 1000);
    }

    if (typeof payload.exp === "number") {
      expiresAt = new Date(payload.exp * 1000);
      expDiffMs = (payload.exp - nowSec) * 1000;
      if (expDiffMs > 0) {
        expStatus = "valid";
        expText = `Valid for ${formatDurationMs(expDiffMs)}`;
      } else {
        expStatus = "expired";
        expText = `Expired ${formatDurationMs(expDiffMs)} ago`;
      }
    } else if (typeof payload.nbf === "number" && payload.nbf > nowSec) {
      expStatus = "not-yet-valid";
      expText = "Not yet valid (nbf)";
    }

    return {
      valid: true,
      header,
      payload,
      signature,
      expStatus,
      expText,
      expDiffMs,
      expiresAt,
      issuedAt
    };
  } catch (err) {
    return {
      valid: false,
      errorCode: "decode_failed",
      errorDetail: err.message,
      error: `Cannot decode JWT: ${err.message}`
    };
  }
}
