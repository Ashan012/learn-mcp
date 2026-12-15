import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { jwt, organization } from "better-auth/plugins";
import {
  activeOrganizationIdOf,
  membershipRole,
  orgClaimsFor,
} from "./company";
import { fetchClientMetadataResource } from "./oauth-network";

type PluginOptions = {
  /** Canonical MCP resource URL, such as https://example.workers.dev/mcp. */
  resource: string;
  /** D1 binding. The access token's org claim comes from the chosen company. */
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
      // Every connection asks the user to pick a company before consenting.
      postLogin: {
        page: "/select-company",
        // A fresh connection always shows the picker. After the picker sends
        // the user back, continue only when the chosen company is still a
        // current membership.
        shouldRedirect: async ({ user, session, isContinuation }) => {
          if (!isContinuation) return true;
          const orgId = activeOrganizationIdOf(session);
          if (!orgId) return true;
          return (await membershipRole(db, user.id, orgId)) === null;
        },
        // The chosen company becomes the consent's reference, so consent is
        // per company and the token can carry exactly that company.
        consentReferenceId: async ({ user, session }) => {
          const orgId = activeOrganizationIdOf(session);
          if (!orgId) {
            throw new Error("Choose a company before connecting.");
          }
          if (!(await membershipRole(db, user.id, orgId))) {
            throw new Error("You are no longer a member of the chosen company.");
          }
          return orgId;
        },
      },
      // The company travels inside the verified token, so a tool can never be
      // asked by the model to act for a different company.
      customAccessTokenClaims: async ({ user, referenceId }) =>
        orgClaimsFor(db, user?.id, referenceId),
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
