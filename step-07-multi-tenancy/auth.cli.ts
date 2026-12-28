// Loaded only by Better Auth's CLI (`npx auth generate`). The Worker never
// imports this file: its database is the D1 binding, created per request.
// The CLI is given the adapter and dialect on the command line instead.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authPlugins } from "./src/auth-plugins";

export const auth = betterAuth({
  baseURL: "http://localhost:8787",
  secret: "cli-only-secret-not-used-at-runtime-000000",
  database: new DatabaseSync(":memory:"),
  emailAndPassword: { enabled: true },
  plugins: authPlugins({
    resource: "http://localhost:8787/mcp",
    db: {} as D1Database,
  }),
});
