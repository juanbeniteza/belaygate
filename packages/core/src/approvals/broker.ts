import { randomBytes } from "node:crypto";
import { ApprovalError } from "../errors.js";
import type { RiskClass, Target } from "../types.js";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "consumed";

export interface ApprovalRequest {
  id: string;
  agent: string;
  tool: string;
  risk: RiskClass;
  targets: Target[];
  /** Hash of the canonical tool arguments. The approval is valid only for exactly these. */
  argsHash: string;
  /** What a human sees: resolved names, ids and operation. */
  summary: string;
  /** Rule that asked for approval, for display and audit. */
  rule: string | undefined;
  channels: string[];
  outOfBandOnly: boolean;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  resolvedVia?: string;
  consumedAt?: number;
}

/**
 * Persistence for approvals. `transition` must be atomic: it applies `next` only if the
 * stored status still equals `from`, which is what makes approvals single-use.
 */
export interface ApprovalStore {
  get(id: string): Promise<ApprovalRequest | undefined>;
  insert(request: ApprovalRequest): Promise<void>;
  transition(id: string, from: ApprovalStatus, next: ApprovalRequest): Promise<boolean>;
  list(): Promise<ApprovalRequest[]>;
}

export class MemoryApprovalStore implements ApprovalStore {
  private readonly items = new Map<string, ApprovalRequest>();

  async get(id: string) {
    const item = this.items.get(id);
    return item ? structuredClone(item) : undefined;
  }

  async insert(request: ApprovalRequest) {
    if (this.items.has(request.id)) throw new ApprovalError("APPROVAL_DUPLICATE", "duplicate id");
    this.items.set(request.id, structuredClone(request));
  }

  async transition(id: string, from: ApprovalStatus, next: ApprovalRequest) {
    const current = this.items.get(id);
    if (!current || current.status !== from) return false;
    this.items.set(id, structuredClone(next));
    return true;
  }

  async list() {
    return [...this.items.values()].map((i) => structuredClone(i));
  }
}

export interface CreateApprovalInput {
  agent: string;
  tool: string;
  risk: RiskClass;
  targets: readonly Target[];
  argsHash: string;
  summary: string;
  rule: string | undefined;
  channels: readonly string[];
  outOfBandOnly: boolean;
  expiresMs: number;
}

export interface ResolveInput {
  decision: "approve" | "deny";
  /** Who resolved it (a username, an ntfy topic, "cli:root"). Recorded, not trusted. */
  by: string;
  /** Channel id that delivered the decision. Must be one of the request's channels. */
  via: string;
  /** Whether that channel is out of band (the agent cannot reach it). Set by the server, never by the caller's input. */
  viaOutOfBand: boolean;
}

export interface BrokerOptions {
  now?: () => number;
  newId?: () => string;
}

/** 128 random bits, base32 (lowercase, no padding): safe in URLs and easy to read aloud. */
export function newApprovalId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = randomBytes(16);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Lifecycle: pending -> approved | denied | expired; approved -> consumed | expired.
 * Every transition is a compare-and-set on the store, so two racing resolutions or two
 * racing executions cannot both succeed.
 */
export class ApprovalBroker {
  private readonly store: ApprovalStore;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(store: ApprovalStore, options: BrokerOptions = {}) {
    this.store = store;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? newApprovalId;
  }

  async create(input: CreateApprovalInput): Promise<ApprovalRequest> {
    if (input.channels.length === 0) {
      throw new ApprovalError("APPROVAL_NO_CHANNEL", "an approval needs at least one channel");
    }
    if (!(input.expiresMs > 0)) {
      throw new ApprovalError("APPROVAL_BAD_EXPIRY", "expiresMs must be positive");
    }
    const createdAt = this.now();
    const request: ApprovalRequest = {
      id: this.newId(),
      agent: input.agent,
      tool: input.tool,
      risk: input.risk,
      targets: input.targets.map((t) => ({ ...t })),
      argsHash: input.argsHash,
      summary: input.summary,
      rule: input.rule,
      channels: [...input.channels],
      outOfBandOnly: input.outOfBandOnly,
      status: "pending",
      createdAt,
      expiresAt: createdAt + input.expiresMs,
    };
    await this.store.insert(request);
    return request;
  }

  /** Current state, with expiry applied. Throws APPROVAL_NOT_FOUND. */
  async get(id: string): Promise<ApprovalRequest> {
    const req = await this.store.get(id);
    if (!req) throw new ApprovalError("APPROVAL_NOT_FOUND", `no approval with id ${id}`);
    return this.expireIfDue(req);
  }

  async listPending(): Promise<ApprovalRequest[]> {
    const all = await this.store.list();
    const live = await Promise.all(all.map((r) => this.expireIfDue(r)));
    return live.filter((r) => r.status === "pending").sort((a, b) => a.createdAt - b.createdAt);
  }

  async resolve(id: string, input: ResolveInput): Promise<ApprovalRequest> {
    const req = await this.get(id);
    if (req.status === "expired") throw new ApprovalError("APPROVAL_EXPIRED", "approval expired");
    if (req.status !== "pending") {
      throw new ApprovalError("APPROVAL_ALREADY_RESOLVED", `approval is already ${req.status}`);
    }
    if (!req.channels.includes(input.via)) {
      throw new ApprovalError(
        "APPROVAL_CHANNEL_NOT_ALLOWED",
        `channel "${input.via}" may not resolve this approval (allowed: ${req.channels.join(", ")})`,
      );
    }
    if (req.outOfBandOnly && !input.viaOutOfBand) {
      throw new ApprovalError(
        "APPROVAL_OUT_OF_BAND_REQUIRED",
        "this approval must come from an out-of-band channel",
      );
    }
    const next: ApprovalRequest = {
      ...req,
      status: input.decision === "approve" ? "approved" : "denied",
      resolvedAt: this.now(),
      resolvedBy: input.by,
      resolvedVia: input.via,
    };
    if (!(await this.store.transition(id, "pending", next))) {
      throw new ApprovalError("APPROVAL_RACE", "approval changed while resolving; read it again");
    }
    return next;
  }

  /**
   * Marks an approved request as used, exactly once. The caller must pass the agent and the
   * hash of the arguments it is about to execute; both must equal what was approved.
   */
  async consume(id: string, expect: { agent: string; argsHash: string }): Promise<ApprovalRequest> {
    const req = await this.get(id);
    if (req.agent !== expect.agent) {
      throw new ApprovalError("APPROVAL_AGENT_MISMATCH", "approval belongs to another agent");
    }
    if (req.argsHash !== expect.argsHash) {
      throw new ApprovalError("APPROVAL_ARGS_MISMATCH", "arguments differ from what was approved");
    }
    switch (req.status) {
      case "approved":
        break;
      case "pending":
        throw new ApprovalError("APPROVAL_PENDING", "approval is still pending");
      case "consumed":
        throw new ApprovalError("APPROVAL_CONSUMED", "approval was already used");
      case "expired":
        throw new ApprovalError("APPROVAL_EXPIRED", "approval expired");
      case "denied":
        throw new ApprovalError("APPROVAL_DENIED", "approval was denied");
    }
    const next: ApprovalRequest = { ...req, status: "consumed", consumedAt: this.now() };
    if (!(await this.store.transition(id, "approved", next))) {
      throw new ApprovalError("APPROVAL_CONSUMED", "approval was already used");
    }
    return next;
  }

  private async expireIfDue(req: ApprovalRequest): Promise<ApprovalRequest> {
    if ((req.status === "pending" || req.status === "approved") && this.now() >= req.expiresAt) {
      const next: ApprovalRequest = { ...req, status: "expired" };
      if (await this.store.transition(req.id, req.status, next)) return next;
      const fresh = await this.store.get(req.id);
      return fresh ? this.expireIfDue(fresh) : next;
    }
    return req;
  }
}
