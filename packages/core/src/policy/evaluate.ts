import { parse as parseYaml } from "yaml";
import * as z from "zod";
import { parseDuration } from "../duration.js";
import { PolicyError } from "../errors.js";
import { compileStringMatcher, isGlob, type StringMatcher } from "../glob.js";
import {
  type Decision,
  formatTarget,
  type PolicyCall,
  type RiskClass,
  type Target,
} from "../types.js";
import {
  type PolicyDocument,
  type PolicyInput,
  policySchema,
  type RuleDocument,
  type TargetSelectorDocument,
} from "./schema.js";

/**
 * Why a decision was reached.
 * - protected: a non-read call touched a target on the protected list.
 * - rule: a rule matched.
 * - default: no rule matched; defaults.decision applied.
 * - risk_floor: a rule said allow, but the tool is irreversible, so it was raised to ask.
 * - approval_channel_conflict: a multi-target call needs approval, but the matched rules share no channel.
 */
export type DecisionReason =
  | "protected"
  | "rule"
  | "default"
  | "risk_floor"
  | "approval_channel_conflict";

export interface ApprovalRequirement {
  expiresMs: number;
  /** Channels allowed to resolve this approval. */
  channels: string[];
  /** When true, in-band channels (MCP elicitation) must not resolve this approval. */
  outOfBandOnly: boolean;
}

export interface TargetEvaluation {
  target: Target | undefined;
  decision: Decision;
  reason: DecisionReason;
  /** Rule id, or `rules[<index>]` when the rule has no id. */
  rule: string | undefined;
  snapshot: boolean;
  approval: ApprovalRequirement | undefined;
}

export interface Evaluation {
  decision: Decision;
  reason: DecisionReason;
  rule: string | undefined;
  /** Present when decision is "ask". */
  approval: ApprovalRequirement | undefined;
  /** Targets that need a snapshot before the call runs. Empty unless decision is allow or ask. */
  snapshotTargets: Target[];
  /** One entry per target, or a single entry with target undefined for target-less calls. */
  targets: TargetEvaluation[];
  /** One line a human can read, e.g. in an approval prompt or `policy test` output. */
  explanation: string;
}

interface CompiledSelector {
  test: (t: Target) => boolean;
  weight: number;
}

interface CompiledRule {
  index: number;
  label: string;
  decision: Decision;
  snapshot: boolean;
  approval: RuleDocument["approval"];
  specificity: number;
  matches: (call: PolicyCall, target: Target | undefined) => boolean;
}

const STRICTNESS: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };
const OUT_OF_BAND_RISKS: ReadonlySet<RiskClass> = new Set(["destructive", "irreversible"]);

const toList = <T>(v: T | readonly T[]): readonly T[] => (Array.isArray(v) ? v : [v as T]);

function compileSelector(sel: TargetSelectorDocument): CompiledSelector {
  const checks: Array<(t: Target) => boolean> = [];
  const field = (
    spec: string | readonly string[] | undefined,
    get: (t: Target) => string | undefined,
  ) => {
    if (spec === undefined) return;
    const m: StringMatcher = compileStringMatcher(toList(spec));
    checks.push((t) => m(get(t)));
  };
  field(sel.provider, (t) => t.provider);
  field(sel.kind, (t) => t.kind);
  field(sel.name, (t) => t.name);
  field(sel.node, (t) => t.node);
  if (sel.id !== undefined) {
    field(
      toList(sel.id).map((v) => String(v)),
      (t) => t.id,
    );
  }
  if (sel.tags !== undefined) {
    const required = sel.tags;
    checks.push((t) => required.every((tag) => t.tags?.includes(tag) ?? false));
  }
  return { test: (t) => checks.every((c) => c(t)), weight: checks.length };
}

function compileRule(rule: RuleDocument, index: number): CompiledRule {
  const { match } = rule;
  let specificity = 0;
  const checks: Array<(call: PolicyCall, target: Target | undefined) => boolean> = [];

  if (match.tool !== undefined) {
    const list = toList(match.tool);
    const m = compileStringMatcher(list);
    // An exact tool name is more specific than a glob.
    specificity += list.some(isGlob) ? 1 : 2;
    checks.push((call) => m(call.tool));
  }
  if (match.agent !== undefined) {
    const m = compileStringMatcher(toList(match.agent));
    specificity += 1;
    checks.push((call) => m(call.agent));
  }
  if (match.risk !== undefined) {
    const risks = new Set<string>(toList(match.risk));
    specificity += 1;
    checks.push((call) => risks.has(call.risk));
  }
  if (match.target !== undefined) {
    const sel = compileSelector(match.target);
    specificity += sel.weight;
    checks.push((_call, target) => target !== undefined && sel.test(target));
  }

  return {
    index,
    label: rule.id ?? `rules[${index}]`,
    decision: rule.decision,
    snapshot: rule.snapshot === "before",
    approval: rule.approval,
    specificity,
    matches: (call, target) => checks.every((c) => c(call, target)),
  };
}

/**
 * A validated, compiled policy. Evaluation is pure and synchronous.
 *
 * Order of evaluation, per target:
 * 1. Protected list: a non-read call touching a protected target is denied (or, with
 *    `protected.decision: ask`, needs out-of-band approval). Rules cannot override this.
 * 2. Explicit deny: if any matching rule says deny, the call is denied.
 * 3. Most specific matching rule wins. Ties go to the stricter decision, then to file order.
 * 4. No match: `defaults.decision`.
 * 5. Risk floor: an irreversible call is never allowed without approval.
 *
 * A call with several targets gets the strictest per-target result.
 */
export class Policy {
  readonly document: PolicyDocument;
  private readonly rules: CompiledRule[];
  private readonly protectedSelectors: CompiledSelector[];
  private readonly defaultExpiresMs: number;

  private constructor(document: PolicyDocument) {
    this.document = document;
    this.rules = document.rules.map(compileRule);
    this.protectedSelectors = document.protected.targets.map(compileSelector);
    this.defaultExpiresMs = parseDuration(document.defaults.approval.expires);
  }

  /** Validates a parsed policy object. Throws PolicyError with a readable message. */
  static fromObject(input: unknown): Policy {
    const result = policySchema.safeParse(input);
    if (!result.success) {
      throw new PolicyError("POLICY_INVALID", `invalid policy:\n${z.prettifyError(result.error)}`);
    }
    return new Policy(result.data);
  }

  /** Parses and validates a YAML (or JSON) policy file's text. */
  static fromYaml(text: string): Policy {
    let parsed: unknown;
    try {
      parsed = parseYaml(text, { prettyErrors: true, uniqueKeys: true });
    } catch (err) {
      throw new PolicyError("POLICY_PARSE", `policy is not valid YAML: ${(err as Error).message}`, {
        cause: err,
      });
    }
    return Policy.fromObject(parsed);
  }

  static fromInput(input: PolicyInput): Policy {
    return Policy.fromObject(input);
  }

  isProtected(target: Target): boolean {
    return this.protectedSelectors.some((s) => s.test(target));
  }

  evaluate(call: PolicyCall): Evaluation {
    const perTarget =
      call.targets.length === 0
        ? [this.evaluateTarget(call, undefined)]
        : call.targets.map((t) => this.evaluateTarget(call, t));

    // Strictest wins; on equal strictness keep the first (stable, matches target order).
    let worst = perTarget[0] as TargetEvaluation;
    for (const ev of perTarget) {
      if (STRICTNESS[ev.decision] > STRICTNESS[worst.decision]) worst = ev;
    }

    let decision = worst.decision;
    let reason = worst.reason;
    let approval: ApprovalRequirement | undefined;

    if (decision === "ask") {
      const asks = perTarget.filter((e) => e.approval !== undefined);
      const [first, ...rest] = asks.map((e) => e.approval as ApprovalRequirement);
      if (first !== undefined) {
        let channels = first.channels;
        for (const a of rest) channels = channels.filter((c) => a.channels.includes(c));
        approval = {
          expiresMs: Math.min(first.expiresMs, ...rest.map((a) => a.expiresMs)),
          channels,
          outOfBandOnly: asks.some((e) => e.approval?.outOfBandOnly === true),
        };
        if (channels.length === 0) {
          decision = "deny";
          reason = "approval_channel_conflict";
          approval = undefined;
        }
      }
    }

    const snapshotTargets =
      decision === "deny"
        ? []
        : perTarget.flatMap((e) => (e.snapshot && e.target ? [e.target] : []));

    return {
      decision,
      reason,
      rule: worst.rule,
      approval,
      snapshotTargets,
      targets: perTarget,
      explanation: explain(call, decision, reason, worst),
    };
  }

  private evaluateTarget(call: PolicyCall, target: Target | undefined): TargetEvaluation {
    const matching = this.rules.filter((r) => r.matches(call, target));
    const deny = matching.find((r) => r.decision === "deny");

    let decision: Decision;
    let reason: DecisionReason;
    let rule: CompiledRule | undefined;

    if (deny) {
      decision = "deny";
      reason = "rule";
      rule = deny;
    } else if (matching.length > 0) {
      rule = matching.reduce((best, r) => {
        if (r.specificity !== best.specificity) return r.specificity > best.specificity ? r : best;
        if (STRICTNESS[r.decision] !== STRICTNESS[best.decision]) {
          return STRICTNESS[r.decision] > STRICTNESS[best.decision] ? r : best;
        }
        return best; // earlier in file order
      });
      decision = rule.decision;
      reason = "rule";
    } else {
      decision = this.document.defaults.decision;
      reason = "default";
    }

    const isProtected = target !== undefined && call.risk !== "read" && this.isProtected(target);
    if (isProtected) {
      if (this.document.protected.decision === "deny" || decision === "deny") {
        // A deny rule on a protected target still reports "protected": that is the stronger reason.
        decision = "deny";
      } else {
        decision = "ask";
      }
      reason = "protected";
    } else if (decision === "allow" && call.risk === "irreversible") {
      decision = "ask";
      reason = "risk_floor";
    }

    const approval: ApprovalRequirement | undefined =
      decision === "ask"
        ? {
            expiresMs:
              rule?.approval?.expires !== undefined
                ? parseDuration(rule.approval.expires)
                : this.defaultExpiresMs,
            channels: [...(rule?.approval?.channels ?? this.document.defaults.approval.channels)],
            outOfBandOnly: isProtected || OUT_OF_BAND_RISKS.has(call.risk),
          }
        : undefined;

    return {
      target,
      decision,
      reason,
      rule: rule?.label,
      snapshot: decision !== "deny" && call.risk !== "read" && rule?.snapshot === true,
      approval,
    };
  }
}

function explain(
  call: PolicyCall,
  decision: Decision,
  reason: DecisionReason,
  worst: TargetEvaluation,
): string {
  const on = worst.target ? ` on ${formatTarget(worst.target)}` : "";
  const head = `${decision}: ${call.tool}${on} by ${call.agent}`;
  switch (reason) {
    case "protected":
      return `${head} — target is protected`;
    case "rule":
      return `${head} — rule ${worst.rule}`;
    case "default":
      return `${head} — no rule matched, default applies`;
    case "risk_floor":
      return `${head} — rule ${worst.rule} allows it, but irreversible actions always need approval`;
    case "approval_channel_conflict":
      return `${head} — matched rules share no approval channel`;
  }
}
