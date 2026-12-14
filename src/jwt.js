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
  if (sec < 60) return `${sec} giây`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} phút`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} giờ ${min % 60} phút`;
  const days = Math.floor(hr / 24);
  return `${days} ngày ${hr % 24} giờ`;
}

export function decodeJwt(rawToken) {
  const token = (rawToken || "").trim();
  if (!isJwt(token)) {
    return { valid: false, error: "Chuỗi không đúng định dạng JWT (header.payload.signature)." };
  }

  try {
    const [rawHeader, rawPayload, signature] = token.split(".");
    const header = JSON.parse(decodeBase64Url(rawHeader));
    const payload = JSON.parse(decodeBase64Url(rawPayload));

    const nowSec = Math.floor(Date.now() / 1000);
    let expStatus = "no-exp";
    let expText = "Không có thời hạn (exp)";
    let expiresAt = null;
    let issuedAt = null;

    if (typeof payload.iat === "number") {
      issuedAt = new Date(payload.iat * 1000);
    }

    if (typeof payload.exp === "number") {
      expiresAt = new Date(payload.exp * 1000);
      const diffMs = (payload.exp - nowSec) * 1000;
      if (diffMs > 0) {
        expStatus = "valid";
        expText = `Còn hạn ${formatDurationMs(diffMs)}`;
      } else {
        expStatus = "expired";
        expText = `Đã hết hạn ${formatDurationMs(diffMs)} trước`;
      }
    } else if (typeof payload.nbf === "number" && payload.nbf > nowSec) {
      expStatus = "not-yet-valid";
      expText = "Chưa đến thời điểm hiệu lực (nbf)";
    }

    return {
      valid: true,
      header,
      payload,
      signature,
      expStatus,
      expText,
      expiresAt,
      issuedAt
    };
  } catch (err) {
    return { valid: false, error: `Không thể giải mã JWT: ${err.message}` };
  }
}
