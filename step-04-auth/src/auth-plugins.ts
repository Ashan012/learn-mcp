import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./oauth-network";

type PluginOptions = {
  /** Canonical MCP resource URL, such as https://example.workers.dev/mcp. */
  resource: string;
  /** D1 binding. The access token's org claim comes from the caller's membership. */
  db: D1Database;
};

export function authPlugins({ resource, db }: PluginOptions) {
  return [
    // mcp() signs its access tokens with the JWT plugin, so jwt() is required.
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource,
      scopes: ["openid", "profile", "email", "offline_access"],
      // The company travels inside the verified token, so a tool can never be
      // asked by the model to act for a different company.
      customAccessTokenClaims: async ({ user }) => {
        if (!user?.id) return {};

        const membership = await db
          .prepare(
            'SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1',
          )
          .bind(user.id)
          .first<{ organizationId: string }>();

        return membership ? { org_id: membership.organizationId } : {};
      },
    }),
    // Every user starts in a personal company. The creator is its admin, so
    // the admin-only tool has something to demonstrate on day one.
    organization({ creatorRole: "admin" }),
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ];
}
