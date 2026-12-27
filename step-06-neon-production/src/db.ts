import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Caller } from "./tenant";

/**
 * Opens a short-lived client for one request through Cloudflare Hyperdrive.
 * Hyperdrive pools the connections to Neon, so opening a client per request
 * is cheap. Deployed, the HYPERDRIVE binding reaches the step-06 production
 * branch; locally (and in tests) its local connection string points at the
 * step-06-dev branch as the app_connector role.
 *
 * Tool code must use forTenant, never this function directly: row-level
 * security is forced on every business table, so a query run without a
 * company set sees no rows.
 *
 * The error listener is required: without it, a dropped connection emits an
 * `error` event that crashes the worker as an unhandled error instead of
 * being logged.
 */
/**
 * The only part of an error that is safe to log: its code (for example a
 * Postgres SQLSTATE like 23505), or its name when it has no code. Messages and
 * details can repeat row values, so never log or return them (book lesson
 * 19.10).
 */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  if (error instanceof Error && error.name) return error.name;
  return "unknown";
}

export async function withNeon<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", (error) => {
    console.error(`Neon client error (code ${errorCode(error)})`);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Runs one tool's database work in a single transaction with the caller's
 * company set for that transaction only. set_config(..., true) is local, so
 * the setting ends at COMMIT or ROLLBACK and never stays on the pooled
 * connection for the next request (book lesson 19.9). The company comes from
 * the verified token, never from tool input, and is passed as a parameter.
 *
 * Row-level security reads app.tenant_id, so every query inside fn sees only
 * this company's rows and can only write rows for this company. Every tool
 * that touches business tables must go through this helper.
 */
export async function forTenant<T>(
  caller: Caller,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withNeon(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [caller.orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}
