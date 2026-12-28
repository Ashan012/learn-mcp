import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext, TenantTier } from "./tenant";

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

/**
 * The tenant router: the one place that turns a company's tier into the right
 * database connection. Shared-tier companies use the shared Hyperdrive config
 * with row-level security; an enterprise company uses its own Hyperdrive
 * config pointing at its own Neon database. Tool code never knows which tier
 * it is using.
 */
function connectionStringFor(ctx: Pick<TenantContext, "tier">): string {
  if (ctx.tier === "enterprise") {
    if (!env.HYPERDRIVE_ENTERPRISE) {
      throw new Error("The enterprise Hyperdrive binding is not configured.");
    }
    return env.HYPERDRIVE_ENTERPRISE.connectionString;
  }
  return env.HYPERDRIVE.connectionString;
}

/**
 * Opens a short-lived client for one request through Cloudflare Hyperdrive.
 * Hyperdrive pools the connections to Neon, so opening a client per request
 * is cheap.
 *
 * The error listener is required: without it, a dropped connection emits an
 * `error` event that crashes the worker as an unhandled error instead of
 * being logged.
 */
async function withConnectionString<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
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
 * Reads which isolation tier a company uses from the tenant directory in the
 * shared database. A company with no row there is on the shared tier. The
 * tenants table holds routing data only, never a company's business rows, so
 * it has no row-level security.
 */
export async function tenantTier(orgId: string): Promise<TenantTier> {
  return withConnectionString(env.HYPERDRIVE.connectionString, async (client) => {
    const result = await client.query<{ tier: TenantTier }>(
      "SELECT tier FROM public.tenants WHERE org_id = $1",
      [orgId],
    );
    return result.rows[0]?.tier ?? "shared";
  });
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
 * that touches business tables must go through this helper. The tenant router
 * picks the shared or the enterprise database, so callers never choose.
 */
export async function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "tier">,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return withConnectionString(connectionStringFor(ctx), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}
