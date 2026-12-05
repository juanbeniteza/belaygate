import {
  capText,
  type SnapshotInfo,
  type SnapshotProvider,
  type SnapshotSupport,
  type Target,
} from "@belaygate/core";
import { type PveClient, path } from "./client.js";
import { type Guest, guestPath, targetGuest } from "./guests.js";

/** Storage types whose volumes support snapshots for both VMs and containers. */
const SNAPSHOT_STORAGE = new Set(["lvmthin", "zfspool", "zfs", "rbd", "btrfs"]);
/** File-based storage: VMs can snapshot qcow2 images there; containers cannot. */
const FILE_STORAGE = new Set(["dir", "nfs", "cifs", "glusterfs", "cephfs"]);

const DISK_KEY = /^(rootfs|mp\d+|scsi\d+|virtio\d+|sata\d+|ide\d+|efidisk\d+|tpmstate\d+)$/;

export interface Disk {
  key: string;
  storage: string;
  volume: string;
}

/** Disks of a guest config, skipping CD-ROMs, passthrough devices and empty drives. */
export function configDisks(config: Record<string, unknown>): Disk[] {
  const disks: Disk[] = [];
  for (const [key, raw] of Object.entries(config)) {
    if (!DISK_KEY.test(key) || typeof raw !== "string") continue;
    if (/(^|,)media=cdrom(,|$)/.test(raw)) continue;
    const volume = raw.split(",")[0] ?? "";
    if (volume === "none" || volume.startsWith("/")) {
      // Passthrough block devices and bind mounts are outside Proxmox snapshots.
      if (volume.startsWith("/")) disks.push({ key, storage: "", volume });
      continue;
    }
    const idx = volume.indexOf(":");
    if (idx <= 0) continue;
    disks.push({ key, storage: volume.slice(0, idx), volume });
  }
  // The API returns keys in no particular order; sort them so mp0 comes before mp1 and mp10.
  return disks.sort(
    (a, b) => diskOrder(a.key) - diskOrder(b.key) || collator.compare(a.key, b.key),
  );
}

const collator = new Intl.Collator("en", { numeric: true });
const diskOrder = (key: string) => (key === "rootfs" ? 0 : 1);

/** "a", "a and b", "a, b and c". */
function listText(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const STORAGE_HINT = "LVM-thin, ZFS, Ceph RBD or Btrfs";

/**
 * Decides whether Proxmox can snapshot every disk of a guest, and if not, says why for each
 * disk that blocks it. Pure, so it is easy to test against real storage layouts.
 */
export function snapshotSupport(
  type: "qemu" | "lxc",
  config: Record<string, unknown>,
  storageTypes: ReadonlyMap<string, string>,
): SnapshotSupport {
  if (config.template === 1 || config.template === "1") {
    return { ok: false, reason: "it is a template; Proxmox cannot snapshot templates" };
  }
  const disks = configDisks(config);
  if (disks.length === 0) return { ok: false, reason: "it has no disks" };
  const problems: string[] = [];
  // Bind mounts and passed-through disks share one explanation, at the first one's place.
  const direct = disks.filter((d) => d.storage === "");
  for (const d of disks) {
    if (d.storage === "") {
      if (d === direct[0]) problems.push(directProblem(type, direct));
      continue;
    }
    const st = storageTypes.get(d.storage);
    if (st === undefined) {
      problems.push(`${d.key} uses storage "${d.storage}", which this node does not list`);
      continue;
    }
    if (SNAPSHOT_STORAGE.has(st)) continue;
    if (type === "qemu" && FILE_STORAGE.has(st)) {
      if (d.volume.endsWith(".qcow2")) continue;
      problems.push(
        `${d.key} is a raw image on "${d.storage}" (${st}); on file storage only qcow2 images can be snapshotted`,
      );
      continue;
    }
    problems.push(
      type === "lxc" && FILE_STORAGE.has(st)
        ? `${d.key} is on "${d.storage}" (${st}); container volumes can be snapshotted only on ${STORAGE_HINT}`
        : `${d.key} is on "${d.storage}" (${st}), which does not support snapshots; use ${STORAGE_HINT}`,
    );
  }
  return problems.length === 0 ? { ok: true } : { ok: false, reason: problems.join("; ") };
}

// Proxmox refuses the whole snapshot when any mount point is a bind mount or device, even with
// backup=0 (checked on PVE 9.3).
function directProblem(type: "qemu" | "lxc", disks: readonly Disk[]): string {
  const one = disks.length === 1;
  const [first] = disks;
  if (type === "lxc") {
    const what = one
      ? `${first?.key} is a bind mount (${capText(first?.volume ?? "", 120)})`
      : `${listText(disks.map((d) => `${d.key} (${capText(d.volume, 60)})`))} are bind mounts`;
    return `${what}; Proxmox cannot snapshot a container with bind or device mounts`;
  }
  const what = one
    ? `${first?.key} is a passed-through disk (${capText(first?.volume ?? "", 120)})`
    : `${listText(disks.map((d) => `${d.key} (${capText(d.volume, 60)})`))} are passed-through disks`;
  return `${what}; Proxmox cannot snapshot ${one ? "it" : "them"}`;
}

export interface SnapshotReportRow {
  vmid: number;
  type: "qemu" | "lxc";
  name: string;
  node: string;
  snapshot: boolean;
  /** Why Proxmox cannot snapshot this guest. Set when `snapshot` is false. */
  reason?: string;
}

/**
 * Checks every guest (or the given ones) for snapshot support. Guests whose config cannot be
 * read are reported as not snapshottable, with the error as the reason.
 */
export async function snapshotReport(
  client: PveClient,
  guests: readonly Guest[],
  signal?: AbortSignal,
): Promise<SnapshotReportRow[]> {
  const storageByNode = new Map<string, Promise<Map<string, string>>>();
  const storageOf = (node: string) => {
    let p = storageByNode.get(node);
    if (!p) {
      p = client
        .get<StorageRow[]>(path`/nodes/${node}/storage`, undefined, signal)
        .then((rows) => new Map(rows.map((r) => [r.storage, r.type])));
      storageByNode.set(node, p);
    }
    return p;
  };
  const rows: SnapshotReportRow[] = new Array(guests.length);
  let next = 0;
  const worker = async () => {
    while (next < guests.length) {
      const i = next++;
      const g = guests[i] as Guest;
      const base = { vmid: g.vmid, type: g.type, name: g.name, node: g.node };
      try {
        const [config, storage] = await Promise.all([
          client.get<Record<string, unknown>>(`${guestPath(g)}/config`, undefined, signal),
          storageOf(g.node),
        ]);
        const s = snapshotSupport(g.type, config, storage);
        rows[i] = s.ok
          ? { ...base, snapshot: true }
          : { ...base, snapshot: false, reason: s.reason };
      } catch (err) {
        rows[i] = {
          ...base,
          snapshot: false,
          reason: `cannot check: ${capText((err as Error).message, 200)}`,
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, guests.length) }, worker));
  return rows;
}

interface StorageRow {
  storage: string;
  type: string;
}

interface SnapshotRow {
  name: string;
  description?: string;
  snaptime?: number;
  parent?: string;
}

export interface ProxmoxSnapshotOptions {
  /** Max time to wait for snapshot tasks. Default 10 minutes. */
  taskTimeoutMs?: number;
}

export function createSnapshotProvider(
  client: PveClient,
  options: ProxmoxSnapshotOptions = {},
): SnapshotProvider {
  const taskTimeoutMs = options.taskTimeoutMs ?? 600_000;

  const run = async (node: string, upid: string, signal?: AbortSignal) =>
    client.waitForTask(node, upid, { timeoutMs: taskTimeoutMs, ...(signal && { signal }) });

  return {
    async support(target: Target, signal?: AbortSignal): Promise<SnapshotSupport> {
      const g = targetGuest(target);
      const [config, storage] = await Promise.all([
        client.get<Record<string, unknown>>(`${guestPath(g)}/config`, undefined, signal),
        client.get<StorageRow[]>(path`/nodes/${g.node}/storage`, undefined, signal),
      ]);
      return snapshotSupport(g.type, config, new Map(storage.map((s) => [s.storage, s.type])));
    },

    async create(target, name, description, signal) {
      const g = targetGuest(target);
      const upid = await client.post<string>(
        `${guestPath(g)}/snapshot`,
        {
          snapname: name,
          description,
          // RAM state makes snapshots slow and large; belaygate snapshots disks and config.
          ...(g.type === "qemu" && { vmstate: false }),
        },
        signal,
      );
      await run(g.node, upid, signal);
    },

    async rollback(target, name, signal) {
      const g = targetGuest(target);
      const status = await client.get<{ status: string }>(
        `${guestPath(g)}/status/current`,
        undefined,
        signal,
      );
      // Proxmox leaves the guest stopped after a rollback. Its `start=1` option launches the
      // start as a separate, untracked task after the rollback task has already reported OK
      // (tens of seconds later on PVE 9.3, with API calls on the guest stalling meanwhile).
      // Starting explicitly gives a task we can wait for.
      const upid = await client.post<string>(
        guestPath(g) + path`/snapshot/${name}/rollback`,
        { start: false },
        signal,
      );
      await run(g.node, upid, signal);
      if (status.status === "running") {
        const startUpid = await client.post<string>(
          `${guestPath(g)}/status/start`,
          undefined,
          signal,
        );
        await run(g.node, startUpid, signal);
      }
    },

    async delete(target, name, signal) {
      const g = targetGuest(target);
      const upid = await client.delete<string>(
        guestPath(g) + path`/snapshot/${name}`,
        undefined,
        signal,
      );
      await run(g.node, upid, signal);
    },

    async list(target, signal): Promise<SnapshotInfo[]> {
      const g = targetGuest(target);
      const rows = await client.get<SnapshotRow[]>(`${guestPath(g)}/snapshot`, undefined, signal);
      return rows
        .filter((r) => r.name !== "current")
        .map((r) => ({
          name: r.name,
          ...(r.description && { description: capText(r.description.trim(), 300) as string }),
          ...(r.snaptime !== undefined && { createdAt: r.snaptime }),
          ...(r.parent !== undefined && { parent: r.parent }),
        }));
    },
  };
}
