import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [cloudflareTest({
      wrangler: { configPath: "./test/wrangler.toml" },
      miniflare: { bindings: { TEST_MIGRATIONS: migrations, ADMIN_TOKEN: "admin-secret", ALERT_WEBHOOK_URL: "https://hooks.example/alert" } },
    })],
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
