import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signed approve/deny links for push channels (ntfy, Telegram, email). The signature binds
 * the approval id, the decision and an expiry, so a link cannot be reused for the other
 * decision, another approval, or after it expires. The approval itself is still single-use
 * in the broker; the signature only proves the link came from this gateway.
 */
export interface LinkClaims {
  id: string;
  decision: "approve" | "deny";
  /** Unix epoch milliseconds. */
  exp: number;
}

const MIN_KEY_BYTES = 32;

function payload(c: LinkClaims): string {
  return `belaygate-link-v1|${c.id}|${c.decision}|${c.exp}`;
}

function assertKey(key: Uint8Array): void {
  if (key.byteLength < MIN_KEY_BYTES) {
    throw new RangeError(`link signing key must be at least ${MIN_KEY_BYTES} bytes`);
  }
}

export function signLink(claims: LinkClaims, key: Uint8Array): string {
  assertKey(key);
  return createHmac("sha256", key).update(payload(claims)).digest("base64url");
}

export type LinkVerification = { ok: true } | { ok: false; error: "bad_signature" | "expired" };

export function verifyLink(
  claims: LinkClaims,
  signature: string,
  key: Uint8Array,
  now: number = Date.now(),
): LinkVerification {
  assertKey(key);
  const expected = Buffer.from(signLink(claims, key), "base64url");
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, error: "bad_signature" };
  }
  if (now >= claims.exp) return { ok: false, error: "expired" };
  return { ok: true };
}
