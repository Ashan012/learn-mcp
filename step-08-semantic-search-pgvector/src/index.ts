import type { AuthInfo } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResourceUrl } from "./auth";
import { activeOrganizationIdOf, listMemberships } from "./company";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import { createServer } from "./server";

// Created once when the Worker starts. It holds no request data: every call
// runs the factory to build a fresh McpServer for that request only, with the
// identity the Worker's auth check put in `authInfo`.
const handler = createMcpHandler((ctx) => createServer(ctx.authInfo), {
  route: "/mcp",
});

const LANDING_PAGE = `learn-mcp-step-08: Stockroom's sales MCP server.

Sign in happens during the connector's OAuth flow. The MCP endpoint needs a
Bearer token; without one it answers 401 with discovery metadata.

Tools: describe_schema, answer_business_question, compare_designs,
list_orders, get_sales_summary, create_order, list_my_companies,
get_company_settings, update_company_settings, list_company_members,
invite_member, remove_member, search_sales_policy, find_products,
add_policy_document.

This is an MCP server, not a website. Point an MCP client at the endpoint below:
  POST /mcp  (Streamable HTTP)
`;

/** Shapes the verified token's claims into the information tool factories get. */
function authInfoFrom(
  request: Request,
  claims: Record<string, unknown>,
  resource: string,
): AuthInfo {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const scopeClaim = typeof claims.scope === "string" ? claims.scope : "";

  return {
    token,
    clientId:
      typeof claims.azp === "string"
        ? claims.azp
        : typeof claims.client_id === "string"
          ? claims.client_id
          : "",
    scopes: scopeClaim.split(" ").filter(Boolean),
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: claims,
  };
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Static pages and unknown paths never touch auth. Building Better Auth
    // starts its database setup in the background, and a request that returns
    // without awaiting it can leave that setup pending for the isolate's life.
    if (pathname === "/sign-in") return signInPage();
    if (pathname === "/select-company") return selectCompanyPage();
    if (pathname === "/consent") return consentPage();

    if (pathname === "/") {
      return new Response(LANDING_PAGE, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const needsAuth =
      pathname === "/mcp" ||
      pathname === "/select-company/memberships" ||
      pathname === "/api/auth" ||
      pathname.startsWith("/api/auth/") ||
      pathname.startsWith("/.well-known/");

    if (!needsAuth) {
      return new Response("Not found. The MCP endpoint is /mcp.\n", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const auth = createAuth(env);
    const resource = mcpResourceUrl(env);

    if (pathname === "/mcp") {
      // Every call is checked here: signature, issuer, audience and expiry.
      // A request without a usable token gets the 401 that starts sign-in.
      return requireMcpAuth(
        auth,
        (req, claims) =>
          handler.fetch(req, { authInfo: authInfoFrom(req, claims, resource) }),
        { resource },
      )(request);
    }

    if (pathname === "/select-company/memberships") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return new Response(JSON.stringify({ error: "Not signed in." }), {
          status: 401,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      const memberships = await listMemberships(env.AUTH_DB, session.user.id);
      return new Response(
        JSON.stringify({
          email: session.user.email,
          memberships,
          activeOrganizationId: activeOrganizationIdOf(session.session) ?? null,
        }),
        {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    }

    // Better Auth serves sign-in, the OAuth endpoints and the discovery
    // documents. MCP clients look for the discovery documents at the root,
    // so those paths come here too.
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
