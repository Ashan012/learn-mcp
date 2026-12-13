import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // The auth schema is a real D1 migration, so tests start from the same
  // tables the deployed Worker has. The array is handed to the test runtime
  // as a binding and applied once in test/apply-migrations.ts.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      // The first request builds the Worker bundle in a cold runtime, which can
      // take longer than the 5s default and arrives as a timeout, not an error.
      testTimeout: 15_000,
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
