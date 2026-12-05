import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".git", "dist", "coverage", ".changeset"]);
const EXT = /\.(ts|js|json|ya?ml|md)$/;

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (EXT.test(name)) yield p;
  }
}

// Bidi overrides, zero-width characters and C0 controls other than tab/newline can hide
// code from reviewers ("Trojan Source"). Formatters sometimes turn \u escapes into these
// characters, so this check runs on every commit. Write such characters with
// String.fromCharCode or a double-escaped RegExp string instead.
const INVISIBLE = new RegExp(
  "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u00ad\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]",
);

describe("repository hygiene", () => {
  it("has no invisible or bidi control characters in source files", () => {
    const offenders: string[] = [];
    for (const f of files(root)) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (INVISIBLE.test(line)) offenders.push(`${relative(root, f)}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
