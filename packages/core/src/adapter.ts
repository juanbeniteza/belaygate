import type * as z from "zod";
import type { RiskClass, Target } from "./types.js";

/**
 * The contract between the gateway and a provider adapter (Proxmox, Docker, ...).
 *
 * Core owns policy, approvals, snapshots-before-change and audit. An adapter only:
 * 1. declares its tools with an input schema and a risk class,
 * 2. resolves a call's arguments to live targets and a human-readable summary (`describe`),
 * 3. performs the call (`execute`), and
 * 4. optionally offers snapshots for its targets.
 *
 * Unstable until v1.0.
 */
export interface ProviderAdapter {
  /** Short id used as `Target.provider` and as the tool name prefix, e.g. "pve". */
  readonly id: string;
  readonly tools: readonly AdapterTool[];
  readonly snapshots?: SnapshotProvider;
  /**
   * Re-reads a target from live provider data (current name, node and tags), so policy is
   * evaluated against the present state rather than a stored copy.
   */
  resolveTarget?(target: Target, signal?: AbortSignal): Promise<Target>;
}

export interface ResolvedAction {
  /** Live targets this call touches. Resolved from provider data, never copied from agent input. */
  targets: Target[];
  /** One line for approval prompts and audit, e.g. "Stop LXC 120 (web) on node pve1". */
  summary: string;
}

export interface ExecuteContext {
  /** The action `describe` returned for these same arguments. Execute must act on these targets. */
  action: ResolvedAction;
  signal?: AbortSignal;
}

// biome-ignore lint/suspicious/noExplicitAny: tool inputs are heterogeneous; each tool's schema narrows them.
export interface AdapterTool<Args = any> {
  /** Full tool name including the adapter prefix, e.g. "pve_guest_stop". */
  readonly name: string;
  readonly title: string;
  /** Shown to the agent. Say what it does and what it does not. */
  readonly description: string;
  readonly risk: RiskClass;
  readonly input: z.ZodType<Args>;
  describe(args: Args, signal?: AbortSignal): Promise<ResolvedAction>;
  /**
   * Performs the call and returns JSON-serializable structured data. Strings that come from
   * the managed system (names, descriptions, logs) are untrusted: cap them with `capText`.
   */
  execute(args: Args, ctx: ExecuteContext): Promise<unknown>;
}

export type SnapshotSupport = { ok: true } | { ok: false; reason: string };

export interface SnapshotInfo {
  name: string;
  description?: string;
  /** Unix epoch seconds. */
  createdAt?: number;
  parent?: string;
}

export interface SnapshotProvider {
  /** Whether this target can be snapshotted right now (storage type, guest state). */
  support(target: Target, signal?: AbortSignal): Promise<SnapshotSupport>;
  create(target: Target, name: string, description: string, signal?: AbortSignal): Promise<void>;
  /** Restores the snapshot. If the target was running before, it must be running after. */
  rollback(target: Target, name: string, signal?: AbortSignal): Promise<void>;
  delete(target: Target, name: string, signal?: AbortSignal): Promise<void>;
  list(target: Target, signal?: AbortSignal): Promise<SnapshotInfo[]>;
}

/**
 * Caps untrusted free text from a managed system before it reaches an agent, and strips
 * control characters that could hide content in a terminal.
 */
const UNSAFE_TEXT = new RegExp(
  "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]",
  "g",
);

export function capText(text: string | undefined, max = 500): string | undefined {
  if (text === undefined) return undefined;
  // Keep \n and \t; drop other C0/C1 controls and bidi overrides. Built from a string
  // because formatters rewrite \u escapes in regex literals into invisible characters.
  const clean = text.replace(UNSAFE_TEXT, "");
  return clean.length > max
    ? `${clean.slice(0, max)}… [truncated ${clean.length - max} chars]`
    : clean;
}
