import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig, type Plugin } from "vitest/config";

// pg is CommonJS and loads its own files with extensionless require() calls
// such as require('./client'). Vite's module runner (used inside the Workers
// test runtime) does not add the .js extension, so resolve it here.
function pgRequireExtensions(): Plugin {
  return {
    name: "pg-require-extensions",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !source.startsWith(".") || extname(source) !== "") return null;
      const cleanImporter = (importer.replace(/^\0/, "").split("?")[0] ?? "")
        .replace(/^\/([A-Za-z]:)/, "$1")
        .replace(/%20/g, " ");
      if (!cleanImporter.includes("node_modules")) return null;
      const candidate = resolve(dirname(cleanImporter), `${source}.js`);
      return existsSync(candidate) ? candidate.replace(/\\/g, "/") : null;
    },
  };
}

// Tests connect to Neon as the owner role to set up companies and check the
// catalog. That string is never a Worker binding, so the test runtime gets it
// here from .dev.vars (or the shell), not from cloudflare.config.ts.
function devVars(): Record<string, string> {
  if (!existsSync(".dev.vars")) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) values[match[1]!] = match[2]!;
  }
  return values;
}

export default defineConfig(async () => {
  // The auth schema is a real D1 migration, so tests start from the same
  // tables the deployed Worker has. The array is handed to the test runtime
  // as a binding and applied once in test/apply-migrations.ts.
  const migrations = await readD1Migrations("./migrations");
  const vars = devVars();
  const databaseUrl = process.env.DATABASE_URL ?? vars.DATABASE_URL;
  const enterpriseDatabaseUrl =
    process.env.ENTERPRISE_DATABASE_URL ?? vars.ENTERPRISE_DATABASE_URL;

  return {
    // pg calls require('crypto') and friends; the Workers runtime provides
    // them as node: builtins, so point the bare names there.
    resolve: {
      alias: {
        crypto: "node:crypto",
        util: "node:util",
        net: "node:net",
        tls: "node:tls",
        events: "node:events",
        stream: "node:stream",
        buffer: "node:buffer",
        url: "node:url",
        os: "node:os",
        path: "node:path",
        dns: "node:dns",
        fs: "node:fs",
        string_decoder: "node:string_decoder",
        perf_hooks: "node:perf_hooks",
      },
    },
    plugins: [
      pgRequireExtensions(),
      cloudflareTest({
        config: true,
        // Tests never call Workers AI: the AI binding is remote (it needs a
        // Cloudflare login), so fail loudly if code tries it instead of
        // hanging on a network call. The test embedder runs offline.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            DATABASE_URL: databaseUrl,
            ENTERPRISE_DATABASE_URL: enterpriseDatabaseUrl,
            EMBEDDER: "test",
          },
        },
      }),
    ],
    test: {
      // The first request builds the Worker bundle in a cold runtime, which can
      // take longer than the 5s default and arrives as a timeout, not an error.
      // Each tool call this step makes one Neon connection to look up the
      // company's tier and one for the tenant transaction, and the test runtime
      // does not pool them, so a test with several calls can take 20s or more
      // on a high-latency link to Neon. That is slowness, not a failed check.
      testTimeout: 60_000,
      // beforeAll hooks create their test companies in Neon over the network,
      // which also exceeds the 10s default hook timeout on a cold start.
      hookTimeout: 60_000,
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
