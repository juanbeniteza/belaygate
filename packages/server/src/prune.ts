import type { AuditLog, ProviderAdapter } from "@belaygate/core";
import type { Gateway } from "./gateway.js";
import { type LedgerEntry, type SnapshotLedger, targetKeyOf } from "./storage.js";

export interface PruneOptions {
  ttlMs: number;
  /** Gateway snapshots kept per target, newest first. */
  keep: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface PruneResult {
  deleted: { target: string; name: string }[];
  forgotten: { target: string; name: string }[];
  failed: { target: string; name: string; error: string }[];
}

/**
 * Deletes gateway snapshots (and only those: entries in the ledger, all named `belay-*`)
 * that are older than the TTL or beyond the per-target limit. A snapshot that no longer
 * exists on the provider is dropped from the ledger.
 */
export async function pruneSnapshots(
  gateway: Gateway,
  ledger: SnapshotLedger,
  adapters: readonly ProviderAdapter[],
  audit: AuditLog,
  options: PruneOptions,
): Promise<PruneResult> {
  const now = (options.now ?? Date.now)();
  const result: PruneResult = { deleted: [], forgotten: [], failed: [] };

  const byTarget = new Map<string, LedgerEntry[]>();
  for (const e of ledger.all()) {
    const key = targetKeyOf(e.target);
    byTarget.set(key, [...(byTarget.get(key) ?? []), e]);
  }

  for (const [key, entries] of byTarget) {
    const newestFirst = entries.sort((a, b) => b.createdAt - a.createdAt);
    const doomed = newestFirst.filter(
      (e, i) => i >= options.keep || now - e.createdAt > options.ttlMs,
    );
    if (doomed.length === 0) continue;
    const target = (doomed[0] as LedgerEntry).target;
    const provider = adapters.find((a) => a.id === target.provider)?.snapshots;
    if (!provider) continue;

    await gateway.withTargets([target], async () => {
      let existing: Set<string>;
      try {
        existing = new Set((await provider.list(target, options.signal)).map((s) => s.name));
      } catch (err) {
        for (const e of doomed)
          result.failed.push({ target: key, name: e.name, error: message(err) });
        return;
      }
      for (const e of doomed) {
        if (!e.name.startsWith("belay-")) continue; // never touch a snapshot we did not name
        if (!existing.has(e.name)) {
          ledger.remove(e.name, key);
          result.forgotten.push({ target: key, name: e.name });
          continue;
        }
        try {
          await provider.delete(target, e.name, options.signal);
          ledger.remove(e.name, key);
          result.deleted.push({ target: key, name: e.name });
          await audit
            .append({
              event: "snapshot_pruned",
              result: "ok",
              targets: [target],
              snapshot: [{ target: key, name: e.name }],
            })
            .catch(() => undefined);
        } catch (err) {
          result.failed.push({ target: key, name: e.name, error: message(err) });
          await audit
            .append({
              event: "snapshot_pruned",
              result: "error",
              targets: [target],
              snapshot: [{ target: key, name: e.name }],
              error: { code: "PRUNE_FAILED", message: message(err) },
            })
            .catch(() => undefined);
        }
      }
    });
  }
  return result;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
