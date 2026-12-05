import { describe, expect, it } from "vitest";
import { canonicalJson, hashArgs } from "../src/canonical.js";
import { parseDuration, tryParseDuration } from "../src/duration.js";
import { REDACTED, Redactor } from "../src/redact.js";

describe("duration", () => {
  it.each([
    ["500ms", 500],
    ["30s", 30_000],
    ["15m", 900_000],
    ["2h", 7_200_000],
    ["7d", 604_800_000],
    ["1h30m", 5_400_000],
    [" 5m ", 300_000],
  ])("parses %s", (input, ms) => {
    expect(parseDuration(input)).toBe(ms);
  });

  it.each(["", "15", "m", "15 m", "1.5h", "-5m", "0s", "5w", "15mfoo"])("rejects %j", (input) => {
    expect(tryParseDuration(input)).toBeUndefined();
  });

  it("throws a RangeError from parseDuration", () => {
    expect(() => parseDuration("soon")).toThrow(RangeError);
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}',
    );
  });

  it("hashes equal objects equally regardless of key order", () => {
    expect(hashArgs({ vmid: 1, node: "a" })).toBe(hashArgs({ node: "a", vmid: 1 }));
    expect(hashArgs({ vmid: 1 })).not.toBe(hashArgs({ vmid: "1" }));
    expect(hashArgs(undefined)).toBe(hashArgs(null));
  });

  it("encodes primitives, nulls, dates and sparse arrays", () => {
    expect(canonicalJson([true, false, null, "x", 1.5, undefined])).toBe(
      '[true,false,null,"x",1.5,null]',
    );
    expect(canonicalJson(new Date("2026-01-01T00:00:00Z"))).toBe('"2026-01-01T00:00:00.000Z"');
    expect(canonicalJson(Object.create(null))).toBe("{}");
  });

  it("rejects values that do not round-trip", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/cycle/);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(/non-finite/);
    expect(() => canonicalJson(1n)).toThrow(/bigint/);
    expect(() => canonicalJson(() => 1)).toThrow(/function/);
    expect(() => canonicalJson(new Map())).toThrow(/plain objects/);
  });

  it("allows the same object twice when it is not a cycle", () => {
    const shared = { a: 1 };
    expect(canonicalJson({ x: shared, y: shared })).toBe('{"x":{"a":1},"y":{"a":1}}');
  });
});

describe("Redactor", () => {
  const secret = "s3cr3t-value-123";
  const r = new Redactor({ secrets: [secret] });

  it("scrubs known secrets anywhere in strings", () => {
    expect(r.redactString(`a ${secret} b ${secret}`)).toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it("scrubs secret-shaped values without being told about them", () => {
    expect(r.redactString("Authorization: PVEAPIToken=u@pve!t=abcd-1234")).toBe(
      `Authorization: ${REDACTED}`,
    );
    expect(r.redactString("Bearer eyJ.abc.def rest")).toBe(`${REDACTED} rest`);
    expect(
      r.redactString(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toBe(REDACTED);
  });

  it("redacts values under sensitive keys, at any depth, without mutating input", () => {
    const input = {
      vmid: 100,
      nested: [{ api_key: "k", Password: "p", token: "", other: `x${secret}` }],
      sshPrivateKey: "-----",
      approval_token: null,
    };
    const out = r.redact(input);
    expect(out).toEqual({
      vmid: 100,
      nested: [{ api_key: REDACTED, Password: REDACTED, token: "", other: `x${REDACTED}` }],
      sshPrivateKey: REDACTED,
      approval_token: null,
    });
    expect(input.nested[0]?.api_key).toBe("k");
  });

  it("ignores very short secrets to avoid destroying unrelated text", () => {
    expect(new Redactor({ secrets: ["ab"] }).redactString("about")).toBe("about");
  });

  it("removes the longest secret first", () => {
    const rr = new Redactor({ secrets: ["abcdef", "abcdefghij"] });
    expect(rr.redactString("xabcdefghijx")).toBe(`x${REDACTED}x`);
  });

  it("handles cycles, depth limits and errors", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(r.redact(cyclic)).toEqual({ a: 1, self: "[CIRCULAR]" });
    const shallow = new Redactor({ maxDepth: 1 });
    expect(shallow.redact({ a: { b: 1 } })).toEqual({ a: "[TRUNCATED]" });
    expect(r.redact(new Error(`failed: ${secret}`))).toEqual({
      name: "Error",
      message: `failed: ${REDACTED}`,
    });
  });

  it("can be extended with more secrets", () => {
    expect(r.with(["another-secret"]).redactString(`another-secret ${secret}`)).toBe(
      `${REDACTED} ${REDACTED}`,
    );
  });
});
