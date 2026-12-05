import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { policyJsonSchema } from "../src/index.js";

describe("docs/policy.schema.json", () => {
  it("matches the policy schema (regenerate with: belaygate policy schema > docs/policy.schema.json)", () => {
    const committed = JSON.parse(
      readFileSync(new URL("../../../docs/policy.schema.json", import.meta.url), "utf8"),
    );
    expect(committed).toEqual(policyJsonSchema());
  });

  it("describes rules and protected targets", () => {
    const s = policyJsonSchema() as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(s.properties)).toEqual(
      expect.arrayContaining(["version", "defaults", "protected", "rules"]),
    );
  });
});
