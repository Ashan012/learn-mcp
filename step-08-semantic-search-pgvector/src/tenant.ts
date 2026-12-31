import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { tenantTier } from "./db";

export type TenantTier = "shared" | "enterprise";

/**
 * The company, user, role and tier resolved once per request from the verified
 * token. Tool input never names any of them (book lesson 18.10).
 */
export type TenantContext = {
  userId: string;
  orgId: string;
  role: string;
  tier: TenantTier;
};

/**
 * Resolves who is calling from the verified token, then re-checks the
 * membership in D1 on every request. The token's org claim says which company
 * the connection was made for; the membership row says whether that is still
 * true and what role the person holds now (book lesson 18.14). The tier comes
 * from the tenants table. A removed member or demoted admin loses access on
 * the very next call, whatever their token still says.
 */
export async function callerFrom(authInfo: AuthInfo | undefined): Promise<TenantContext | null> {
  const claims = authInfo?.extra ?? {};
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

  if (!userId || !orgId) return null;

  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1',
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!membership) return null;

  const tier = await tenantTier(orgId);
  return { userId, orgId, role: membership.role, tier };
}

/**
 * A KV key that starts with the company, so two companies can never share an
 * entry (book lesson 18.12). Every KV key in the server is built with this.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * A Durable Object name scoped to one person in one company. Every later step
 * that names an object uses this, never tool input.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries so the
 * handler knows which company it acts for. The handler re-checks the user's
 * membership and role before any consequential action, because the person may
 * have left since the work began.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function tenantEnvelope(ctx: TenantContext, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}
