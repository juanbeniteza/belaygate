import { BelaygateError, capText, type Target } from "@belaygate/core";
import { type PveClient, path } from "./client.js";

export const PROVIDER = "pve";

export type GuestType = "qemu" | "lxc";

export interface Guest {
  vmid: number;
  type: GuestType;
  node: string;
  name: string;
  status: string;
  tags: string[];
  template: boolean;
  pool?: string;
}

interface ResourceRow {
  vmid?: number;
  type?: string;
  node?: string;
  name?: string;
  status?: string;
  tags?: string;
  template?: number;
  pool?: string;
}

/** Proxmox stores tags as "a;b" (older versions also used spaces or commas). */
export function parseTags(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[;,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

function toGuest(r: ResourceRow): Guest | undefined {
  if (typeof r.vmid !== "number" || (r.type !== "qemu" && r.type !== "lxc")) return undefined;
  if (typeof r.node !== "string" || !NODE_NAME.test(r.node)) return undefined;
  return {
    vmid: r.vmid,
    type: r.type,
    node: r.node,
    name: capText(r.name ?? "", 100) ?? "",
    status: r.status ?? "unknown",
    tags: parseTags(r.tags),
    template: r.template === 1,
    ...(r.pool !== undefined && { pool: r.pool }),
  };
}

export async function listGuests(client: PveClient, signal?: AbortSignal): Promise<Guest[]> {
  const rows = await client.get<ResourceRow[]>("/cluster/resources", { type: "vm" }, signal);
  return rows
    .map(toGuest)
    .filter((g): g is Guest => g !== undefined)
    .sort((a, b) => a.vmid - b.vmid);
}

/**
 * Looks a guest up by VMID from live cluster data. The node and type come from Proxmox,
 * never from the agent, so a call cannot be pointed at a different guest than the one
 * the policy evaluated.
 */
export async function resolveGuest(
  client: PveClient,
  vmid: number,
  signal?: AbortSignal,
): Promise<Guest> {
  const guest = (await listGuests(client, signal)).find((g) => g.vmid === vmid);
  if (!guest) {
    throw new BelaygateError(
      "PVE_GUEST_NOT_FOUND",
      `no guest with VMID ${vmid} is visible to this gateway's Proxmox token`,
    );
  }
  return guest;
}

export function guestTarget(g: Guest): Target {
  return {
    provider: PROVIDER,
    kind: g.type,
    id: String(g.vmid),
    name: g.name,
    node: g.node,
    tags: g.tags,
  };
}

/** Recover the guest identity from a target produced by `guestTarget`. */
export function targetGuest(t: Target): { vmid: number; type: GuestType; node: string } {
  const vmid = Number(t.id);
  if (
    t.provider !== PROVIDER ||
    (t.kind !== "qemu" && t.kind !== "lxc") ||
    !Number.isInteger(vmid) ||
    !t.node
  ) {
    throw new BelaygateError(
      "PVE_BAD_TARGET",
      `not a Proxmox guest target: ${t.provider}/${t.kind}/${t.id}`,
    );
  }
  return { vmid, type: t.kind, node: t.node };
}

export function guestLabel(g: {
  type: GuestType;
  vmid: number;
  name?: string;
  node: string;
}): string {
  const kind = g.type === "qemu" ? "VM" : "LXC";
  return `${kind} ${g.vmid}${g.name ? ` (${g.name})` : ""} on node ${g.node}`;
}

export function guestPath(g: { type: GuestType; vmid: number; node: string }): string {
  return path`/nodes/${g.node}/${g.type}/${g.vmid}`;
}
