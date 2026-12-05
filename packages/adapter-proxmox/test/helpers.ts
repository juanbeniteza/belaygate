import type { AdapterTool, ProviderAdapter } from "@belaygate/core";
import {
  createFakePve,
  type FakePveOptions,
  TEST_TOKEN_ID,
  TEST_TOKEN_SECRET,
} from "@belaygate/fake-pve";
import { createProxmoxAdapter, type FetchLike, PveClient } from "../src/index.js";

export function setup(options: FakePveOptions & { tokenId?: string } = {}) {
  const fake = createFakePve(options);
  const fetch: FetchLike = (url, init) =>
    fake.app.request(url, init as unknown as RequestInit) as Promise<Response>;
  const conn = {
    baseUrl: "http://fake-pve.invalid:8006",
    allowInsecureHttp: true,
    tokenId: options.tokenId ?? TEST_TOKEN_ID,
    tokenSecret: TEST_TOKEN_SECRET,
    fetch,
    taskPollMs: 1,
  };
  const adapter = createProxmoxAdapter({ ...conn, taskTimeoutMs: 2_000 });
  const client = new PveClient(conn);
  return {
    fake,
    adapter,
    client,
    run: (name: string, args: unknown) => runTool(adapter, name, args),
  };
}

export function getTool(adapter: ProviderAdapter, name: string): AdapterTool {
  const t = adapter.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** What the gateway will do: validate input, resolve the action, then execute it. */
export async function runTool(adapter: ProviderAdapter, name: string, args: unknown) {
  const tool = getTool(adapter, name);
  const parsed = tool.input.parse(args);
  const action = await tool.describe(parsed);
  const result = await tool.execute(parsed, { action });
  // biome-ignore lint/suspicious/noExplicitAny: tests inspect heterogeneous tool results.
  return { action, result: result as any };
}
