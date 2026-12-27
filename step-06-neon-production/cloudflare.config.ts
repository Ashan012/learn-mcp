import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// Better Auth's own database: users, sessions and OAuth client records.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "bde01a06-5daf-4e5e-8121-fe4c1db8f376",
			}),
			// Set with `cf workers secrets update`; local values live in .dev.vars.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// The Worker reaches Neon only through HYPERDRIVE, as the
			// least-privilege app_connector role. The owner connection string
			// (DATABASE_URL in .dev.vars) is for migrations, the seed script and
			// tests, and is never bound to the deployed Worker.
			// Hyperdrive in front of the step-06 production branch, with query
			// caching disabled. Locally, cf and the tests read the dev-branch
			// connector connection string from
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.
			HYPERDRIVE: bindings.hyperdrive({
				id: "9c071b037d014b78bafba54b034d57eb",
			}),
		},
	},
});
