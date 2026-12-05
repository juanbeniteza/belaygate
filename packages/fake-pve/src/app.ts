import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type ConfigValue,
  defaultCluster,
  type FakeCluster,
  type FakeGuest,
  type FakeTask,
  type FakeToken,
  type GuestType,
  guestName,
} from "./state.js";

export interface FakePveOptions {
  cluster?: FakeCluster;
  /** How long tasks report "running" before "stopped". Default 0 (done on first poll). */
  taskDurationMs?: number;
  now?: () => number;
}

type Env = { Variables: { token: FakeToken; body: Record<string, string> } };

export interface FakePve {
  app: Hono<Env>;
  cluster: FakeCluster;
  /** A fetch function bound to the app, for in-process tests with no network. */
  fetch: typeof fetch;
  /** Every request the fake received, for asserting what the client did. */
  requests: { method: string; path: string; body: Record<string, string> }[];
}

class PveError extends Error {
  readonly status: ContentfulStatusCode;
  readonly errors: Record<string, string> | undefined;

  constructor(status: number, message: string, errors?: Record<string, string>) {
    super(message);
    this.status = status as ContentfulStatusCode;
    this.errors = errors;
  }
}

const DISK_KEY = /^(rootfs|mp\d+|scsi\d+|virtio\d+|sata\d+|ide\d+|efidisk\d+|tpmstate\d+)$/;
const SNAPSHOT_STORAGE = new Set(["lvmthin", "zfspool", "rbd", "btrfs"]);
const CONFIG_ID = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;

export function createFakePve(options: FakePveOptions = {}): FakePve {
  const cluster = options.cluster ?? defaultCluster();
  const now = options.now ?? Date.now;
  const taskDurationMs = options.taskDurationMs ?? 0;
  const requests: FakePve["requests"] = [];
  let pid = 0x1000;

  const app = new Hono<Env>();

  // --- helpers ------------------------------------------------------------------------

  const auth = (header: string | undefined): FakeToken => {
    const m = header?.match(/^PVEAPIToken=([^=\s]+)=(\S+)$/);
    const tok = m ? cluster.tokens[m[1] as string] : undefined;
    if (!m || !tok || tok.secret !== m[2]) throw new PveError(401, "authentication failure");
    return tok;
  };

  const findGuest = (node: string, type: string, vmid: string, tok: FakeToken): FakeGuest => {
    const id = Number(vmid);
    if (tok.denyVmids?.includes(id)) {
      throw new PveError(403, `Permission check failed (/vms/${id}, VM.Audit)`);
    }
    const g = cluster.guests.find((x) => x.vmid === id);
    if (!g || g.node !== node || g.type !== type) {
      const dirName = type === "qemu" ? "qemu-server" : "lxc";
      throw new PveError(
        500,
        `Configuration file 'nodes/${node}/${dirName}/${id}.conf' does not exist`,
      );
    }
    return g;
  };

  const requireNode = (name: string) => {
    if (!cluster.nodes.some((n) => n.node === name)) {
      throw new PveError(595, `no such cluster node '${name}'`);
    }
  };

  const storageOf = (g: FakeGuest, volume: string) => {
    const storageId = volume.split(":")[0] ?? "";
    return cluster.storage[g.node]?.find((s) => s.storage === storageId);
  };

  const canSnapshot = (g: FakeGuest): string | undefined => {
    for (const [key, raw] of Object.entries(g.config)) {
      if (!DISK_KEY.test(key)) continue;
      const value = String(raw);
      if (value.includes("media=cdrom")) continue;
      const volume = value.split(",")[0] ?? "";
      const st = storageOf(g, volume);
      if (!st) return `storage for ${key} not found`;
      if (SNAPSHOT_STORAGE.has(st.type)) continue;
      if (g.type === "qemu" && volume.endsWith(".qcow2")) continue;
      return "snapshot feature is not available";
    }
    return undefined;
  };

  const label = (g: FakeGuest) => `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}`;

  const newTask = (
    nodeName: string,
    type: string,
    id: string,
    user: string,
    log: string[],
    exitstatus = "OK",
  ): string => {
    const start = Math.floor(now() / 1000);
    pid += 1;
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
    const upid = `UPID:${nodeName}:${hex(pid)}:${hex(pid * 7)}:${hex(start)}:${type}:${id}:${user}:`;
    const task: FakeTask = {
      upid,
      node: nodeName,
      type,
      id,
      user,
      starttime: start,
      finishAt: now() + taskDurationMs,
      exitstatus,
      log: [...log, exitstatus === "OK" ? "TASK OK" : `TASK ERROR: ${exitstatus}`],
    };
    cluster.tasks.push(task);
    return upid;
  };

  const resource = (g: FakeGuest) => ({
    id: `${g.type}/${g.vmid}`,
    type: g.type,
    vmid: g.vmid,
    node: g.node,
    name: guestName(g),
    status: g.status,
    template: g.template ? 1 : 0,
    ...(g.config.tags !== undefined && { tags: String(g.config.tags) }),
    ...(g.pool !== undefined && { pool: g.pool }),
    maxmem: Number(g.config.memory ?? 512) * 1024 ** 2,
    maxcpu: Number(g.config.cores ?? 1),
    uptime: g.status === "running" && g.startedAt ? Math.floor((now() - g.startedAt) / 1000) : 0,
  });

  const ok = (data: unknown) => ({ data });

  // --- middleware ---------------------------------------------------------------------

  app.use("/api2/json/*", async (c, next) => {
    let body: Record<string, string> = {};
    if (c.req.method !== "GET" && c.req.method !== "DELETE") {
      const type = c.req.header("content-type") ?? "";
      if (type.includes("application/json")) {
        const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        body = Object.fromEntries(Object.entries(json).map(([k, v]) => [k, String(v)]));
      } else {
        const parsed = await c.req.parseBody();
        body = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
      }
    }
    if (c.req.method === "DELETE") {
      body = Object.fromEntries(new URL(c.req.url).searchParams);
    }
    requests.push({ method: c.req.method, path: new URL(c.req.url).pathname, body });
    c.set("body", body);
    const token = auth(c.req.header("authorization"));
    c.set("token", token);
    if (token.readOnly && c.req.method !== "GET") {
      throw new PveError(403, "Permission check failed (read-only token)");
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof PveError) {
      const message = `${err.message}\n`;
      return c.json({ data: null, message, ...(err.errors && { errors: err.errors }) }, err.status);
    }
    return c.json({ data: null, message: `internal error: ${(err as Error).message}\n` }, 500);
  });

  app.notFound((c) => c.json({ data: null, message: "Method not implemented\n" }, 501));

  // --- read endpoints -----------------------------------------------------------------

  app.get("/api2/json/version", (c) =>
    c.json(ok({ version: "9.3.1", release: "9.3", repoid: "fake" })),
  );

  app.get("/api2/json/nodes", (c) =>
    c.json(ok(cluster.nodes.map((n) => ({ ...n, id: `node/${n.node}`, type: "node" })))),
  );

  app.get("/api2/json/cluster/resources", (c) => {
    const type = c.req.query("type");
    const vms = cluster.guests
      .filter((g) => !c.get("token").denyVmids?.includes(g.vmid))
      .map(resource);
    const nodes = cluster.nodes.map((n) => ({
      id: `node/${n.node}`,
      type: "node",
      node: n.node,
      status: n.status,
    }));
    const storage = Object.entries(cluster.storage).flatMap(([n, list]) =>
      list.map((s) => ({
        id: `storage/${n}/${s.storage}`,
        type: "storage",
        node: n,
        storage: s.storage,
        plugintype: s.type,
        status: "available",
      })),
    );
    if (type === "vm") return c.json(ok(vms));
    if (type === "node") return c.json(ok(nodes));
    if (type === "storage") return c.json(ok(storage));
    return c.json(ok([...nodes, ...vms, ...storage]));
  });

  app.get("/api2/json/nodes/:node/storage", (c) => {
    const name = c.req.param("node");
    requireNode(name);
    return c.json(
      ok(
        (cluster.storage[name] ?? []).map((s) => ({
          ...s,
          avail: s.total - s.used,
          used_fraction: s.used / s.total,
        })),
      ),
    );
  });

  app.get("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/status/current", (c) => {
    const { node: n, type, vmid } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    return c.json(
      ok({
        ...resource(g),
        ...(g.type === "qemu" && { qmpstatus: g.status }),
        cpus: Number(g.config.cores ?? 1),
        mem: g.status === "running" ? 256 * 1024 ** 2 : 0,
        ha: { managed: 0 },
      }),
    );
  });

  app.get("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/config", (c) => {
    const { node: n, type, vmid } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    return c.json(
      ok({ ...g.config, digest: digest(g.config), ...(g.parent && { parent: g.parent }) }),
    );
  });

  app.get("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/snapshot", (c) => {
    const { node: n, type, vmid } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    const list = g.snapshots.map((s) => ({
      name: s.name,
      description: s.description,
      snaptime: s.snaptime,
      ...(s.parent && { parent: s.parent }),
    }));
    list.push({
      name: "current",
      description: "You are here!",
      ...(g.parent && { parent: g.parent }),
      ...(g.status === "running" && { running: 1 }),
    } as never);
    return c.json(ok(list));
  });

  app.get("/api2/json/nodes/:node/tasks", (c) => {
    const n = c.req.param("node");
    requireNode(n);
    const vmid = c.req.query("vmid");
    const limit = Number(c.req.query("limit") ?? 50);
    const list = cluster.tasks
      .filter((t) => t.node === n && (vmid === undefined || t.id === vmid))
      .slice(-limit)
      .reverse()
      .map((t) => {
        const done = now() >= t.finishAt;
        return {
          upid: t.upid,
          node: t.node,
          type: t.type,
          id: t.id,
          user: t.user,
          starttime: t.starttime,
          ...(done ? { status: t.exitstatus, endtime: Math.floor(t.finishAt / 1000) } : {}),
        };
      });
    return c.json(ok(list));
  });

  const findTask = (n: string, upid: string) => {
    const t = cluster.tasks.find((x) => x.upid === upid && x.node === n);
    if (!t) throw new PveError(500, `no such task '${upid}'`);
    return t;
  };

  app.get("/api2/json/nodes/:node/tasks/:upid/status", (c) => {
    const t = findTask(c.req.param("node"), c.req.param("upid"));
    const done = now() >= t.finishAt;
    return c.json(
      ok({
        upid: t.upid,
        node: t.node,
        type: t.type,
        id: t.id,
        user: t.user,
        starttime: t.starttime,
        pid: 1,
        status: done ? "stopped" : "running",
        ...(done && { exitstatus: t.exitstatus }),
      }),
    );
  });

  app.get("/api2/json/nodes/:node/tasks/:upid/log", (c) => {
    const t = findTask(c.req.param("node"), c.req.param("upid"));
    return c.json(ok(t.log.map((line, i) => ({ n: i + 1, t: line }))));
  });

  // --- write endpoints ----------------------------------------------------------------

  const guard = (g: FakeGuest, tok: FakeToken) => {
    if (tok.denyVmids?.includes(g.vmid)) {
      throw new PveError(403, `Permission check failed (/vms/${g.vmid}, VM.PowerMgmt)`);
    }
  };

  app.post(
    "/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/status/:action{start|stop|shutdown|reboot}",
    (c) => {
      const { node: n, type, vmid, action } = c.req.param();
      requireNode(n);
      const g = findGuest(n, type, vmid, c.get("token"));
      guard(g, c.get("token"));
      if (g.template) throw new PveError(500, `${label(g)} is a template`);
      if (action === "start") {
        if (g.status === "running") throw new PveError(500, `${label(g)} already running`);
        g.status = "running";
        g.startedAt = now();
      } else {
        if (g.status !== "running") throw new PveError(500, `${label(g)} not running`);
        if (action === "reboot") g.startedAt = now();
        else g.status = "stopped";
      }
      const taskType = `${type === "qemu" ? "qm" : "vz"}${action}`;
      return c.json(ok(newTask(n, taskType, vmid, c.get("token").user, [`${action} ${label(g)}`])));
    },
  );

  app.put("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/config", (c) => {
    const { node: n, type, vmid } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    guard(g, c.get("token"));
    const body = c.get("body");
    if (body.digest !== undefined && body.digest !== digest(g.config)) {
      throw new PveError(
        500,
        "detected modified configuration - file changed by other user? Try again.",
      );
    }
    for (const [k, v] of Object.entries(body)) {
      if (k === "digest" || k === "delete") continue;
      g.config[k] = /^\d+$/.test(v) ? Number(v) : v;
    }
    for (const k of (body.delete ?? "").split(/[,;\s]+/).filter(Boolean)) delete g.config[k];
    return c.json(ok(null));
  });

  app.post("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/snapshot", (c) => {
    const { node: n, type, vmid } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    guard(g, c.get("token"));
    const body = c.get("body");
    const name = body.snapname ?? "";
    if (!CONFIG_ID.test(name)) {
      throw new PveError(400, "Parameter verification failed.", {
        snapname: `invalid format - invalid configuration ID '${name}'`,
      });
    }
    if (g.snapshots.some((s) => s.name === name)) {
      throw new PveError(500, `snapshot name '${name}' already used`);
    }
    const reason = canSnapshot(g);
    if (reason) {
      return c.json(
        ok(
          newTask(
            n,
            type === "qemu" ? "qmsnapshot" : "vzsnapshot",
            vmid,
            c.get("token").user,
            [],
            reason,
          ),
        ),
      );
    }
    g.snapshots.push({
      name,
      description: body.description ? `${body.description}\n` : "",
      snaptime: Math.floor(now() / 1000),
      ...(g.parent && { parent: g.parent }),
      config: structuredClone(g.config),
    });
    g.parent = name;
    return c.json(
      ok(
        newTask(n, type === "qemu" ? "qmsnapshot" : "vzsnapshot", vmid, c.get("token").user, [
          `snapshot ${name}`,
        ]),
      ),
    );
  });

  app.delete("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/snapshot/:snap", (c) => {
    const { node: n, type, vmid, snap } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    guard(g, c.get("token"));
    const idx = g.snapshots.findIndex((s) => s.name === snap);
    if (idx < 0) throw new PveError(500, `snapshot '${snap}' does not exist`);
    const removed = g.snapshots[idx] as FakeSnapshot;
    g.snapshots.splice(idx, 1);
    for (const s of g.snapshots) if (s.parent === snap) setParent(s, removed.parent);
    if (g.parent === snap) {
      if (removed.parent === undefined) delete g.parent;
      else g.parent = removed.parent;
    }
    return c.json(
      ok(
        newTask(n, type === "qemu" ? "qmdelsnapshot" : "vzdelsnapshot", vmid, c.get("token").user, [
          `delete ${snap}`,
        ]),
      ),
    );
  });

  app.post("/api2/json/nodes/:node/:type{qemu|lxc}/:vmid/snapshot/:snap/rollback", (c) => {
    const { node: n, type, vmid, snap } = c.req.param();
    requireNode(n);
    const g = findGuest(n, type, vmid, c.get("token"));
    guard(g, c.get("token"));
    const s = g.snapshots.find((x) => x.name === snap);
    if (!s) throw new PveError(500, `snapshot '${snap}' does not exist`);
    const taskType = type === "qemu" ? "qmrollback" : "vzrollback";
    const latest = g.snapshots[g.snapshots.length - 1];
    const zfs = Object.entries(g.config).some(
      ([k, v]) =>
        DISK_KEY.test(k) && storageOf(g, String(v).split(",")[0] ?? "")?.type === "zfspool",
    );
    if (zfs && latest && latest.name !== snap) {
      return c.json(
        ok(
          newTask(
            n,
            taskType,
            vmid,
            c.get("token").user,
            [],
            `can't rollback, '${snap}' is not most recent snapshot`,
          ),
        ),
      );
    }
    g.config = structuredClone(s.config);
    g.parent = snap;
    g.status = c.get("body").start === "1" ? "running" : "stopped";
    if (g.status === "running") g.startedAt = now();
    return c.json(ok(newTask(n, taskType, vmid, c.get("token").user, [`rollback to ${snap}`])));
  });

  return {
    app,
    cluster,
    fetch: ((input, init) => app.request(input as string, init)) as typeof fetch,
    requests,
  };
}

function setParent(s: FakeSnapshot, parent: string | undefined) {
  if (parent === undefined) delete s.parent;
  else s.parent = parent;
}

type FakeSnapshot = FakeCluster["guests"][number]["snapshots"][number];

function digest(config: Record<string, ConfigValue>): string {
  let h = 0;
  const text = JSON.stringify(Object.entries(config).sort());
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0").repeat(5);
}

export type { GuestType };
