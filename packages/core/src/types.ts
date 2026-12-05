/** What the policy decides for a call. */
export type Decision = "allow" | "ask" | "deny";

/**
 * How much damage a tool can do. Adapters declare one per tool.
 * - read: no side effects.
 * - mutate: changes state that a snapshot or a reverse operation can undo.
 * - destructive: loses data unless a snapshot was taken first.
 * - irreversible: nothing the gateway can do will undo it (for example deleting a guest).
 */
export type RiskClass = "read" | "mutate" | "destructive" | "irreversible";

export const RISK_CLASSES: readonly RiskClass[] = ["read", "mutate", "destructive", "irreversible"];
export const DECISIONS: readonly Decision[] = ["allow", "ask", "deny"];

/** A resource an action touches, resolved from live provider data by the adapter. */
export interface Target {
  /** Adapter id, for example "pve". */
  provider: string;
  /** Resource kind within the provider, for example "qemu", "lxc", "node" or "storage". */
  kind: string;
  /** Provider-unique id, for example a VMID. Always a string. */
  id: string;
  name?: string;
  /** Host or cluster node the resource lives on. */
  node?: string;
  tags?: readonly string[];
}

/** The input to a policy evaluation. */
export interface PolicyCall {
  agent: string;
  tool: string;
  risk: RiskClass;
  targets: readonly Target[];
}

export function formatTarget(t: Target): string {
  const label = `${t.provider}/${t.kind}/${t.id}`;
  return t.name ? `${label} (${t.name})` : label;
}
