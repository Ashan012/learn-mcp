export type Membership = {
  organizationId: string;
  name: string;
  role: string;
};

/** The role a user currently holds in one company, or null if not a member. */
export async function membershipRole(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      "SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1",
    )
    .bind(userId, organizationId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/**
 * The org claim for a token issued for this consent reference. The reference
 * is the company the user chose when connecting, so the claim follows that
 * choice and only earns a claim while the membership still exists.
 */
export async function orgClaimsFor(
  db: D1Database,
  userId: string | undefined,
  referenceId: string | undefined,
): Promise<{ org_id?: string }> {
  if (!userId || !referenceId) return {};
  const role = await membershipRole(db, userId, referenceId);
  return role ? { org_id: referenceId } : {};
}

export function activeOrganizationIdOf(session: unknown): string | undefined {
  if (!session || typeof session !== "object") return undefined;
  const value = (session as { activeOrganizationId?: unknown }).activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export async function listMemberships(
  db: D1Database,
  userId: string,
): Promise<Membership[]> {
  const rows = await db
    .prepare(
      `SELECT m.organizationId AS organizationId, o.name AS name, m.role AS role
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ?
       ORDER BY o.name`,
    )
    .bind(userId)
    .all<Membership>();
  return rows.results;
}
