import * as z from "zod";
import { tryParseDuration } from "../duration.js";

const nonEmpty = z.string().min(1);
/** A single pattern or a list of patterns. Lists match if any entry matches. */
const patterns = z.union([nonEmpty, z.array(nonEmpty).min(1)]);
/** Ids may be written as YAML numbers (VMIDs); they are compared as strings. */
const idValue = z.union([nonEmpty, z.number().int().nonnegative()]);
const ids = z.union([idValue, z.array(idValue).min(1)]);

export const riskClassSchema = z.enum(["read", "mutate", "destructive", "irreversible"]);
export const decisionSchema = z.enum(["allow", "ask", "deny"]);

export const durationSchema = z.string().refine((s) => tryParseDuration(s) !== undefined, {
  message: "expected a duration such as 30s, 15m, 2h or 7d",
});

export const targetSelectorSchema = z
  .strictObject({
    provider: patterns.optional(),
    kind: patterns.optional(),
    id: ids.optional(),
    name: patterns.optional(),
    node: patterns.optional(),
    /** The target must carry every listed tag. */
    tags: z.array(nonEmpty).min(1).optional(),
  })
  .refine((sel) => Object.values(sel).some((v) => v !== undefined), {
    message: "a target selector needs at least one field",
  });

const approvalSettingsSchema = z.strictObject({
  expires: durationSchema.optional(),
  channels: z.array(nonEmpty).min(1).optional(),
});

export const ruleSchema = z
  .strictObject({
    id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "rule ids use letters, digits, '.', '_' and '-'")
      .optional(),
    description: z.string().optional(),
    match: z.strictObject({
      tool: patterns.optional(),
      agent: patterns.optional(),
      risk: z.union([riskClassSchema, z.array(riskClassSchema).min(1)]).optional(),
      target: targetSelectorSchema.optional(),
    }),
    decision: decisionSchema,
    snapshot: z.enum(["before", "none"]).optional(),
    approval: approvalSettingsSchema.optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.approval && rule.decision !== "ask") {
      ctx.addIssue({
        code: "custom",
        path: ["approval"],
        message: "approval settings only apply to rules with decision: ask",
      });
    }
    if (rule.snapshot === "before" && rule.decision === "deny") {
      ctx.addIssue({
        code: "custom",
        path: ["snapshot"],
        message: "snapshot: before has no effect on a rule with decision: deny",
      });
    }
  });

export const policySchema = z
  .strictObject({
    version: z.literal(1),
    defaults: z
      .strictObject({
        /** Decision for calls that no rule matches. */
        decision: decisionSchema.default("deny"),
        approval: z
          .strictObject({
            expires: durationSchema.default("15m"),
            channels: z.array(nonEmpty).min(1).default(["cli"]),
          })
          .prefault({}),
      })
      .prefault({}),
    protected: z
      .strictObject({
        /**
         * What happens when a non-read call touches a protected target, whatever the rules say.
         * deny: refused. ask: needs approval through an out-of-band channel (never in-band).
         */
        decision: z.enum(["deny", "ask"]).default("deny"),
        targets: z.array(targetSelectorSchema).default([]),
      })
      .prefault({}),
    rules: z.array(ruleSchema).default([]),
  })
  .superRefine((policy, ctx) => {
    const seen = new Map<string, number>();
    policy.rules.forEach((rule, index) => {
      if (rule.id === undefined) return;
      const first = seen.get(rule.id);
      if (first !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", index, "id"],
          message: `duplicate rule id "${rule.id}" (first used by rules[${first}])`,
        });
      } else {
        seen.set(rule.id, index);
      }
    });
  });

export type PolicyDocument = z.output<typeof policySchema>;
export type PolicyInput = z.input<typeof policySchema>;
export type RuleDocument = z.output<typeof ruleSchema>;
export type TargetSelectorDocument = z.output<typeof targetSelectorSchema>;

/**
 * JSON Schema for policy files, for editor completion and validation
 * (`# yaml-language-server: $schema=...`). Duplicate rule ids are only checked by belaygate.
 */
export function policyJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(policySchema, { io: "input", unrepresentable: "any" });
  return {
    ...schema,
    $id: "https://raw.githubusercontent.com/juanbeniteza/belaygate/main/docs/policy.schema.json",
    title: "belaygate policy",
  };
}
