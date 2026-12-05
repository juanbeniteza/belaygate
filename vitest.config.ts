import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      thresholds: {
        "packages/core/src/policy/**": { lines: 95, branches: 90, functions: 95, statements: 95 },
        "packages/core/src/redact.ts": { lines: 95, branches: 90, functions: 95, statements: 95 },
      },
    },
  },
  // Resolve workspace packages to their TypeScript sources (see AGENTS.md).
  resolve: { conditions: ["@belaygate/source"] },
  ssr: {
    resolve: { conditions: ["@belaygate/source"], externalConditions: ["@belaygate/source"] },
  },
});
