import { canonicalJson, sha256Hex } from "../canonical.js";
import { AuditError } from "../errors.js";
import { Redactor } from "../redact.js";
import type { Decision, RiskClass, Target } from "../types.js";

export const AUDIT_SCHEMA_VERSION = 1;
export const GENESIS_HASH = "0".repeat(64);

export type AuditEventType =
  | "tool_call"
  | "approval_created"
  | "approval_resolved"
  | "snapshot_created"
  | "snapshot_pruned"
  | "policy_loaded"
  | "policy_rejected"
  | "gateway_started";

export type AuditResult = "ok" | "error" | "denied" | "pending";

/** What callers record. The log adds v, seq, ts, prev and hash. */
export interface AuditEvent {
  event: AuditEventType;
  result: AuditResult;
  agent?: string;
  tool?: string;
  risk?: RiskClass;
  targets?: Target[];
  decision?: Decision;
  reason?: string;
  rule?: string;
  approval_id?: string;
  snapshot?: { target: string; name: string }[];
  /** Tool arguments. Always redacted before writing. */
  args?: unknown;
  error?: { code: string; message: string };
  duration_ms?: number;
  /** Free-form details, also redacted. */
  detail?: Record<string, unknown>;
}

export interface AuditRecord extends AuditEvent {
  v: typeof AUDIT_SCHEMA_VERSION;
  seq: number;
  ts: string;
  /** Hash of the previous record, or GENESIS_HASH for the first one. */
  prev: string;
  /** sha256 of the canonical JSON of this record without `hash`. */
  hash: string;
}

/** Where audit lines go. Implementations live outside core (JSONL file, syslog, webhook). */
export interface AuditSink {
  /** Must not resolve until the line is durably written. Rejecting makes the caller fail closed. */
  append(line: string, record: AuditRecord): Promise<void>;
}

export interface AuditHead {
  seq: number;
  hash: string;
}

export interface AuditLogOptions {
  redactor?: Redactor;
  now?: () => Date;
  /** Continue an existing chain, e.g. from the last line of the current file. */
  head?: AuditHead;
}

export function hashRecord(record: Omit<AuditRecord, "hash">): string {
  return sha256Hex(canonicalJson(record));
}

/**
 * Append-only, hash-chained audit log. Appends are serialized, so seq and prev stay
 * consistent under concurrent tool calls. If the sink fails, the chain does not advance
 * and append rejects with AUDIT_WRITE_FAILED; callers must then not run the action.
 */
export class AuditLog {
  private readonly sinks: AuditSink[];
  private readonly redactor: Redactor;
  private readonly now: () => Date;
  private head: AuditHead;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(sinks: AuditSink | AuditSink[], options: AuditLogOptions = {}) {
    this.sinks = Array.isArray(sinks) ? sinks : [sinks];
    if (this.sinks.length === 0)
      throw new AuditError("AUDIT_NO_SINK", "at least one sink is required");
    this.redactor = options.redactor ?? new Redactor();
    this.now = options.now ?? (() => new Date());
    this.head = options.head ?? { seq: 0, hash: GENESIS_HASH };
  }

  get currentHead(): AuditHead {
    return { ...this.head };
  }

  append(event: AuditEvent): Promise<AuditRecord> {
    const run = this.queue.then(() => this.write(event));
    // Keep the queue alive after a failure; the failure is reported to this caller only.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(event: AuditEvent): Promise<AuditRecord> {
    const body: Omit<AuditRecord, "hash"> = {
      ...this.redactEvent(event),
      v: AUDIT_SCHEMA_VERSION,
      seq: this.head.seq + 1,
      ts: this.now().toISOString(),
      prev: this.head.hash,
    };
    let record: AuditRecord;
    let line: string;
    try {
      record = { ...body, hash: hashRecord(body) };
      line = canonicalJson(record);
    } catch (err) {
      throw new AuditError(
        "AUDIT_ENCODE_FAILED",
        `cannot encode audit record: ${(err as Error).message}`,
        {
          cause: err,
        },
      );
    }
    try {
      for (const sink of this.sinks) await sink.append(line, record);
    } catch (err) {
      throw new AuditError("AUDIT_WRITE_FAILED", "audit write failed; action not performed", {
        cause: err,
      });
    }
    this.head = { seq: record.seq, hash: record.hash };
    return record;
  }

  private redactEvent(event: AuditEvent): AuditEvent {
    const out: AuditEvent = { ...event };
    if (event.args !== undefined) out.args = this.redactor.redact(event.args);
    if (event.detail !== undefined) out.detail = this.redactor.redact(event.detail);
    if (event.error !== undefined) {
      out.error = {
        code: event.error.code,
        message: this.redactor.redactString(event.error.message),
      };
    }
    return out;
  }
}

export type ChainVerification =
  | { ok: true; count: number; head: AuditHead }
  | { ok: false; count: number; line: number; error: string };

/**
 * Verifies a sequence of JSONL audit lines. `start` is the head the first line should
 * follow (GENESIS for a fresh log, or the last head of the previous rotated file).
 */
export function verifyAuditLines(
  lines: Iterable<string>,
  start: AuditHead = { seq: 0, hash: GENESIS_HASH },
): ChainVerification {
  let head = start;
  let count = 0;
  let lineNo = 0;
  for (const raw of lines) {
    lineNo++;
    if (raw.trim() === "") continue;
    const fail = (error: string): ChainVerification => ({ ok: false, count, line: lineNo, error });
    let rec: AuditRecord;
    try {
      rec = JSON.parse(raw) as AuditRecord;
    } catch {
      return fail("not valid JSON");
    }
    if (rec.v !== AUDIT_SCHEMA_VERSION) return fail(`unsupported schema version ${String(rec.v)}`);
    if (rec.seq !== head.seq + 1) return fail(`expected seq ${head.seq + 1}, found ${rec.seq}`);
    if (rec.prev !== head.hash) return fail("prev does not match the previous record's hash");
    const { hash, ...body } = rec;
    if (hashRecord(body) !== hash) return fail("hash mismatch: record was modified");
    head = { seq: rec.seq, hash };
    count++;
  }
  return { ok: true, count, head };
}
