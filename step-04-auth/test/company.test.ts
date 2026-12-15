import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { listMemberships, orgClaimsFor } from "../src/company";
import { authFor, callTool, seedMembership } from "./support";

const ORIGIN = env.BETTER_AUTH_URL.replace(/\/+$/, "");

async function workerPost(
  path: string,
  body: unknown,
  cookie?: string,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

async function signUp(email: string, name: string): Promise<Response> {
  return workerPost("/api/auth/sign-up/email", {
    email,
    password: "correct-horse-battery-staple",
    name,
  });
}

describe("company in the verified token", () => {
  it("carries the chosen company, not the user's first membership", async () => {
    const userId = "user-two-companies";
    const orgA = "org-alpha";
    const orgB = "org-beta";
    await seedMembership(userId, orgA, "admin");
    await seedMembership(userId, orgB, "member");

    expect(await orgClaimsFor(env.AUTH_DB, userId, orgB)).toEqual({ org_id: orgB });
    expect(await orgClaimsFor(env.AUTH_DB, userId, orgA)).toEqual({ org_id: orgA });
    expect(await orgClaimsFor(env.AUTH_DB, userId, undefined)).toEqual({});
    expect(await orgClaimsFor(env.AUTH_DB, userId, "org-not-a-member")).toEqual({});
  });

  it("lists only a user's own companies with their role", async () => {
    const userId = "user-list-memberships";
    await seedMembership(userId, "org-list-a", "admin");
    await seedMembership(userId, "org-list-b", "member");

    const memberships = await listMemberships(env.AUTH_DB, userId);
    const roles = Object.fromEntries(
      memberships.map((membership) => [membership.organizationId, membership.role]),
    );

    expect(roles).toEqual({ "org-list-a": "admin", "org-list-b": "member" });
  });

  it("keeps one user's notes apart across two companies", async () => {
    const userId = "user-multi-org-notes";
    const orgA = "org-notes-a";
    const orgB = "org-notes-b";
    await seedMembership(userId, orgA, "admin");
    await seedMembership(userId, orgB, "member");

    const created = await callTool(authFor(userId, orgA), 1, "create_note", {
      text: "Alpha pricing discussion.",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = created.result?.structuredContent?.id as string;

    const readInB = await callTool(authFor(userId, orgB), 2, "get_note", { id });
    expect(readInB.result?.isError).toBe(true);

    const listInB = await callTool(authFor(userId, orgB), 3, "list_notes", { limit: 50 });
    expect(JSON.stringify(listInB.result?.structuredContent)).not.toContain("Alpha pricing");
  });
});

describe("the select-company page", () => {
  it("serves the picker and lists only the signed-in user's companies", async () => {
    const page = await exports.default.fetch(`${ORIGIN}/select-company`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Choose a company");

    const anonymous = await exports.default.fetch(
      `${ORIGIN}/select-company/memberships`,
    );
    expect(anonymous.status).toBe(401);

    const email = `chooser-${crypto.randomUUID()}@example.com`;
    const signup = await signUp(email, "Chooser");
    expect(signup.ok).toBe(true);

    const response = await exports.default.fetch(
      `${ORIGIN}/select-company/memberships`,
      { headers: { cookie: cookieFrom(signup) } },
    );
    expect(response.status).toBe(200);

    const data = (await response.json()) as {
      memberships: Array<{ organizationId: string; name: string; role: string }>;
    };
    expect(data.memberships).toHaveLength(1);
    expect(data.memberships[0]?.name).toBe("Chooser's company");
    expect(data.memberships[0]?.role).toBe("admin");
  });
});

describe("inviting company members", () => {
  it("lets an admin invite with either role and refuses a member", async () => {
    const admin = "user-invite-admin";
    const member = "user-invite-member";
    const org = "org-invite";
    await seedMembership(admin, org, "admin");
    await seedMembership(member, org, "member");

    const asMember = await callTool(authFor(admin, org), 1, "invite_company_member", {
      email: "New.Person@Example.com",
      role: "member",
    });
    expect(asMember.result?.isError).toBeFalsy();
    expect(asMember.result?.structuredContent).toMatchObject({
      email: "new.person@example.com",
      role: "member",
    });

    const asAdmin = await callTool(authFor(admin, org), 2, "invite_company_member", {
      email: "second.admin@example.com",
      role: "admin",
    });
    expect(asAdmin.result?.isError).toBeFalsy();
    expect(asAdmin.result?.structuredContent).toMatchObject({ role: "admin" });

    const forbidden = await callTool(authFor(member, org), 3, "invite_company_member", {
      email: "blocked@example.com",
    });
    expect(forbidden.result?.isError).toBe(true);
    expect(forbidden.result?.content?.[0]?.text).toContain("Only a company admin");

    const stored = await env.AUTH_DB.prepare(
      "SELECT organizationId, role, status FROM invitation WHERE email = ?",
    )
      .bind("new.person@example.com")
      .first<{ organizationId: string; role: string; status: string }>();
    expect(stored).toEqual({ organizationId: org, role: "member", status: "pending" });
  });

  it("accepts an invite only for the invited email and gives the invited role", async () => {
    const admin = "user-accept-admin";
    const org = "org-accept";
    await seedMembership(admin, org, "admin");

    const suffix = crypto.randomUUID();
    const inviteeEmail = `invitee-${suffix}@example.com`;
    const wrongEmail = `wrong-${suffix}@example.com`;

    const invite = await callTool(authFor(admin, org), 1, "invite_company_member", {
      email: inviteeEmail,
      role: "member",
    });
    const invitationId = invite.result?.structuredContent?.invitationId as string;

    const wrongSignup = await signUp(wrongEmail, "Wrong Person");
    expect(wrongSignup.ok).toBe(true);
    const wrongAccept = await workerPost(
      "/api/auth/organization/accept-invitation",
      { invitationId },
      cookieFrom(wrongSignup),
    );
    expect(wrongAccept.ok).toBe(false);

    const signup = await signUp(inviteeEmail, "Invitee");
    expect(signup.ok).toBe(true);
    const accept = await workerPost(
      "/api/auth/organization/accept-invitation",
      { invitationId },
      cookieFrom(signup),
    );
    expect(accept.ok).toBe(true);

    const user = await env.AUTH_DB.prepare('SELECT id FROM "user" WHERE email = ?')
      .bind(inviteeEmail)
      .first<{ id: string }>();
    expect(user?.id).toBeTruthy();

    const membership = await env.AUTH_DB.prepare(
      "SELECT role FROM member WHERE userId = ? AND organizationId = ?",
    )
      .bind(user!.id, org)
      .first<{ role: string }>();
    expect(membership?.role).toBe("member");

    const memberDenied = await callTool(
      authFor(user!.id, org),
      2,
      "list_company_members",
    );
    expect(memberDenied.result?.isError).toBe(true);

    const memberInviteDenied = await callTool(
      authFor(user!.id, org),
      3,
      "invite_company_member",
      { email: `another-${suffix}@example.com`, role: "admin" },
    );
    expect(memberInviteDenied.result?.isError).toBe(true);
    expect(memberInviteDenied.result?.content?.[0]?.text).toContain("Only a company admin");
  });
});
