import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface AgentEntry {
  name: string;
  token_sha256: string;
}

/** A new agent bearer token and the hash to put in the config. The token is shown once. */
export function generateAgentToken(): { token: string; sha256: string } {
  const token = `bgt_${randomBytes(32).toString("base64url")}`;
  return { token, sha256: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Returns the agent whose token matches, comparing hashes in constant time.
 * Every configured agent is compared, so timing does not reveal which one matched.
 */
export function authenticate(
  header: string | undefined,
  agents: readonly AgentEntry[],
): string | undefined {
  const m = header?.match(/^Bearer\s+(\S+)\s*$/i);
  if (!m) return undefined;
  const given = Buffer.from(hashToken(m[1] as string), "hex");
  let found: string | undefined;
  for (const a of agents) {
    const expected = Buffer.from(a.token_sha256, "hex");
    if (
      expected.length === given.length &&
      timingSafeEqual(expected, given) &&
      found === undefined
    ) {
      found = a.name;
    }
  }
  return found;
}
