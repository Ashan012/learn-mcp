import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";

export type Caller = {
  userId: string;
  orgId: string;
  role: string;
};

/**
 * Resolves who is calling from the verified token, then re-checks the
 * membership in D1 on every request. The token's org claim says which company
 * the connection was made for; the membership row says whether that is still
 * true and what role the person holds now.
 */
export async function callerFrom(authInfo: AuthInfo | undefined): Promise<Caller | null> {
  const claims = authInfo?.extra ?? {};
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

  if (!userId || !orgId) return null;

  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1',
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  return membership ? { userId, orgId, role: membership.role } : null;
}
