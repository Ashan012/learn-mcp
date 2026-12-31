import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		// The installed workerd binary's newest supported date; bump it when cf
		// ships a newer runtime.
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// Better Auth's own database: users, sessions and OAuth client records.
			// Create it with `npx cf d1 create learn-mcp-step-08-auth` and paste
			// its id here.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "6f25ec08-09de-4d8c-9dc9-8e0e0dddcdf8",
			}),
			// Per-company settings cache. Every key starts with org:<orgId>:
			// (src/tenant.ts). Create it with
			// `npx cf kv namespace create learn-mcp-step-08-settings` and paste
			// its id here.
			SETTINGS_KV: bindings.kv({
				id: "015b615c72e54a9e80837da25d3d795c",
			}),
			// Workers AI: the Worker embeds questions and passages here with
			// bge-m3, without an API token (src/embed.ts).
			AI: bindings.ai(),
			// "test" selects the deterministic offline test embedder (tests
			// and CI). Anything else uses bge-m3 on Workers AI.
			EMBEDDER: bindings.text("bge-m3"),
			// Set with `cf workers secrets update`; local values live in .dev.vars.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// The Worker reaches Neon only through Hyperdrive, as the
			// least-privilege app_connector role. The owner connection string
			// (DATABASE_URL in .dev.vars) is for migrations, the seed script and
			// tests, and is never bound to the deployed Worker.
			//
			// HYPERDRIVE: the shared database (the step-08 Neon branch), with
			// query caching disabled. Shared-tier companies live here under
			// row-level security.
			HYPERDRIVE: bindings.hyperdrive({
				id: "66beba6c02cb41c18384e3ff4a019493",
			}),
			// HYPERDRIVE_ENTERPRISE: the dedicated database for the enterprise
			// tier, also with query caching disabled. Only the tenant router
			// (src/db.ts) picks between the two bindings.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "4906e1f47a074baea9e17c42abc3d19b",
			}),
		},
	},
});
