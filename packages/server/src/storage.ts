import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import {
  type AuditHead,
  type AuditRecord,
  type AuditSink,
  BelaygateError,
  GENESIS_HASH,
  type Target,
  verifyAuditLines,
} from "@belaygate/core";

/** Appends audit lines to a JSONL file and syncs each one to disk before returning. */
export class JsonlAuditSink implements AuditSink {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async append(line: string): Promise<void> {
    const fh = await open(this.path, "a", 0o640);
    try {
      await fh.appendFile(`${line}\n`, "utf8");
      await fh.datasync();
    } finally {
      await fh.close();
    }
  }
}

/** Keeps the most recent records in memory for `gate_audit_query` and the admin API. */
export class RecentAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];
  private readonly max: number;

  constructor(max = 1000) {
    this.max = max;
  }

  async append(_line: string, record: AuditRecord): Promise<void> {
    this.records.push(record);
    if (this.records.length > this.max) this.records.splice(0, this.records.length - this.max);
  }
}

/**
 * Reads and verifies an existing audit file, returning the head to continue from.
 * Refuses to continue a broken chain: someone or something changed the log.
 */
export function loadAuditHead(path: string): { head: AuditHead; records: AuditRecord[] } {
  if (!existsSync(path)) return { head: { seq: 0, hash: GENESIS_HASH }, records: [] };
  const lines = readFileSync(path, "utf8").split("\n");
  const result = verifyAuditLines(lines);
  if (!result.ok) {
    throw new BelaygateError(
      "AUDIT_CHAIN_BROKEN",
      `audit log ${path} failed verification at line ${result.line}: ${result.error}. ` +
        "Investigate before starting; move the file aside to begin a new chain.",
    );
  }
  const records = lines.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as AuditRecord);
  return { head: result.head, records: records.slice(-1000) };
}

/** Writes a file atomically: temp file, fsync, rename. */
export function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export interface LedgerEntry {
  /** Snapshot name on the provider, always starting with `belay-`. */
  name: string;
  target: Target;
  createdAt: number;
  agent: string;
  tool: string;
  rolledBackAt?: number;
}

/**
 * Snapshots the gateway took itself. Only these are ever pruned or used by
 * `gate_rollback_last`; snapshots made by people or other tools are never touched.
 */
export class SnapshotLedger {
  private entries: LedgerEntry[];
  private readonly path: string | undefined;

  constructor(path?: string) {
    this.path = path;
    this.entries = [];
    if (path && existsSync(path)) {
      const doc = JSON.parse(readFileSync(path, "utf8")) as {
        version: number;
        entries: LedgerEntry[];
      };
      if (doc.version !== 1)
        throw new BelaygateError("LEDGER_VERSION", `unsupported ledger version ${doc.version}`);
      this.entries = doc.entries;
    }
  }

  all(): LedgerEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  add(entry: LedgerEntry): void {
    this.entries.push(entry);
    this.save();
  }

  update(name: string, targetKey: string, patch: Partial<LedgerEntry>): void {
    const e = this.entries.find((x) => x.name === name && targetKeyOf(x.target) === targetKey);
    if (e) Object.assign(e, patch);
    this.save();
  }

  remove(name: string, targetKey: string): void {
    this.entries = this.entries.filter(
      (x) => !(x.name === name && targetKeyOf(x.target) === targetKey),
    );
    this.save();
  }

  /** Most recent entry not yet rolled back, optionally for one target id. */
  latest(filter?: { provider?: string; id?: string }): LedgerEntry | undefined {
    return [...this.entries]
      .reverse()
      .find(
        (e) =>
          e.rolledBackAt === undefined &&
          (filter?.provider === undefined || e.target.provider === filter.provider) &&
          (filter?.id === undefined || e.target.id === filter.id),
      );
  }

  private save(): void {
    if (this.path)
      writeFileAtomic(
        this.path,
        `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`,
      );
  }
}

export function targetKeyOf(t: Target): string {
  return `${t.provider}/${t.kind}/${t.id}`;
}
