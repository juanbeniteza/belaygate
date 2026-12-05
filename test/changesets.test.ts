import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A formatter once rewrote these files and broke the release. Keep them parseable.
const FRONTMATTER =
  /^---\n(?:"(?:@belaygate\/[a-z-]+|belaygate)": (?:major|minor|patch)\n)+---\n\n\S/;

describe(".changeset", () => {
  const dir = new URL("../.changeset/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md");
  it.each(files.length > 0 ? files : ["(none)"])("%s has valid frontmatter", (f) => {
    if (f === "(none)") return;
    expect(readFileSync(new URL(f, dir), "utf8")).toMatch(FRONTMATTER);
  });
});
