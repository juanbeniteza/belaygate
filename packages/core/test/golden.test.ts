import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Policy } from "../src/policy/evaluate.js";
import { parseGoldenCases, runGoldenCases } from "../src/policy/golden.js";

const root = join(import.meta.dirname, "golden");

describe.each(readdirSync(root))("golden: %s", (dir) => {
  const policy = Policy.fromYaml(readFileSync(join(root, dir, "policy.yaml"), "utf8"));
  const cases = parseGoldenCases(readFileSync(join(root, dir, "cases.yaml"), "utf8"));

  it.each(runGoldenCases(policy, cases).map((r) => [r.name, r] as const))("%s", (_name, r) => {
    expect(r.mismatches).toEqual([]);
  });
});

describe("golden runner", () => {
  const policy = Policy.fromInput({
    version: 1,
    rules: [{ id: "r", match: { tool: "a" }, decision: "allow" }],
  });

  it("reports each mismatching field", () => {
    const [result] = runGoldenCases(
      policy,
      parseGoldenCases(`
cases:
  - name: wrong
    call: { agent: x, tool: a, risk: mutate }
    expect: { decision: ask, rule: other, snapshot: true }
`),
    );
    expect(result?.pass).toBe(false);
    expect(result?.mismatches).toEqual([
      'decision: expected "ask", got "allow"',
      'rule: expected "other", got "r"',
      "snapshot: expected true, got false",
    ]);
  });

  it("accepts a bare decision as the expectation", () => {
    const [result] = runGoldenCases(
      policy,
      parseGoldenCases(
        "cases:\n  - name: ok\n    call: { agent: x, tool: a, risk: read }\n    expect: allow\n",
      ),
    );
    expect(result?.pass).toBe(true);
  });

  it("rejects malformed case files", () => {
    expect(() => parseGoldenCases("cases: []")).toThrow(/invalid golden cases/);
    expect(() =>
      parseGoldenCases(
        "cases:\n  - name: x\n    call: { agent: a, tool: t, risk: maybe }\n    expect: allow\n",
      ),
    ).toThrow(/risk/);
  });
});
