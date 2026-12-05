import {
  type AdapterTool,
  BelaygateError,
  capText,
  type ExecuteContext,
  Redactor,
  type ResolvedAction,
  type RiskClass,
} from "@belaygate/core";
import * as z from "zod";
import { type PveClient, path } from "./client.js";
import {
  type Guest,
  guestLabel,
  guestPath,
  guestTarget,
  listGuests,
  parseTags,
  resolveGuest,
  targetGuest,
} from "./guests.js";
import { createSnapshotProvider, snapshotReport } from "./snapshots.js";

export interface ToolOptions {
  /** Max wait for power and config tasks. Default 2 minutes. */
  taskTimeoutMs?: number;
}

/** Snapshot names the gateway creates itself. Agents cannot create names with this prefix. */
export const GATEWAY_SNAPSHOT_PREFIX = "belay-";

const vmid = z.number().int().min(100).max(999_999_999).describe("Guest VMID");
const nodeName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/)
  .max(63)
  .describe("Cluster node name");
const snapName = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{1,39}$/, "2-40 characters: a letter, then letters, digits, - or _")
  .describe("Snapshot name");

const configRedactor = new Redactor();

function tool<S extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  risk: RiskClass;
  input: S;
  describe: (args: z.output<S>, signal?: AbortSignal) => Promise<ResolvedAction>;
  execute: (args: z.output<S>, ctx: ExecuteContext) => Promise<unknown>;
}): AdapterTool<z.output<S>> {
  return def as AdapterTool<z.output<S>>;
}

/** The guest an action was resolved to. Execute uses this, never the raw args. */
function actionGuest(ctx: ExecuteContext) {
  const t = ctx.action.targets[0];
  if (!t) throw new BelaygateError("PVE_BAD_TARGET", "action has no target");
  return { ...targetGuest(t), name: t.name ?? "" };
}

function guestView(g: Guest) {
  return {
    vmid: g.vmid,
    type: g.type,
    name: g.name,
    node: g.node,
    status: g.status,
    tags: g.tags,
    ...(g.template && { template: true }),
  };
}

export function createTools(client: PveClient, options: ToolOptions = {}): AdapterTool[] {
  const taskTimeoutMs = options.taskTimeoutMs ?? 120_000;
  const snapshots = createSnapshotProvider(client);

  const guestAction =
    (verb: string) =>
    async (args: { vmid: number }, signal?: AbortSignal): Promise<ResolvedAction> => {
      const g = await resolveGuest(client, args.vmid, signal);
      return { targets: [guestTarget(g)], summary: `${verb} ${guestLabel(g)}` };
    };

  const wait = (node: string, upid: string, ctx: ExecuteContext, timeoutMs = taskTimeoutMs) =>
    client.waitForTask(node, upid, { timeoutMs, ...(ctx.signal && { signal: ctx.signal }) });

  const power = (
    action: "start" | "shutdown" | "stop" | "reboot",
    title: string,
    description: string,
  ) => {
    const input =
      action === "shutdown"
        ? z.strictObject({
            vmid,
            timeout: z
              .number()
              .int()
              .min(10)
              .max(600)
              .optional()
              .describe("Seconds to wait for a clean shutdown (default 120)"),
          })
        : z.strictObject({ vmid });
    return tool({
      name: `pve_guest_${action}`,
      title,
      description,
      risk: "mutate",
      input,
      describe: guestAction(title),
      async execute(args: { vmid: number; timeout?: number }, ctx) {
        const g = actionGuest(ctx);
        const timeout = action === "shutdown" ? (args.timeout ?? 120) : undefined;
        const upid = await client.post<string>(
          `${guestPath(g)}/status/${action}`,
          timeout !== undefined ? { timeout } : undefined,
          ctx.signal,
        );
        await wait(
          g.node,
          upid,
          ctx,
          timeout !== undefined ? (timeout + 30) * 1000 : taskTimeoutMs,
        );
        const st = await client.get<{ status: string }>(
          `${guestPath(g)}/status/current`,
          undefined,
          ctx.signal,
        );
        return { vmid: g.vmid, node: g.node, action, task: upid, status: st.status };
      },
    });
  };

  return [
    tool({
      name: "pve_list_nodes",
      title: "List nodes",
      description: "List cluster nodes with status, CPU, memory and uptime.",
      risk: "read",
      input: z.strictObject({}),
      describe: async () => ({ targets: [], summary: "List Proxmox nodes" }),
      async execute(_args, ctx) {
        const rows = await client.get<Record<string, unknown>[]>("/nodes", undefined, ctx.signal);
        return rows.map((n) => ({
          node: n.node,
          status: n.status,
          cpu: n.cpu,
          maxcpu: n.maxcpu,
          mem: n.mem,
          maxmem: n.maxmem,
          uptime: n.uptime,
        }));
      },
    }),

    tool({
      name: "pve_list_guests",
      title: "List guests",
      description:
        "List VMs and containers with VMID, type, name, node, status and tags. Optional filters narrow the list.",
      risk: "read",
      input: z.strictObject({
        node: nodeName.optional(),
        type: z.enum(["qemu", "lxc"]).optional(),
        status: z.enum(["running", "stopped"]).optional(),
        tag: z.string().max(64).optional(),
      }),
      describe: async () => ({ targets: [], summary: "List Proxmox guests" }),
      async execute(args, ctx) {
        return (await listGuests(client, ctx.signal))
          .filter(
            (g) =>
              (args.node === undefined || g.node === args.node) &&
              (args.type === undefined || g.type === args.type) &&
              (args.status === undefined || g.status === args.status) &&
              (args.tag === undefined || g.tags.includes(args.tag)),
          )
          .map(guestView);
      },
    }),

    tool({
      name: "pve_guest_status",
      title: "Guest status",
      description: "Current status of one guest: state, uptime, CPU and memory use.",
      risk: "read",
      input: z.strictObject({ vmid }),
      describe: guestAction("Read status of"),
      async execute(_args, ctx) {
        const g = actionGuest(ctx);
        const s = await client.get<Record<string, unknown>>(
          `${guestPath(g)}/status/current`,
          undefined,
          ctx.signal,
        );
        return {
          vmid: g.vmid,
          type: g.type,
          node: g.node,
          name: capText(String(s.name ?? ""), 100),
          status: s.status,
          ...(s.qmpstatus !== undefined && { qmpstatus: s.qmpstatus }),
          uptime: s.uptime,
          cpu: s.cpu,
          cpus: s.cpus,
          mem: s.mem,
          maxmem: s.maxmem,
          disk: s.disk,
          maxdisk: s.maxdisk,
          tags: parseTags(typeof s.tags === "string" ? s.tags : undefined),
        };
      },
    }),

    tool({
      name: "pve_guest_config_get",
      title: "Read guest config",
      description:
        "Read a guest's configuration (CPU, memory, disks, network, options). Secrets such as cloud-init passwords are redacted.",
      risk: "read",
      input: z.strictObject({ vmid }),
      describe: guestAction("Read config of"),
      async execute(_args, ctx) {
        const g = actionGuest(ctx);
        const cfg = await client.get<Record<string, unknown>>(
          `${guestPath(g)}/config`,
          undefined,
          ctx.signal,
        );
        const { digest: _digest, ...rest } = cfg;
        const config = configRedactor.redact(rest);
        if (typeof config.description === "string") {
          config.description = capText(config.description.trim(), 1000);
        }
        return { vmid: g.vmid, type: g.type, node: g.node, config };
      },
    }),

    tool({
      name: "pve_list_storage",
      title: "List storage",
      description:
        "List storage on a node (or all nodes): type, content types, usage and whether it is active.",
      risk: "read",
      input: z.strictObject({ node: nodeName.optional() }),
      describe: async () => ({ targets: [], summary: "List Proxmox storage" }),
      async execute(args, ctx) {
        const nodes =
          args.node !== undefined
            ? [args.node]
            : (await client.get<{ node: string }[]>("/nodes", undefined, ctx.signal)).map(
                (n) => n.node,
              );
        const out = [];
        for (const n of nodes) {
          const rows = await client.get<Record<string, unknown>[]>(
            path`/nodes/${n}/storage`,
            undefined,
            ctx.signal,
          );
          for (const s of rows) {
            out.push({
              node: n,
              storage: s.storage,
              type: s.type,
              content: s.content,
              active: s.active === 1,
              shared: s.shared === 1,
              total: s.total,
              used: s.used,
              avail: s.avail,
            });
          }
        }
        return out;
      },
    }),

    tool({
      name: "pve_list_tasks",
      title: "List recent tasks",
      description:
        "Recent Proxmox tasks (start, stop, snapshot, backup...) on a node, optionally for one guest.",
      risk: "read",
      input: z.strictObject({
        node: nodeName.optional(),
        vmid: vmid.optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
      }),
      describe: async () => ({ targets: [], summary: "List Proxmox tasks" }),
      async execute(args, ctx) {
        let nodes: string[];
        if (args.node !== undefined) nodes = [args.node];
        else if (args.vmid !== undefined)
          nodes = [(await resolveGuest(client, args.vmid, ctx.signal)).node];
        else
          nodes = (await client.get<{ node: string }[]>("/nodes", undefined, ctx.signal)).map(
            (n) => n.node,
          );
        const limit = args.limit ?? 20;
        const out = [];
        for (const n of nodes) {
          const rows = await client.get<Record<string, unknown>[]>(
            path`/nodes/${n}/tasks`,
            { limit, ...(args.vmid !== undefined && { vmid: args.vmid }) },
            ctx.signal,
          );
          for (const t of rows) {
            out.push({
              upid: t.upid,
              node: t.node,
              type: t.type,
              id: t.id,
              user: t.user,
              starttime: t.starttime,
              endtime: t.endtime,
              status: t.status === undefined ? "running" : capText(String(t.status), 200),
            });
          }
        }
        return out.sort((a, b) => Number(b.starttime) - Number(a.starttime)).slice(0, limit);
      },
    }),

    tool({
      name: "pve_snapshot_list",
      title: "List snapshots",
      description:
        "List a guest's snapshots, oldest first. Names starting with belay- were taken by the gateway.",
      risk: "read",
      input: z.strictObject({ vmid }),
      describe: guestAction("List snapshots of"),
      async execute(_args, ctx) {
        const t = ctx.action.targets[0];
        if (!t) throw new BelaygateError("PVE_BAD_TARGET", "action has no target");
        return { vmid: Number(t.id), snapshots: await snapshots.list(t, ctx.signal) };
      },
    }),

    tool({
      name: "pve_snapshot_support",
      title: "Check snapshot support",
      description:
        "Check which guests Proxmox can snapshot, and why not for the others (bind mounts, passthrough disks, storage without snapshots). A policy rule with `snapshot: before` refuses changes to guests that cannot be snapshotted. Give vmid to check one guest.",
      risk: "read",
      input: z.strictObject({ vmid: vmid.optional() }),
      async describe(args, signal) {
        if (args.vmid === undefined) {
          return { targets: [], summary: "Check snapshot support of all guests" };
        }
        return guestAction("Check snapshot support of")({ vmid: args.vmid }, signal);
      },
      async execute(_args, ctx) {
        const t = ctx.action.targets[0];
        const guests = t
          ? [await resolveGuest(client, targetGuest(t).vmid, ctx.signal)]
          : await listGuests(client, ctx.signal);
        const rows = await snapshotReport(client, guests, ctx.signal);
        const ok = rows.filter((r) => r.snapshot).length;
        return {
          summary: `${ok} of ${rows.length} guest(s) can be snapshotted`,
          guests: rows,
        };
      },
    }),

    power("start", "Start", "Start a stopped guest."),
    power(
      "shutdown",
      "Shut down",
      "Ask the guest OS to shut down cleanly, waiting up to `timeout` seconds.",
    ),
    power(
      "stop",
      "Stop",
      "Stop a guest immediately, like pulling the power. Prefer pve_guest_shutdown.",
    ),
    power("reboot", "Reboot", "Reboot a running guest cleanly."),

    tool({
      name: "pve_guest_config_set",
      title: "Change guest config",
      description:
        "Change a guest's memory (MiB), CPU cores, start-on-boot or description. Tags cannot be changed by agents, because policies use them. On a running VM, some changes apply at the next restart.",
      risk: "mutate",
      input: z
        .strictObject({
          vmid,
          memory: z.number().int().min(16).max(4_194_304).optional().describe("Memory in MiB"),
          cores: z.number().int().min(1).max(512).optional(),
          onboot: z.boolean().optional(),
          description: z.string().max(8192).optional(),
        })
        .refine(
          (a) =>
            a.memory !== undefined ||
            a.cores !== undefined ||
            a.onboot !== undefined ||
            a.description !== undefined,
          "change at least one of memory, cores, onboot or description",
        ),
      describe: async (args, signal) => {
        const g = await resolveGuest(client, args.vmid, signal);
        const changes = [
          args.memory !== undefined && `memory=${args.memory}MiB`,
          args.cores !== undefined && `cores=${args.cores}`,
          args.onboot !== undefined && `onboot=${args.onboot ? 1 : 0}`,
          args.description !== undefined && "description",
        ].filter(Boolean);
        return {
          targets: [guestTarget(g)],
          summary: `Set ${changes.join(", ")} on ${guestLabel(g)}`,
        };
      },
      async execute(args, ctx) {
        const g = actionGuest(ctx);
        const before = await client.get<Record<string, unknown>>(
          `${guestPath(g)}/config`,
          undefined,
          ctx.signal,
        );
        await client.put<null>(
          `${guestPath(g)}/config`,
          {
            ...(args.memory !== undefined && { memory: args.memory }),
            ...(args.cores !== undefined && { cores: args.cores }),
            ...(args.onboot !== undefined && { onboot: args.onboot }),
            ...(args.description !== undefined && { description: args.description }),
            // Refuse to apply if someone changed the config since we read it.
            ...(typeof before.digest === "string" && { digest: before.digest }),
          },
          ctx.signal,
        );
        const after = await client.get<Record<string, unknown>>(
          `${guestPath(g)}/config`,
          undefined,
          ctx.signal,
        );
        const keys = ["memory", "cores", "onboot"] as const;
        return {
          vmid: g.vmid,
          node: g.node,
          changed: Object.fromEntries(
            keys
              .filter((k) => args[k] !== undefined)
              .map((k) => [k, { before: before[k], after: after[k] }]),
          ),
          ...(args.description !== undefined && { description_changed: true }),
        };
      },
    }),

    tool({
      name: "pve_snapshot_create",
      title: "Create snapshot",
      description:
        "Take a snapshot of a guest's disks and config (not RAM). Names starting with belay- are reserved for the gateway.",
      risk: "mutate",
      input: z.strictObject({
        vmid,
        name: snapName
          .refine(
            (n) => !n.startsWith(GATEWAY_SNAPSHOT_PREFIX),
            `names starting with ${GATEWAY_SNAPSHOT_PREFIX} are reserved`,
          )
          .optional()
          .describe("Default: agent-<timestamp>"),
        description: z.string().max(1000).optional(),
      }),
      describe: async (args, signal) => {
        const g = await resolveGuest(client, args.vmid, signal);
        return {
          targets: [guestTarget(g)],
          summary: `Create snapshot ${args.name ?? "(auto-named)"} of ${guestLabel(g)}`,
        };
      },
      async execute(args, ctx) {
        const t = ctx.action.targets[0];
        if (!t) throw new BelaygateError("PVE_BAD_TARGET", "action has no target");
        const support = await snapshots.support(t, ctx.signal);
        if (!support.ok) throw new BelaygateError("PVE_SNAPSHOT_UNSUPPORTED", support.reason);
        const name = args.name ?? `agent-${timestamp()}`;
        await snapshots.create(
          t,
          name,
          args.description ?? "created by an agent via belaygate",
          ctx.signal,
        );
        return { vmid: Number(t.id), snapshot: name };
      },
    }),

    tool({
      name: "pve_snapshot_rollback",
      title: "Roll back to snapshot",
      description:
        "Restore a guest's disks and config to a snapshot. Everything written since is lost. A running guest is started again afterwards.",
      risk: "destructive",
      input: z.strictObject({ vmid, name: snapName }),
      describe: async (args, signal) => {
        const g = await resolveGuest(client, args.vmid, signal);
        return {
          targets: [guestTarget(g)],
          summary: `Roll back ${guestLabel(g)} to snapshot ${args.name} (data written since is lost)`,
        };
      },
      async execute(args, ctx) {
        const t = ctx.action.targets[0];
        if (!t) throw new BelaygateError("PVE_BAD_TARGET", "action has no target");
        await snapshots.rollback(t, args.name, ctx.signal);
        return { vmid: Number(t.id), rolled_back_to: args.name };
      },
    }),

    tool({
      name: "pve_snapshot_delete",
      title: "Delete snapshot",
      description:
        "Delete a guest snapshot. The rollback point it provided is gone afterwards. Snapshots named belay-* belong to the gateway, which deletes them itself.",
      risk: "destructive",
      input: z.strictObject({
        vmid,
        // Gateway snapshots are the undo points for gateway changes. An agent must not be
        // able to remove them; the gateway prunes them on its own schedule.
        name: snapName.refine(
          (n) => !n.startsWith(GATEWAY_SNAPSHOT_PREFIX),
          `snapshots starting with ${GATEWAY_SNAPSHOT_PREFIX} are managed by the gateway and deleted automatically`,
        ),
      }),
      describe: async (args, signal) => {
        const g = await resolveGuest(client, args.vmid, signal);
        return {
          targets: [guestTarget(g)],
          summary: `Delete snapshot ${args.name} of ${guestLabel(g)}`,
        };
      },
      async execute(args, ctx) {
        const t = ctx.action.targets[0];
        if (!t) throw new BelaygateError("PVE_BAD_TARGET", "action has no target");
        await snapshots.delete(t, args.name, ctx.signal);
        return { vmid: Number(t.id), deleted: args.name };
      },
    }),
  ];
}

function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}
