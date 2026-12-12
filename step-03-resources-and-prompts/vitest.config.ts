import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first request builds the Worker bundle in a cold runtime, which can
  // take longer than the 5s default and arrives as a timeout, not an error.
  test: { testTimeout: 15_000 },
});
