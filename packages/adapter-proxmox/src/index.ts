import type { ProviderAdapter } from "@belaygate/core";
import { PveClient, type PveClientOptions } from "./client.js";
import { guestTarget, PROVIDER, resolveGuest, targetGuest } from "./guests.js";
import { createSnapshotProvider } from "./snapshots.js";
import { createTools, type ToolOptions } from "./tools.js";

export interface ProxmoxAdapterOptions extends PveClientOptions, ToolOptions {}

/** Builds the Proxmox adapter: typed `pve_*` tools plus snapshot support for guests. */
export function createProxmoxAdapter(options: ProxmoxAdapterOptions): ProviderAdapter {
  const client = new PveClient(options);
  return {
    id: PROVIDER,
    tools: createTools(client, options),
    snapshots: createSnapshotProvider(client),
    async resolveTarget(target, signal) {
      return guestTarget(await resolveGuest(client, targetGuest(target).vmid, signal));
    },
  };
}

export {
  type FetchLike,
  PveApiError,
  PveClient,
  type PveClientOptions,
  PveTaskError,
  path,
} from "./client.js";
export {
  type Guest,
  type GuestType,
  guestTarget,
  listGuests,
  PROVIDER,
  parseTags,
  resolveGuest,
} from "./guests.js";
export {
  configDisks,
  createSnapshotProvider,
  type SnapshotReportRow,
  snapshotReport,
  snapshotSupport,
} from "./snapshots.js";
export { chainFingerprints, normalizeFingerprint, type TlsOptions } from "./tls.js";
export { createTools, GATEWAY_SNAPSHOT_PREFIX, type ToolOptions } from "./tools.js";
