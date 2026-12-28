import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		// The installed workerd binary's newest supported date; bump it when cf
		// ships a newer runtime.
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// Better Auth's own database: users, sessions and OAuth client records.
			// Create it with `npx cf d1 create learn-mcp-step-07-auth` and paste
			// its id here.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-07-auth",
				id: "1a315729-e32f-4729-a3d1-19494ae4453f",
			}),
			// Per-company settings cache. Every key starts with org:<orgId>:
			// (src/tenant.ts). Create it with
			// `npx cf kv namespace create learn-mcp-step-07-settings` and paste
			// its id here.
			SETTINGS_KV: bindings.kv({
				id: "7eb1ff08f5ca41f088e0b4b6ae1b8cd0",
			}),
			// Set with `cf workers secrets update`; local values live in .dev.vars.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// The Worker reaches Neon only through Hyperdrive, as the
			// least-privilege app_connector role. The owner connection string
			// (DATABASE_URL in .dev.vars) is for migrations, the seed script and
			// tests, and is never bound to the deployed Worker.
			//
			// HYPERDRIVE: the shared database (the step-07 Neon branch), with
			// query caching disabled. Shared-tier companies live here under
			// row-level security.
			HYPERDRIVE: bindings.hyperdrive({
				id: "96cba9580fd140078ced4f7f870ccae8",
			}),
			// HYPERDRIVE_ENTERPRISE: the dedicated database for the enterprise
			// tier, also with query caching disabled. Only the tenant router
			// (src/db.ts) picks between the two bindings.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "69b25d82cd5d47728cf5c2a9cda45a77",
			}),
		},
	},
});
