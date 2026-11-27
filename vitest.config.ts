import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "core", include: ["packages/core/test/**/*.test.ts"] } },
      { test: { name: "destinations", include: ["packages/destinations/test/**/*.test.ts"] } },
      { test: { name: "cli", include: ["packages/cli/test/**/*.test.ts"] } },
      "packages/cloudflare/vitest.config.ts",
    ],
  },
});
