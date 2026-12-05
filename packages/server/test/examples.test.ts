import { readFileSync } from "node:fs";
import { Policy } from "@belaygate/core";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

describe("examples", () => {
  it("the example config parses", () => {
    const c = parseConfig(read("examples/belaygate.yaml"), "/etc/belaygate/belaygate.yaml");
    expect(c.config.state_dir).toBe("/var/lib/belaygate");
    expect(c.config.approvals.ntfy).toBeUndefined();
  });

  it("the example policy parses and needs only the cli channel", () => {
    const p = Policy.fromYaml(read("examples/policy.yaml"));
    const used = new Set([
      ...p.document.defaults.approval.channels,
      ...p.document.rules.flatMap((r) => r.approval?.channels ?? []),
    ]);
    expect([...used]).toEqual(["cli"]);
  });
});
