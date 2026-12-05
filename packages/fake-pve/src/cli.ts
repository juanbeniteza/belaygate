#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { createFakePve } from "./app.js";
import { TEST_TOKEN_ID, TEST_TOKEN_SECRET } from "./state.js";

// Plain HTTP on localhost: this is a development fake, never a real endpoint.
const port = Number(process.env.FAKE_PVE_PORT ?? 8006);
const { app } = createFakePve({ taskDurationMs: Number(process.env.FAKE_PVE_TASK_MS ?? 500) });

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(`fake-pve listening on http://127.0.0.1:${info.port}/api2/json`);
  console.log(`token: ${TEST_TOKEN_ID}=${TEST_TOKEN_SECRET} (synthetic, for local use only)`);
});
