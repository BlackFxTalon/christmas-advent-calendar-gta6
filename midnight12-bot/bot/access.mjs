import { createHash, randomBytes } from "node:crypto";

export const ACCESS_TOKEN_PREFIX = "p_";
const ACCESS_TOKEN_PATTERN = /^p_[A-Za-z0-9_-]{16,60}$/u;

export function generateAccessToken() {
  return `${ACCESS_TOKEN_PREFIX}${randomBytes(18).toString("base64url")}`;
}

// Accepts either a bare token ("p_...") or a pasted Telegram deep link
// ("https://t.me/<bot>?start=p_...").
export function normalizeAccessToken(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;

  let candidate = value;
  const linkMatch = value.match(/(?:^|\b)https?:\/\/t\.me\/[A-Za-z0-9_]+\?start=([A-Za-z0-9_-]+)/iu);
  if (linkMatch) {
    candidate = linkMatch[1];
  }
  return ACCESS_TOKEN_PATTERN.test(candidate) ? candidate : null;
}

export function hashAccessToken(token) {
  const normalized = normalizeAccessToken(token);
  if (!normalized) {
    throw new TypeError("Invalid access token format.");
  }
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function buildDeepLink(botUsername, token) {
  const cleanUser = String(botUsername ?? "").trim().replace(/^@/u, "");
  if (!/^[A-Za-z0-9_]{3,64}$/u.test(cleanUser)) {
    throw new TypeError("Invalid Telegram bot username.");
  }
  const normalized = normalizeAccessToken(token);
  if (!normalized) {
    throw new TypeError("Invalid access token format.");
  }
  return `https://t.me/${cleanUser}?start=${normalized}`;
}
