/**
 * In-memory model of a Proxmox VE cluster. Shapes follow what PVE 9.3 returns; only the
 * fields belaygate uses are modelled. All names and addresses are synthetic.
 */

export type GuestType = "qemu" | "lxc";
export type GuestStatus = "running" | "stopped";
export type ConfigValue = string | number;

export interface FakeSnapshot {
  name: string;
  description: string;
  snaptime: number;
  parent?: string;
  config: Record<string, ConfigValue>;
}

export interface FakeGuest {
  vmid: number;
  type: GuestType;
  node: string;
  status: GuestStatus;
  template?: boolean;
  pool?: string;
  /** Guest config as PVE stores it. Name is `name` (qemu) or `hostname` (lxc); tags are `a;b`. */
  config: Record<string, ConfigValue>;
  snapshots: FakeSnapshot[];
  /** Snapshot the current state descends from. */
  parent?: string;
  startedAt?: number;
}

export interface FakeStorage {
  storage: string;
  type: string;
  content: string;
  active: 0 | 1;
  enabled: 0 | 1;
  shared: 0 | 1;
  total: number;
  used: number;
}

export interface FakeNode {
  node: string;
  status: "online" | "offline";
  maxcpu: number;
  maxmem: number;
  mem: number;
  cpu: number;
  uptime: number;
  ssl_fingerprint: string;
}

export interface FakeTask {
  upid: string;
  node: string;
  type: string;
  id: string;
  user: string;
  starttime: number;
  /** Unix ms at which the task reports stopped. */
  finishAt: number;
  exitstatus: string;
  log: string[];
}

export interface FakeToken {
  /** e.g. "belaygate@pve" */
  user: string;
  /** Only GET requests allowed. */
  readOnly?: boolean;
  /** Any non-list request about these guests is refused with 403. */
  denyVmids?: number[];
}

export interface FakeCluster {
  nodes: FakeNode[];
  /** Storage definitions per node. */
  storage: Record<string, FakeStorage[]>;
  guests: FakeGuest[];
  tasks: FakeTask[];
  /** Keyed by full token id, e.g. "belaygate@pve!test". Value of the secret is `secret`. */
  tokens: Record<string, FakeToken & { secret: string }>;
}

const GiB = 1024 ** 3;

const lvmthin = (storage = "local-lvm"): FakeStorage => ({
  storage,
  type: "lvmthin",
  content: "rootdir,images",
  active: 1,
  enabled: 1,
  shared: 0,
  total: 500 * GiB,
  used: 40 * GiB,
});

const dir = (storage = "local", content = "vztmpl,iso,backup"): FakeStorage => ({
  storage,
  type: "dir",
  content,
  active: 1,
  enabled: 1,
  shared: 0,
  total: 100 * GiB,
  used: 10 * GiB,
});

const node = (name: string, fp: string): FakeNode => ({
  node: name,
  status: "online",
  maxcpu: 8,
  maxmem: 32 * GiB,
  mem: 12 * GiB,
  cpu: 0.05,
  uptime: 86_400,
  ssl_fingerprint: fp,
});

export const TEST_TOKEN_ID = "belaygate@pve!test";
export const TEST_TOKEN_SECRET = "00000000-0000-4000-8000-000000000001";

/** A small two-node cluster covering the storage cases belaygate cares about. */
export function defaultCluster(): FakeCluster {
  return {
    nodes: [
      node(
        "pve1",
        "AA:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:01",
      ),
      node(
        "pve2",
        "AA:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:02",
      ),
    ],
    storage: {
      pve1: [dir("local", "vztmpl,iso,backup,images,rootdir"), lvmthin()],
      pve2: [
        dir(),
        {
          storage: "local-zfs",
          type: "zfspool",
          content: "rootdir,images",
          active: 1,
          enabled: 1,
          shared: 0,
          total: 1000 * GiB,
          used: 100 * GiB,
        },
        { ...lvmthin("thick"), type: "lvm" },
      ],
    },
    guests: [
      {
        vmid: 100,
        type: "lxc",
        node: "pve1",
        status: "running",
        config: {
          hostname: "dns",
          memory: 512,
          cores: 1,
          swap: 0,
          tags: "critical;network",
          rootfs: "local-lvm:vm-100-disk-0,size=4G",
          ostype: "debian",
          arch: "amd64",
          unprivileged: 1,
          onboot: 1,
        },
        snapshots: [],
      },
      {
        vmid: 101,
        type: "qemu",
        node: "pve1",
        status: "running",
        config: {
          name: "web-1",
          memory: 2048,
          cores: 2,
          sockets: 1,
          tags: "dev;web",
          scsi0: "local-lvm:vm-101-disk-0,iothread=1,size=32G",
          ide2: "none,media=cdrom",
          ostype: "l26",
          onboot: 0,
          description: "Web frontend\n",
        },
        snapshots: [],
      },
      {
        vmid: 102,
        type: "lxc",
        node: "pve1",
        status: "stopped",
        config: {
          hostname: "ci-runner",
          memory: 1024,
          cores: 2,
          tags: "dev",
          rootfs: "local-lvm:vm-102-disk-0,size=8G",
          mp0: "local-lvm:vm-102-disk-1,mp=/cache,size=16G",
          ostype: "debian",
          unprivileged: 1,
        },
        snapshots: [],
      },
      {
        vmid: 103,
        type: "qemu",
        node: "pve1",
        status: "running",
        config: {
          name: "nas",
          memory: 4096,
          cores: 2,
          scsi0: "local:103/vm-103-disk-0.raw,size=64G",
          ostype: "l26",
        },
        snapshots: [],
      },
      {
        vmid: 104,
        type: "lxc",
        node: "pve2",
        status: "running",
        config: {
          hostname: "monitoring",
          memory: 1024,
          cores: 1,
          tags: "ops",
          rootfs: "local-zfs:subvol-104-disk-0,size=8G",
          ostype: "debian",
          unprivileged: 1,
        },
        snapshots: [],
      },
      {
        vmid: 105,
        type: "qemu",
        node: "pve2",
        status: "stopped",
        config: {
          name: "legacy-app",
          memory: 1024,
          cores: 1,
          virtio0: "local:105/vm-105-disk-0.qcow2,size=20G",
          ostype: "l26",
        },
        snapshots: [],
      },
      {
        vmid: 106,
        type: "lxc",
        node: "pve2",
        status: "stopped",
        config: {
          hostname: "scratch",
          memory: 256,
          cores: 1,
          rootfs: "thick:vm-106-disk-0,size=4G",
          ostype: "alpine",
        },
        snapshots: [],
      },
      {
        vmid: 107,
        type: "lxc",
        node: "pve2",
        status: "running",
        config: {
          hostname: "media",
          memory: 2048,
          cores: 2,
          tags: "media",
          rootfs: "local-zfs:subvol-107-disk-0,size=8G",
          mp0: "/tank/media,mp=/media",
          ostype: "debian",
          unprivileged: 1,
        },
        snapshots: [],
      },
      {
        vmid: 9000,
        type: "qemu",
        node: "pve1",
        status: "stopped",
        template: true,
        config: {
          name: "debian-template",
          memory: 1024,
          template: 1,
          scsi0: "local-lvm:base-9000-disk-0,size=8G",
        },
        snapshots: [],
      },
    ],
    tasks: [],
    tokens: {
      [TEST_TOKEN_ID]: { user: "belaygate@pve", secret: TEST_TOKEN_SECRET },
      "readonly@pve!test": { user: "readonly@pve", secret: TEST_TOKEN_SECRET, readOnly: true },
    },
  };
}

export function guestName(g: FakeGuest): string {
  return String(
    g.type === "qemu" ? (g.config.name ?? `VM ${g.vmid}`) : (g.config.hostname ?? `CT ${g.vmid}`),
  );
}
