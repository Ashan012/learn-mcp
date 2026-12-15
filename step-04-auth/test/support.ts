import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createServer } from "../src/server";

/**
 * Builds the same handler the Worker builds, so tests exercise the real tool
 * and resource paths. Only the OAuth token check is bypassed: each test says
 * which verified token and membership it wants.
 */
export const handler = createMcpHandler((ctx) => createServer(handler.notify, ctx.authInfo), {
  route: "/mcp",
});

export const MCP_ENDPOINT = "https://example.com/mcp";

export function authFor(userId: string, orgId: string): AuthInfo {
  return {
    token: "test-token",
    clientId: "test-client",
    scopes: [],
    resource: new URL(MCP_ENDPOINT),
    extra: { sub: userId, org_id: orgId },
  };
}

/** Seeds the auth tables a request needs: a user, a company and a role. */
export async function seedMembership(
  userId: string,
  orgId: string,
  role: "admin" | "member",
): Promise<void> {
  const now = new Date().toISOString();

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(userId, `User ${userId}`, `${userId}@example.com`, now, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`,
    ).bind(orgId, `Company ${orgId}`, `slug-${orgId}`, now),
    env.AUTH_DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(`member-${userId}-${orgId}`, orgId, userId, role, now),
  ]);
}

export type McpReply = {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  } & Record<string, unknown>;
  error?: { code: number; message: string };
};

export async function rpc(
  authInfo: AuthInfo,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<McpReply> {
  const response = await handler.fetch(
    new Request(MCP_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    { authInfo },
  );

  expectStatus200(response.status);
  return parseJsonRpc(await response.text());
}

export async function callTool(
  authInfo: AuthInfo,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<McpReply> {
  return rpc(authInfo, id, "tools/call", { name, arguments: args });
}

function expectStatus200(status: number): void {
  if (status !== 200) {
    throw new Error(`Expected HTTP 200, got ${status}.`);
  }
}

function parseJsonRpc(body: string): McpReply {
  const trimmed = body.trim();

  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as McpReply;
  }

  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (data.startsWith("{")) {
      return JSON.parse(data) as McpReply;
    }
  }

  throw new Error(`No JSON-RPC payload in response: ${trimmed.slice(0, 200)}`);
}
