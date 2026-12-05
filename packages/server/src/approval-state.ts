import { existsSync, readFileSync } from "node:fs";
import {
  type ApprovalRequest,
  type ApprovalStatus,
  type ApprovalStore,
  BelaygateError,
  type ResolvedAction,
} from "@belaygate/core";
import { writeFileAtomic } from "./storage.js";

/** The call an approval would run, kept until it runs or the approval ends. */
export interface StoredCall {
  createdAt: number;
  agent: string;
  tool: string;
  args: unknown;
  action: ResolvedAction;
}

export type StoredOutcome =
  | { ok: true; data: unknown }
  | { ok: false; code: string; message: string; data?: unknown };

/** The result of an approved call, so `gate_await` can return it again. */
export interface StoredResult {
  at: number;
  outcome: StoredOutcome;
}

interface StateFile {
  version: 1;
  approvals: ApprovalRequest[];
  calls: Record<string, StoredCall>;
  results: Record<string, StoredResult>;
}

/** Settled approvals, and their calls and results, are kept this long, then dropped. */
const RETAIN_MS = 24 * 3_600_000;

/**
 * Approvals, the calls they would run and their results, in one JSON file in the state
 * directory, so a restart does not lose pending requests. Every change is written
 * (atomically) before the method returns; a failed write rejects, and the caller fails
 * closed. Without a path, it keeps everything in memory.
 *
 * The gateway is a single process, so the compare-and-set in `transition` is atomic: it
 * runs synchronously between awaits.
 */
export class ApprovalState implements ApprovalStore {
  private approvals = new Map<string, ApprovalRequest>();
  private calls = new Map<string, StoredCall>();
  private results = new Map<string, StoredResult>();
  private readonly path: string | undefined;
  private readonly now: () => number;

  constructor(path?: string, now: () => number = Date.now) {
    this.path = path;
    this.now = now;
    if (path && existsSync(path)) this.load(path);
  }

  // --- ApprovalStore -----------------------------------------------------------------

  async get(id: string): Promise<ApprovalRequest | undefined> {
    const a = this.approvals.get(id);
    return a ? structuredClone(a) : undefined;
  }

  async insert(request: ApprovalRequest): Promise<void> {
    if (this.approvals.has(request.id)) {
      throw new BelaygateError("APPROVAL_DUPLICATE", "duplicate approval id");
    }
    this.approvals.set(request.id, structuredClone(request));
    this.commit(() => this.approvals.delete(request.id));
  }

  async transition(id: string, from: ApprovalStatus, next: ApprovalRequest): Promise<boolean> {
    const current = this.approvals.get(id);
    if (!current || current.status !== from) return false;
    this.approvals.set(id, structuredClone(next));
    this.commit(() => this.approvals.set(id, current));
    return true;
  }

  async list(): Promise<ApprovalRequest[]> {
    return [...this.approvals.values()].map((a) => structuredClone(a));
  }

  // --- calls and results ---------------------------------------------------------------

  getCall(id: string): StoredCall | undefined {
    const c = this.calls.get(id);
    return c ? structuredClone(c) : undefined;
  }

  putCall(id: string, call: StoredCall): void {
    this.calls.set(id, structuredClone(call));
    this.commit(() => this.calls.delete(id));
  }

  deleteCall(id: string): void {
    const old = this.calls.get(id);
    if (!old) return;
    this.calls.delete(id);
    this.commit(() => this.calls.set(id, old));
  }

  getResult(id: string): StoredResult | undefined {
    const r = this.results.get(id);
    return r ? structuredClone(r) : undefined;
  }

  putResult(id: string, result: StoredResult): void {
    this.results.set(id, structuredClone(result));
    this.commit(() => this.results.delete(id));
  }

  // --- persistence -------------------------------------------------------------------

  /** Writes the file, dropping old settled entries. On failure, undoes the change and throws. */
  private commit(undo: () => void): void {
    this.drop();
    if (!this.path) return;
    const doc: StateFile = {
      version: 1,
      approvals: [...this.approvals.values()],
      calls: Object.fromEntries(this.calls),
      results: Object.fromEntries(this.results),
    };
    try {
      writeFileAtomic(this.path, `${JSON.stringify(doc)}\n`);
    } catch (err) {
      undo();
      throw new BelaygateError(
        "APPROVAL_STATE_WRITE",
        `cannot save approvals to ${this.path}: ${(err as Error).message}`,
      );
    }
  }

  private drop(): void {
    const cutoff = this.now() - RETAIN_MS;
    for (const [id, a] of this.approvals) {
      const settled = a.status !== "pending" && a.status !== "approved";
      const end = a.consumedAt ?? a.resolvedAt ?? a.expiresAt;
      if ((settled || a.expiresAt < this.now()) && end < cutoff) {
        this.approvals.delete(id);
        this.calls.delete(id);
        this.results.delete(id);
      }
    }
    for (const id of this.calls.keys()) if (!this.approvals.has(id)) this.calls.delete(id);
    for (const id of this.results.keys()) if (!this.approvals.has(id)) this.results.delete(id);
  }

  private load(path: string): void {
    let doc: StateFile;
    try {
      doc = JSON.parse(readFileSync(path, "utf8")) as StateFile;
    } catch (err) {
      throw new BelaygateError(
        "APPROVAL_STATE_READ",
        `cannot read approvals from ${path}: ${(err as Error).message}. Move the file aside to start without pending approvals.`,
      );
    }
    if (
      doc?.version !== 1 ||
      !Array.isArray(doc.approvals) ||
      typeof doc.calls !== "object" ||
      typeof doc.results !== "object"
    ) {
      throw new BelaygateError("APPROVAL_STATE_READ", `${path} is not a belaygate approvals file`);
    }
    this.approvals = new Map(doc.approvals.map((a) => [a.id, a]));
    this.calls = new Map(Object.entries(doc.calls));
    this.results = new Map(Object.entries(doc.results));
  }
}
