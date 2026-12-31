import type { D1Migration } from "@cloudflare/vitest-plugin";
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";

declare const TEST_MIGRATIONS: D1Migration[];

beforeAll(async () => {
  // The binding is added by vitest.config.ts, which is not part of the
  // generated Env type.
  const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
  await applyD1Migrations(env.AUTH_DB, migrations);
});
