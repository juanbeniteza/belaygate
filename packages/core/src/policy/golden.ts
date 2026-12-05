import { parse as parseYaml } from "yaml";
import * as z from "zod";
import { PolicyError } from "../errors.js";
import type { PolicyCall } from "../types.js";
import type { DecisionReason, Evaluation, Policy } from "./evaluate.js";
import { decisionSchema, riskClassSchema } from "./schema.js";

const targetSchema = z.strictObject({
  provider: z.string().min(1),
  kind: z.string().min(1),
  id: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String),
  name: z.string().optional(),
  node: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

const expectationSchema = z.strictObject({
  decision: decisionSchema,
  reason: z
    .enum(["protected", "rule", "default", "risk_floor", "approval_channel_conflict"])
    .optional(),
  rule: z.string().optional(),
  snapshot: z.boolean().optional(),
  out_of_band_only: z.boolean().optional(),
  channels: z.array(z.string()).optional(),
});

const caseSchema = z.strictObject({
  name: z.string().min(1),
  call: z.strictObject({
    agent: z.string().min(1),
    tool: z.string().min(1),
    risk: riskClassSchema,
    targets: z.array(targetSchema).default([]),
  }),
  /** Either a bare decision ("deny") or an object with the fields to check. */
  expect: z.union([decisionSchema.transform((decision) => ({ decision })), expectationSchema]),
});

export const goldenFileSchema = z.strictObject({ cases: z.array(caseSchema).min(1) });

export type GoldenCase = z.output<typeof caseSchema>;

export interface GoldenResult {
  name: string;
  pass: boolean;
  /** Human-readable mismatches, empty when the case passes. */
  mismatches: string[];
  evaluation: Evaluation;
}

export function parseGoldenCases(text: string): GoldenCase[] {
  const parsed = goldenFileSchema.safeParse(parseYaml(text, { uniqueKeys: true }));
  if (!parsed.success) {
    throw new PolicyError(
      "GOLDEN_INVALID",
      `invalid golden cases:\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data.cases;
}

/** Runs golden cases against a policy. Each case states the call and the expected outcome. */
export function runGoldenCases(policy: Policy, cases: readonly GoldenCase[]): GoldenResult[] {
  return cases.map((c) => {
    const call: PolicyCall = {
      agent: c.call.agent,
      tool: c.call.tool,
      risk: c.call.risk,
      targets: c.call.targets.map(({ name, node, tags, ...rest }) => ({
        ...rest,
        ...(name !== undefined && { name }),
        ...(node !== undefined && { node }),
        ...(tags !== undefined && { tags }),
      })),
    };
    const ev = policy.evaluate(call);
    const mismatches: string[] = [];
    const want = c.expect as z.output<typeof expectationSchema>;
    const check = (field: string, expected: unknown, actual: unknown) => {
      if (expected !== undefined && JSON.stringify(expected) !== JSON.stringify(actual)) {
        mismatches.push(
          `${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
      }
    };
    check("decision", want.decision, ev.decision);
    check("reason", want.reason, ev.reason satisfies DecisionReason);
    check("rule", want.rule, ev.rule);
    check("snapshot", want.snapshot, ev.snapshotTargets.length > 0);
    check("out_of_band_only", want.out_of_band_only, ev.approval?.outOfBandOnly ?? false);
    check("channels", want.channels, ev.approval?.channels);
    return { name: c.name, pass: mismatches.length === 0, mismatches, evaluation: ev };
  });
}
