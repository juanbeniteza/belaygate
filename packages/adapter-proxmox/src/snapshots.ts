import {
  capText,
  type SnapshotInfo,
  type SnapshotProvider,
  type SnapshotSupport,
  type Target,
} from "@belaygate/core";
import { type PveClient, path } from "./client.js";
import { guestPath, targetGuest } from "./guests.js";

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
  return disks;
}

/**
 * Decides whether Proxmox can snapshot every disk of a guest. Pure, so it is easy to test
 * against real storage layouts.
 */
export function snapshotSupport(
  type: "qemu" | "lxc",
  config: Record<string, unknown>,
  storageTypes: ReadonlyMap<string, string>,
): SnapshotSupport {
  if (config.template === 1 || config.template === "1") {
    return { ok: false, reason: "templates cannot be snapshotted" };
  }
  const disks = configDisks(config);
  if (disks.length === 0) return { ok: false, reason: "guest has no disks" };
  for (const d of disks) {
    if (d.storage === "") {
      // Proxmox refuses the whole snapshot when any mount point is a bind mount or device,
      // even with backup=0 (checked on PVE 9.3).
      return {
        ok: false,
        reason: `${d.key} is a bind mount or device (${d.volume}); Proxmox cannot snapshot guests with those`,
      };
    }
    const st = storageTypes.get(d.storage);
    if (st === undefined)
      return { ok: false, reason: `${d.key} uses unknown storage "${d.storage}"` };
    if (SNAPSHOT_STORAGE.has(st)) continue;
    if (type === "qemu" && FILE_STORAGE.has(st) && d.volume.endsWith(".qcow2")) continue;
    const why =
      type === "qemu" && FILE_STORAGE.has(st)
        ? "only qcow2 images on file storage can be snapshotted"
        : `storage type "${st}" does not support snapshots`;
    return { ok: false, reason: `${d.key} on "${d.storage}": ${why}` };
  }
  return { ok: true };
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
