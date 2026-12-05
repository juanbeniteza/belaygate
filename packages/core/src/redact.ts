export const REDACTED = "[REDACTED]";

/** Object keys whose values are always redacted, whatever they contain. */
const DEFAULT_KEY_PATTERN =
  /pass(word|wd|phrase)?|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|credential|^sig(nature)?$/i;

/** Secret shapes redacted wherever they appear in a string. */
const DEFAULT_VALUE_PATTERNS: readonly RegExp[] = [
  // Proxmox API token header value: PVEAPIToken=user@realm!tokenid=uuid
  /PVEAPIToken=\S+/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export interface RedactorOptions {
  /** Known secret values (tokens, passwords) to scrub anywhere. Values shorter than 6 characters are ignored. */
  secrets?: readonly string[];
  keyPattern?: RegExp;
  maxDepth?: number;
}

/**
 * Removes secrets from values before they reach audit lines, logs or tool output.
 * Returns a new value; the input is not modified.
 */
export class Redactor {
  private readonly secrets: string[];
  private readonly keyPattern: RegExp;
  private readonly maxDepth: number;

  constructor(options: RedactorOptions = {}) {
    // Longest first so a secret that contains another is removed whole.
    this.secrets = [...new Set(options.secrets ?? [])]
      .filter((s) => s.length >= 6)
      .sort((a, b) => b.length - a.length);
    this.keyPattern = options.keyPattern ?? DEFAULT_KEY_PATTERN;
    this.maxDepth = options.maxDepth ?? 32;
  }

  /** Returns a redactor that also scrubs these values. */
  with(secrets: readonly string[]): Redactor {
    return new Redactor({
      secrets: [...this.secrets, ...secrets],
      keyPattern: this.keyPattern,
      maxDepth: this.maxDepth,
    });
  }

  redactString(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join(REDACTED);
    for (const re of DEFAULT_VALUE_PATTERNS) out = out.replace(re, REDACTED);
    return out;
  }

  redact<T>(value: T): T {
    return this.walk(value, 0, new WeakSet()) as T;
  }

  private walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return this.redactString(value);
    if (value === null || typeof value !== "object") return value;
    if (depth >= this.maxDepth) return "[TRUNCATED]";
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    let out: unknown;
    if (Array.isArray(value)) {
      out = value.map((v) => this.walk(v, depth + 1, seen));
    } else if (value instanceof Error) {
      out = { name: value.name, message: this.redactString(value.message) };
    } else {
      const rec: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        rec[k] =
          this.keyPattern.test(k) && v !== null && v !== undefined && v !== ""
            ? REDACTED
            : this.walk(v, depth + 1, seen);
      }
      out = rec;
    }
    seen.delete(value);
    return out;
  }
}
