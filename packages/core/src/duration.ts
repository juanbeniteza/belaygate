const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const PART = /(\d+)(ms|s|m|h|d)/gy;

/** Parses durations such as "30s", "15m", "1h30m" or "7d" into milliseconds. Returns undefined if invalid. */
export function tryParseDuration(input: string): number | undefined {
  const text = input.trim();
  if (text.length === 0) return undefined;
  PART.lastIndex = 0;
  let total = 0;
  let consumed = 0;
  for (let m = PART.exec(text); m !== null; m = PART.exec(text)) {
    const [whole, amount, unit] = m as unknown as [string, string, keyof typeof UNIT_MS];
    total += Number(amount) * UNIT_MS[unit];
    consumed += whole.length;
  }
  if (consumed !== text.length || total <= 0 || !Number.isSafeInteger(total)) return undefined;
  return total;
}

export function parseDuration(input: string): number {
  const ms = tryParseDuration(input);
  if (ms === undefined)
    throw new RangeError(`invalid duration "${input}" (expected e.g. 30s, 15m, 2h, 7d)`);
  return ms;
}
