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
			// Neon Postgres connection string for the step-06 branch.
			DATABASE_URL: bindings.secret(),
		},
	},
});
