import { randomBytes } from "node:crypto";
import {
  type AdapterTool,
  type ApprovalBroker,
  type ApprovalRequest,
  type AuditEvent,
  type AuditLog,
  type AuditRecord,
  BelaygateError,
  type Evaluation,
  formatTarget,
  hashArgs,
  type Policy,
  type ProviderAdapter,
  type ResolvedAction,
  type RiskClass,
  type Target,
} from "@belaygate/core";
import * as z from "zod";
import { ApprovalState } from "./approval-state.js";
import type { ApprovalChannel } from "./channels.js";
import { type SnapshotLedger, targetKeyOf } from "./storage.js";

type Failure = { ok: false; code: string; message: string };

/** What a tool call returns to the MCP layer. */
export type Outcome =
  | { ok: true; data: unknown }
  | { ok: false; code: string; message: string; data?: unknown };

export interface ExposedTool {
  name: string;
  title: string;
  description: string;
  risk: RiskClass;
  inputSchema: Record<string, unknown>;
}

export interface GatewayOptions {
  adapters: ProviderAdapter[];
  /** Returns the current policy; called on every request so reloads take effect at once. */
  policy: () => Policy;
  audit: AuditLog;
  /** Recent records for `gate_audit_query`. */
  recentAudit: () => readonly AuditRecord[];
  broker: ApprovalBroker;
  channels: ApprovalChannel[];
  ledger: SnapshotLedger;
  /** Pending calls and results of approvals. Use the same object as the broker's store. */
  state?: ApprovalState;
  /** Longest a single `gate_await` call blocks. Default 45 s (under common client timeouts). */
  awaitMaxMs?: number;
  awaitPollMs?: number;
  now?: () => number;
}

/** A tool as the gateway sees it: an adapter tool or a built-in gate tool. */
interface Tool {
  name: string;
  title: string;
  description: string;
  risk: RiskClass;
  input: z.ZodType;
  /** Gate tools that only read gateway state skip policy evaluation. */
  bypassPolicy?: boolean;
  describe(args: unknown, agent: string, signal?: AbortSignal): Promise<ResolvedAction>;
  execute(
    args: unknown,
    action: ResolvedAction,
    agent: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  provider?: ProviderAdapter;
}

const TOOL_NAME = /^[a-z][a-z0-9]*_[a-z0-9_]+$/;
export const GATEWAY_SNAPSHOT_PREFIX = "belay-";

/**
 * The request pipeline. Every tool call goes through here, whatever the transport:
 *
 *   validate input -> resolve live targets -> evaluate policy
 *     deny  -> audit, refuse
 *     ask   -> create approval, notify, return pending (gate_await resumes it)
 *     allow -> snapshot if required -> audit "started" -> execute -> audit result
 *              (reads: execute -> audit, and the result is withheld if the audit fails)
 *
 * Every failure before execution stops the call (fail closed).
 */
export class Gateway {
  private readonly tools = new Map<string, Tool>();
  private readonly state: ApprovalState;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly inflight = new Map<string, Promise<Outcome>>();
  private readonly opts: GatewayOptions;
  private readonly now: () => number;

  constructor(options: GatewayOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.state = options.state ?? new ApprovalState(undefined, this.now);
    for (const adapter of options.adapters) {
      for (const t of adapter.tools) this.register(fromAdapter(adapter, t));
    }
    for (const t of this.gateTools()) this.register(t);
    const known = new Set(options.channels.map((c) => c.id));
    this.checkPolicyChannels(options.policy(), known);
  }

  /** Throws if the policy names an approval channel this gateway does not have. */
  checkPolicyChannels(policy: Policy, known = new Set(this.opts.channels.map((c) => c.id))): void {
    const doc = policy.document;
    const used = new Set([
      ...doc.defaults.approval.channels,
      ...doc.rules.flatMap((r) => r.approval?.channels ?? []),
    ]);
    const missing = [...used].filter((c) => !known.has(c));
    if (missing.length > 0) {
      throw new BelaygateError(
        "POLICY_UNKNOWN_CHANNEL",
        `policy uses approval channel(s) ${missing.join(", ")} that are not configured (configured: ${[...known].join(", ")})`,
      );
    }
  }

  listTools(): ExposedTool[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      risk: t.risk,
      inputSchema: jsonSchema(t.input),
    }));
  }

  async call(
    agent: string,
    name: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const tool = this.tools.get(name);
    if (!tool) return fail("UNKNOWN_TOOL", `no tool named ${name}`);

    const parsed = tool.input.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return fail("INVALID_ARGUMENTS", z.prettifyError(parsed.error));
    }
    const args = parsed.data;

    if (tool.bypassPolicy) {
      try {
        return {
          ok: true,
          data: await tool.execute(args, { targets: [], summary: "" }, agent, signal),
        };
      } catch (err) {
        return failFrom(err);
      }
    }

    let action: ResolvedAction;
    try {
      action = await tool.describe(args, agent, signal);
    } catch (err) {
      const f = failFrom(err);
      await this.auditSafe({
        event: "tool_call",
        result: "error",
        agent,
        tool: name,
        risk: tool.risk,
        args,
        error: errInfo(f),
      });
      return f;
    }

    let evaluation: Evaluation;
    try {
      evaluation = this.opts
        .policy()
        .evaluate({ agent, tool: name, risk: tool.risk, targets: action.targets });
    } catch (err) {
      return failFrom(err);
    }

    const base: AuditEvent = {
      event: "tool_call",
      result: "denied",
      agent,
      tool: name,
      risk: tool.risk,
      targets: action.targets,
      decision: evaluation.decision,
      reason: evaluation.reason,
      ...(evaluation.rule !== undefined && { rule: evaluation.rule }),
      args,
    };

    if (evaluation.decision === "deny") {
      const audited = await this.auditOrFail({ ...base, result: "denied" });
      if (audited) return audited;
      return fail("DENIED", denial(evaluation));
    }

    if (evaluation.decision === "ask") {
      return this.requestApproval(agent, tool, args, action, evaluation, base);
    }

    return this.run(agent, tool, args, action, evaluation, undefined, signal);
  }

  /** Called by approval channels (CLI, signed links). */
  async resolveApproval(
    id: string,
    decision: "approve" | "deny",
    by: string,
    via: string,
  ): Promise<ApprovalRequest> {
    const channel = this.opts.channels.find((c) => c.id === via);
    if (!channel) throw new BelaygateError("APPROVAL_UNKNOWN_CHANNEL", `unknown channel ${via}`);
    const req = await this.opts.broker.resolve(id, {
      decision,
      by,
      via,
      viaOutOfBand: channel.outOfBand,
    });
    await this.auditSafe({
      event: "approval_resolved",
      result: decision === "approve" ? "ok" : "denied",
      agent: req.agent,
      tool: req.tool,
      approval_id: id,
      detail: { by, via, decision },
    });
    return req;
  }

  listPending(): Promise<ApprovalRequest[]> {
    return this.opts.broker.listPending();
  }

  /** Runs `fn` while holding the locks for these targets (used by snapshot pruning). */
  async withTargets<T>(targets: readonly Target[], fn: () => Promise<T>): Promise<T> {
    const release = await this.lock(targets.map(targetKeyOf));
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // --- pipeline steps -------------------------------------------------------------------

  private async requestApproval(
    agent: string,
    tool: Tool,
    args: unknown,
    action: ResolvedAction,
    evaluation: Evaluation,
    base: AuditEvent,
  ): Promise<Outcome> {
    const approval = evaluation.approval;
    if (!approval) return fail("INTERNAL", "ask decision without approval settings");
    const channels = approval.outOfBandOnly
      ? approval.channels.filter((c) => this.opts.channels.find((x) => x.id === c)?.outOfBand)
      : approval.channels;
    if (channels.length === 0) {
      return fail(
        "NO_APPROVAL_CHANNEL",
        "this call needs out-of-band approval, but no out-of-band channel is allowed for it",
      );
    }

    let req: ApprovalRequest;
    try {
      req = await this.opts.broker.create({
        agent,
        tool: tool.name,
        risk: tool.risk,
        targets: action.targets,
        argsHash: hashArgs({ tool: tool.name, args }),
        summary: action.summary,
        rule: evaluation.rule,
        channels,
        outOfBandOnly: approval.outOfBandOnly,
        expiresMs: approval.expiresMs,
      });
    } catch (err) {
      return failFrom(err);
    }
    try {
      this.state.putCall(req.id, { createdAt: this.now(), agent, tool: tool.name, args, action });
    } catch (err) {
      return failFrom(err);
    }
    const audited = await this.auditOrFail({
      ...base,
      event: "approval_created",
      result: "pending",
      approval_id: req.id,
    });
    if (audited) return audited;

    const notified: string[] = [];
    for (const ch of this.opts.channels) {
      if (!channels.includes(ch.id) || !ch.notify) continue;
      try {
        await ch.notify(req);
        notified.push(ch.id);
      } catch (err) {
        await this.auditSafe({
          event: "approval_created",
          result: "error",
          agent,
          tool: tool.name,
          approval_id: req.id,
          error: errInfo(failFrom(err)),
          detail: { channel: ch.id },
        });
      }
    }

    return {
      ok: true,
      data: {
        status: "pending_approval",
        approval_id: req.id,
        summary: action.summary,
        expires_at: new Date(req.expiresAt).toISOString(),
        approve_via: channels,
        notified,
        next: `A human must approve this. Call gate_await with approval_id "${req.id}" to wait for the decision and get the result.`,
      },
    };
  }

  private async run(
    agent: string,
    tool: Tool,
    args: unknown,
    action: ResolvedAction,
    evaluation: Evaluation,
    approvalId: string | undefined,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const release = await this.lock(action.targets.map(targetKeyOf));
    const started = this.now();
    const base: AuditEvent = {
      event: "tool_call",
      result: "pending",
      agent,
      tool: tool.name,
      risk: tool.risk,
      targets: action.targets,
      decision: evaluation.decision,
      reason: evaluation.reason,
      ...(evaluation.rule !== undefined && { rule: evaluation.rule }),
      ...(approvalId !== undefined && { approval_id: approvalId }),
      args,
    };
    try {
      const snapshots: { target: string; name: string }[] = [];
      for (const target of evaluation.snapshotTargets) {
        const snap = await this.snapshotBefore(agent, tool, target, signal);
        if (!snap.ok) {
          await this.auditSafe({ ...base, result: "error", error: errInfo(snap) });
          return snap;
        }
        snapshots.push({ target: targetKeyOf(target), name: snap.name });
      }

      // The intent is on disk before anything changes. If this write fails, nothing runs.
      // Reads change nothing, so they get one record, written before the result is returned.
      if (tool.risk !== "read" || snapshots.length > 0) {
        const audited = await this.auditOrFail({
          ...base,
          ...(snapshots.length > 0 && { snapshot: snapshots }),
        });
        if (audited) return audited;
      }

      let data: unknown;
      try {
        data = await tool.execute(args, action, agent, signal);
      } catch (err) {
        const f = failFrom(err);
        await this.auditSafe({
          ...base,
          result: "error",
          error: errInfo(f),
          duration_ms: this.now() - started,
        });
        return snapshots.length > 0
          ? {
              ...f,
              message: `${f.message} (snapshot taken before the attempt: ${snapshots.map((s) => s.name).join(", ")})`,
            }
          : f;
      }

      const done = await this.auditOrFail({
        ...base,
        result: "ok",
        duration_ms: this.now() - started,
      });
      if (done) {
        return tool.risk === "read"
          ? { ...done, message: `Result withheld: it could not be recorded (${done.message})` }
          : {
              ...done,
              message: `The action ran, but recording its result failed: ${done.message}`,
            };
      }
      return {
        ok: true,
        data: snapshots.length > 0 ? { result: data, snapshots_taken: snapshots } : data,
      };
    } finally {
      release();
    }
  }

  private async snapshotBefore(
    agent: string,
    tool: Tool,
    target: Target,
    signal?: AbortSignal,
  ): Promise<{ ok: true; name: string } | { ok: false; code: string; message: string }> {
    const provider = this.opts.adapters.find((a) => a.id === target.provider)?.snapshots;
    const label = formatTarget(target);
    if (!provider) {
      return {
        ok: false,
        code: "SNAPSHOT_UNAVAILABLE",
        message: `policy requires a snapshot of ${label}, but its provider cannot take snapshots. Not run.`,
      };
    }
    try {
      const support = await provider.support(target, signal);
      if (!support.ok) {
        return {
          ok: false,
          code: "SNAPSHOT_UNSUPPORTED",
          message: `Policy requires a snapshot of ${label} before ${tool.name}, but it cannot be snapshotted: ${support.reason}. Not run.`,
        };
      }
      const name = `${GATEWAY_SNAPSHOT_PREFIX}${stamp(this.now())}-${randomBytes(2).toString("hex")}`;
      await provider.create(target, name, `belaygate: before ${tool.name} by ${agent}`, signal);
      this.opts.ledger.add({ name, target, createdAt: this.now(), agent, tool: tool.name });
      await this.auditSafe({
        event: "snapshot_created",
        result: "ok",
        agent,
        tool: tool.name,
        targets: [target],
        snapshot: [{ target: targetKeyOf(target), name }],
      });
      return { ok: true, name };
    } catch (err) {
      const f = failFrom(err);
      return {
        ok: false,
        code: "SNAPSHOT_FAILED",
        message: `Snapshot of ${label} failed: ${f.message}. Not run.`,
      };
    }
  }

  // --- gate tools -------------------------------------------------------------------------

  private gateTools(): Tool[] {
    const gw = this;
    const vmTargetId = z
      .union([z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.number().int().nonnegative()])
      .transform(String);

    return [
      {
        name: "gate_plan",
        title: "Dry run",
        description:
          "Show what the policy would decide for a tool call, whether approval is needed and whether a required snapshot can be taken. Changes nothing. Checked by the policy as a read of the call's targets.",
        risk: "read",
        input: z.strictObject({
          tool: z.string().min(1).describe("Tool name, e.g. pve_guest_stop"),
          arguments: z.record(z.string(), z.unknown()).default({}),
        }),
        // The plan's targets are the planned call's targets, so the policy decides whether
        // this agent may even look at them (gate_plan is a read of those guests).
        async describe(raw, agent, signal) {
          const { tool, args } = gw.planned(raw);
          return tool.describe(args, agent, signal);
        },
        async execute(raw, action, agent, signal) {
          const { tool } = gw.planned(raw);
          const ev = gw.opts
            .policy()
            .evaluate({ agent, tool: tool.name, risk: tool.risk, targets: action.targets });
          const snapshots = [];
          for (const t of ev.decision === "deny" ? [] : ev.snapshotTargets) {
            const provider = gw.opts.adapters.find((a) => a.id === t.provider)?.snapshots;
            const s = provider
              ? await provider.support(t, signal)
              : { ok: false as const, reason: "provider has no snapshots" };
            snapshots.push({
              target: formatTarget(t),
              supported: s.ok,
              ...(!s.ok && { reason: s.reason }),
            });
          }
          return {
            tool: tool.name,
            summary: action.summary,
            risk: tool.risk,
            decision: ev.decision,
            reason: ev.reason,
            rule: ev.rule ?? null,
            explanation: ev.explanation,
            ...(ev.approval && {
              approval: {
                channels: ev.approval.channels,
                expires_in_s: ev.approval.expiresMs / 1000,
                out_of_band_only: ev.approval.outOfBandOnly,
              },
            }),
            snapshots_before: snapshots,
            would_run: ev.decision !== "deny" && snapshots.every((s) => s.supported),
          };
        },
      },
      {
        name: "gate_await",
        title: "Wait for approval",
        description:
          "Wait for a human to approve or deny a pending call, then return its result. Waits up to wait_seconds (max 45); call again if still pending.",
        risk: "read",
        bypassPolicy: true,
        input: z.strictObject({
          approval_id: z.string().regex(/^[a-z2-7]{26}$/),
          wait_seconds: z.number().int().min(0).max(45).default(30),
        }),
        describe: async () => ({ targets: [], summary: "" }),
        async execute(raw, _a, agent, signal) {
          const { approval_id: id, wait_seconds } = raw as {
            approval_id: string;
            wait_seconds: number;
          };
          return gw.awaitApproval(
            agent,
            id,
            Math.min(wait_seconds * 1000, gw.opts.awaitMaxMs ?? 45_000),
            signal,
          );
        },
      },
      {
        name: "gate_rollback_last",
        title: "Undo the last gateway change",
        description:
          "Roll a guest back to the most recent snapshot belaygate took before a change (optionally for one guest id). Data written since is lost; a running guest is started again.",
        risk: "destructive",
        input: z.strictObject({
          target_id: vmTargetId
            .optional()
            .describe("Guest id (VMID). Default: the most recent change anywhere"),
        }),
        async describe(raw, _agent, signal) {
          const { target_id } = raw as { target_id?: string };
          const entry = gw.opts.ledger.latest(
            target_id !== undefined ? { id: target_id } : undefined,
          );
          if (!entry)
            throw new BelaygateError("NOTHING_TO_ROLL_BACK", "no gateway snapshot to roll back to");
          const adapter = gw.opts.adapters.find((a) => a.id === entry.target.provider);
          const target = adapter?.resolveTarget
            ? await adapter.resolveTarget(entry.target, signal)
            : entry.target;
          return {
            targets: [target],
            summary: `Roll back ${formatTarget(target)} to ${entry.name} (taken before ${entry.tool} by ${entry.agent} at ${new Date(entry.createdAt).toISOString()})`,
          };
        },
        async execute(raw, action, _agent, signal) {
          const target = action.targets[0];
          if (!target) throw new BelaygateError("INTERNAL", "no target");
          const entry = gw.opts.ledger.latest({ provider: target.provider, id: target.id });
          if (!entry)
            throw new BelaygateError("NOTHING_TO_ROLL_BACK", "no gateway snapshot to roll back to");
          const provider = gw.opts.adapters.find((a) => a.id === target.provider)?.snapshots;
          if (!provider)
            throw new BelaygateError("SNAPSHOT_UNAVAILABLE", "provider cannot roll back");
          void raw;
          await provider.rollback(target, entry.name, signal);
          gw.opts.ledger.update(entry.name, targetKeyOf(entry.target), { rolledBackAt: gw.now() });
          return {
            target: formatTarget(target),
            rolled_back_to: entry.name,
            snapshot_taken_before: entry.tool,
          };
        },
      },
      {
        name: "gate_audit_query",
        title: "Recent audit entries",
        description: "Your own recent calls as recorded in the gateway's audit log, newest first.",
        risk: "read",
        bypassPolicy: true,
        input: z.strictObject({
          limit: z.number().int().min(1).max(50).default(10),
          tool: z.string().optional(),
        }),
        describe: async () => ({ targets: [], summary: "" }),
        async execute(raw, _a, agent) {
          const { limit, tool } = raw as { limit: number; tool?: string };
          return gw.opts
            .recentAudit()
            .filter((r) => r.agent === agent && (tool === undefined || r.tool === tool))
            .slice(-limit)
            .reverse()
            .map((r) => ({
              seq: r.seq,
              ts: r.ts,
              event: r.event,
              tool: r.tool,
              result: r.result,
              decision: r.decision,
              rule: r.rule,
              targets: r.targets?.map(formatTarget),
              ...(r.error && { error: r.error }),
              ...(r.snapshot && { snapshot: r.snapshot }),
            }));
        },
      },
    ];
  }

  private async awaitApproval(
    agent: string,
    id: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const deadline = this.now() + waitMs;
    for (;;) {
      const cached = this.state.getResult(id);
      let req: ApprovalRequest;
      try {
        req = await this.opts.broker.get(id);
      } catch {
        throw new BelaygateError("APPROVAL_NOT_FOUND", `no approval ${id}`);
      }
      // Never reveal another agent's approvals.
      if (req.agent !== agent) throw new BelaygateError("APPROVAL_NOT_FOUND", `no approval ${id}`);

      if (cached) return unwrap(cached.outcome);
      switch (req.status) {
        case "denied":
          this.state.deleteCall(id);
          throw new BelaygateError(
            "APPROVAL_DENIED",
            `A human denied this request (${req.summary}).`,
          );
        case "expired":
          this.state.deleteCall(id);
          throw new BelaygateError(
            "APPROVAL_EXPIRED",
            "Nobody approved this request in time. Ask again if it is still needed.",
          );
        case "consumed":
          if (this.inflight.has(id))
            return unwrap(await (this.inflight.get(id) as Promise<Outcome>));
          throw new BelaygateError("APPROVAL_CONSUMED", "This approval was already used.");
        case "approved": {
          // Two concurrent gate_await calls share one execution.
          let run = this.inflight.get(id);
          if (!run) {
            run = this.executeApproved(agent, req, signal).finally(() => this.inflight.delete(id));
            this.inflight.set(id, run);
          }
          return unwrap(await run);
        }
        case "pending":
          break;
      }
      if (this.now() >= deadline) {
        return {
          status: "pending_approval",
          approval_id: id,
          summary: req.summary,
          expires_at: new Date(req.expiresAt).toISOString(),
          next: "Still waiting for a human. Call gate_await again.",
        };
      }
      await sleep(this.opts.awaitPollMs ?? 500, signal);
    }
  }

  private async executeApproved(
    agent: string,
    req: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const stored = this.state.getCall(req.id);
    const tool = stored && this.tools.get(stored.tool);
    if (!stored || !tool) {
      return fail("APPROVAL_LOST", "The call for this approval is no longer known; ask again.");
    }
    const p = { ...stored, tool };
    // Single use, bound to the exact arguments that were approved.
    await this.opts.broker.consume(req.id, {
      agent,
      argsHash: hashArgs({ tool: p.tool.name, args: p.args }),
    });
    this.state.deleteCall(req.id);

    let outcome: Outcome;
    try {
      // Re-check against live state: the guest may have changed while waiting.
      const fresh = await p.tool.describe(p.args, agent, signal);
      const before = p.action.targets.map(targetKeyOf).join(",");
      const after = fresh.targets.map(targetKeyOf).join(",");
      const ev = this.opts
        .policy()
        .evaluate({ agent, tool: p.tool.name, risk: p.tool.risk, targets: fresh.targets });
      if (before !== after) {
        outcome = fail(
          "TARGET_CHANGED",
          `The targets changed since approval (${before} -> ${after}). Not run.`,
        );
      } else if (ev.decision === "deny") {
        outcome = fail("DENIED", `${denial(ev)} The policy or the target changed after approval.`);
      } else {
        outcome = await this.run(agent, p.tool, p.args, fresh, ev, req.id, signal);
      }
    } catch (err) {
      outcome = failFrom(err);
    }
    if (!outcome.ok && (outcome.code === "TARGET_CHANGED" || outcome.code === "DENIED")) {
      await this.auditSafe({
        event: "tool_call",
        result: "denied",
        agent,
        tool: p.tool.name,
        approval_id: req.id,
        error: errInfo(outcome),
      });
    }
    try {
      this.state.putResult(req.id, { at: this.now(), outcome });
    } catch {
      // The call already ran or was refused; only the replay cache is lost.
    }
    return outcome;
  }

  // --- helpers ------------------------------------------------------------------------

  /** The tool and parsed arguments a gate_plan call is about. */
  private planned(raw: unknown): { tool: Tool; args: unknown } {
    const { tool: name, arguments: args } = raw as { tool: string; arguments: unknown };
    const tool = this.tools.get(name);
    if (!tool || tool.bypassPolicy || tool.name === "gate_plan") {
      throw new BelaygateError("UNKNOWN_TOOL", `no policy-controlled tool named ${name}`);
    }
    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      throw new BelaygateError("INVALID_ARGUMENTS", z.prettifyError(parsed.error));
    }
    return { tool, args: parsed.data };
  }

  private register(tool: Tool): void {
    if (!TOOL_NAME.test(tool.name) || tool.name.length > 64) {
      throw new BelaygateError(
        "BAD_TOOL_NAME",
        `tool name ${tool.name} must match ${TOOL_NAME} and be at most 64 characters`,
      );
    }
    if (this.tools.has(tool.name))
      throw new BelaygateError("DUPLICATE_TOOL", `duplicate tool ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  /** Returns a failure Outcome if the audit write fails, otherwise undefined. */
  private async auditOrFail(event: AuditEvent): Promise<Failure | undefined> {
    try {
      await this.opts.audit.append(event);
      return undefined;
    } catch (err) {
      return failFrom(err);
    }
  }

  private async auditSafe(event: AuditEvent): Promise<void> {
    try {
      await this.opts.audit.append(event);
    } catch {
      // Best effort for events after the decision point; the failure itself is not fatal here.
    }
  }

  /** Serializes calls that touch the same targets, so a snapshot and its change stay together. */
  private async lock(keys: string[]): Promise<() => void> {
    const sorted = [...new Set(keys)].sort();
    const waits = sorted.map((k) => this.locks.get(k) ?? Promise.resolve());
    let release!: () => void;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    for (const k of sorted) this.locks.set(k, mine);
    await Promise.all(waits);
    return () => {
      for (const k of sorted) if (this.locks.get(k) === mine) this.locks.delete(k);
      release();
    };
  }
}

function fromAdapter(adapter: ProviderAdapter, t: AdapterTool): Tool {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    risk: t.risk,
    input: t.input,
    provider: adapter,
    describe: (args, _agent, signal) => t.describe(args, signal),
    execute: (args, action, _agent, signal) =>
      t.execute(args, { action, ...(signal && { signal }) }),
  };
}

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return rest;
}

/**
 * The refusal the agent sees. It names targets by id only: the policy explanation includes
 * names and tags, which an agent that may not read a guest should not learn by probing.
 */
function denial(ev: Evaluation): string {
  const why: Record<Evaluation["reason"], string> = {
    protected: "a target is on the protected list",
    rule: `rule ${ev.rule ?? "(unnamed)"}`,
    default: "nothing in the policy allows it (default deny)",
    risk_floor: "the call is irreversible",
    approval_channel_conflict: "the rules for these targets share no approval channel",
  };
  const ids = ev.targets.flatMap((t) => (t.target ? [targetKeyOf(t.target)] : []));
  return `Refused by policy: ${why[ev.reason]}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}. Do not try to work around this with other tools.`;
}

function fail(code: string, message: string): Outcome {
  return { ok: false, code, message };
}

function failFrom(err: unknown): Failure {
  if (err instanceof BelaygateError) return { ok: false, code: err.code, message: err.message };
  return { ok: false, code: "INTERNAL", message: err instanceof Error ? err.message : String(err) };
}

function errInfo(o: { code: string; message: string }) {
  return { code: o.code, message: o.message };
}

function unwrap(o: Outcome): unknown {
  if (o.ok) return o.data;
  throw new BelaygateError(o.code, o.message);
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace("T", "").slice(0, 14);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
