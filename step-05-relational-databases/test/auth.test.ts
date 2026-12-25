import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { authFor, callTool, seedMembership } from "./support";

const ADMIN = { userId: "user-admin", orgId: "org-admin" };
const MEMBER = { userId: "user-member", orgId: "org-admin" };
const OUTSIDER = { userId: "user-outsider", orgId: "org-outsider" };

beforeAll(async () => {
  await seedMembership(ADMIN.userId, ADMIN.orgId, "admin");
  await seedMembership(MEMBER.userId, MEMBER.orgId, "member");
  await seedMembership(OUTSIDER.userId, OUTSIDER.orgId, "admin");
});

describe("the protected MCP endpoint", () => {
  it("answers 401 with protected-resource discovery when no token is sent", async () => {
    const response = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(response.status).toBe(401);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("oauth-protected-resource");
  });

  it("serves the protected-resource metadata discovery document", async () => {
    const response = await exports.default.fetch(
      "https://example.com/.well-known/oauth-protected-resource",
    );

    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { authorization_servers?: string[] };
    expect(Array.isArray(metadata.authorization_servers)).toBe(true);
  });
});

describe("the admin-only company tool", () => {
  it("refuses a member with a 403-style error", async () => {
    const reply = await callTool(
      authFor(MEMBER.userId, MEMBER.orgId),
      1,
      "list_company_members",
    );

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("Only a company admin");
  });

  it("returns the caller's own company members to its admin", async () => {
    const reply = await callTool(
      authFor(ADMIN.userId, ADMIN.orgId),
      2,
      "list_company_members",
    );

    expect(reply.result?.isError).toBeFalsy();
    const members = reply.result?.structuredContent?.members as Array<{
      email: string;
      role: string;
    }>;

    const emails = members.map((member) => member.email);
    expect(emails).toContain(`${ADMIN.userId}@example.com`);
    expect(emails).toContain(`${MEMBER.userId}@example.com`);
    // The other company's admin is a stranger here.
    expect(emails).not.toContain(`${OUTSIDER.userId}@example.com`);
  });

  it("refuses a token whose user has been removed from the company", async () => {
    const removed = { userId: "user-removed", orgId: "org-removed" };

    const reply = await callTool(
      authFor(removed.userId, removed.orgId),
      3,
      "list_company_members",
    );

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("no longer a member");
  });
});
