/** Is this pattern a glob (contains * or ?) rather than a literal? */
export function isGlob(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

/** Compiles a glob where `*` matches any run of characters and `?` exactly one. Case-sensitive, anchored. */
export function globToRegExp(pattern: string): RegExp {
  let src = "^";
  for (const ch of pattern) {
    if (ch === "*") src += ".*";
    else if (ch === "?") src += ".";
    else src += ch.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
  }
  return new RegExp(`${src}$`, "su");
}

export type StringMatcher = (value: string | undefined) => boolean;

/** Matcher for "one pattern or a list of patterns (any may match)". */
export function compileStringMatcher(patterns: readonly string[]): StringMatcher {
  const literals = new Set<string>();
  const regexps: RegExp[] = [];
  for (const p of patterns) {
    if (isGlob(p)) regexps.push(globToRegExp(p));
    else literals.add(p);
  }
  return (value) =>
    value !== undefined && (literals.has(value) || regexps.some((r) => r.test(value)));
}
