import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { BelaygateError, tryParseDuration } from "@belaygate/core";
import { parse as parseYaml } from "yaml";
import * as z from "zod";

const duration = z
  .string()
  .refine((s) => tryParseDuration(s) !== undefined, "expected a duration such as 1h or 7d");

const sha256Hex = z
  .string({
    error:
      'expected a quoted string, e.g. token_sha256: "3f2a..." (an unquoted hash can read as a number)',
  })
  .regex(/^[0-9a-f]{64}$/, "expected a lowercase hex SHA-256 digest");

export const configSchema = z.strictObject({
  listen: z
    .strictObject({
      /** Bind address. Use a LAN or tailnet address, never a public one. */
      host: z.string().min(1).default("127.0.0.1"),
      /** 0 picks a free port. */
      port: z.number().int().min(0).max(65535).default(8787),
    })
    .prefault({}),
  /** Base URL phones and browsers use to reach this gateway, for approval links. */
  public_url: z.url().optional(),
  /** Path to the policy file. Must not be writable by group or others. */
  policy: z.string().min(1),
  /** Holds the audit log, snapshot ledger, link signing key and admin socket. */
  state_dir: z.string().min(1),
  /** Admin socket path. Default: <state_dir>/admin.sock. Unix socket paths are limited to 107 bytes. */
  admin_socket: z.string().min(1).optional(),
  agents: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
        /** SHA-256 of the agent's bearer token. Create both with `belaygate agent-token`. */
        token_sha256: sha256Hex,
      }),
    )
    .min(1),
  proxmox: z.strictObject({
    url: z.url(),
    /** File containing `user@realm!tokenid=secret`, mode 0600. */
    token_file: z.string().min(1),
    /** SHA-256 certificate fingerprint(s) to pin. Recommended for self-signed setups. */
    fingerprint: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    ca_file: z.string().optional(),
    insecure_skip_verify: z.boolean().default(false),
  }),
  approvals: z
    .strictObject({
      ntfy: z
        .strictObject({
          url: z.url().default("https://ntfy.sh"),
          /** Use a long random topic, or a protected topic with `token_file`. */
          topic: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
          token_file: z.string().optional(),
        })
        .optional(),
    })
    .prefault({}),
  snapshots: z
    .strictObject({
      /** Gateway snapshots older than this are deleted. */
      ttl: duration.default("7d"),
      /** At most this many gateway snapshots per guest; oldest are deleted first. */
      keep: z.number().int().min(1).max(50).default(3),
    })
    .prefault({}),
});

export type GatewayConfig = z.output<typeof configSchema>;

export interface LoadedConfig {
  config: GatewayConfig;
  /** Absolute path of the config file; relative paths inside it resolve against its folder. */
  path: string;
  resolvePath(p: string): string;
}

export function parseConfig(text: string, path: string): LoadedConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text, { uniqueKeys: true });
  } catch (err) {
    throw new BelaygateError("CONFIG_PARSE", `config is not valid YAML: ${(err as Error).message}`);
  }
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new BelaygateError(
      "CONFIG_INVALID",
      `invalid config ${path}:\n${z.prettifyError(result.error)}`,
    );
  }
  const base = dirname(resolve(path));
  return {
    config: result.data,
    path: resolve(path),
    resolvePath: (p) => (isAbsolute(p) ? p : resolve(base, p)),
  };
}

export function loadConfig(path: string): LoadedConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new BelaygateError(
      "CONFIG_READ",
      `cannot read config ${path}: ${(err as Error).message}`,
    );
  }
  return parseConfig(text, path);
}

/**
 * Reads a secret file and refuses it if group or others can read or write it.
 * Returns the trimmed content.
 */
export function readSecretFile(path: string, what: string): string {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (err) {
    throw new BelaygateError(
      "SECRET_READ",
      `cannot read ${what} ${path}: ${(err as Error).message}`,
    );
  }
  if ((mode & 0o077) !== 0) {
    throw new BelaygateError(
      "SECRET_PERMISSIONS",
      `${what} ${path} is accessible by group or others (mode ${(mode & 0o777).toString(8)}); run: chmod 600 ${path}`,
    );
  }
  const value = readFileSync(path, "utf8").trim();
  if (value.length === 0) throw new BelaygateError("SECRET_EMPTY", `${what} ${path} is empty`);
  return value;
}

/** The policy must not be writable by anyone but its owner, so an agent's user cannot edit it. */
export function checkPolicyPermissions(path: string): void {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (err) {
    throw new BelaygateError(
      "POLICY_READ",
      `cannot read policy ${path}: ${(err as Error).message}`,
    );
  }
  if ((mode & 0o022) !== 0) {
    throw new BelaygateError(
      "POLICY_PERMISSIONS",
      `policy ${path} is writable by group or others (mode ${(mode & 0o777).toString(8)}); run: chmod 644 ${path}`,
    );
  }
}

/** Splits a Proxmox token file `user@realm!name=secret`. */
export function parsePveToken(value: string): { tokenId: string; tokenSecret: string } {
  const idx = value.indexOf("=");
  if (idx <= 0 || idx === value.length - 1) {
    throw new BelaygateError(
      "PVE_TOKEN_FORMAT",
      "Proxmox token file must contain user@realm!tokenid=secret",
    );
  }
  return { tokenId: value.slice(0, idx), tokenSecret: value.slice(idx + 1) };
}
