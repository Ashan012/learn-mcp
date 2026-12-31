import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";

const auth = createAuth({
  AUTH_DB: env.AUTH_DB,
  BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-for-hmac-0000",
  BETTER_AUTH_URL: "https://example.com",
});

describe("first sign-up", () => {
  it("creates a personal company and makes its creator an admin", async () => {
    const email = `founder-${crypto.randomUUID()}@example.com`;

    await auth.api.signUpEmail({
      body: { email, password: "correct-horse-battery-staple", name: "Founder" },
    });

    const user = await env.AUTH_DB.prepare('SELECT id FROM "user" WHERE email = ?')
      .bind(email)
      .first<{ id: string }>();
    expect(user?.id).toBeTruthy();

    const membership = await env.AUTH_DB.prepare(
      "SELECT organizationId, role FROM member WHERE userId = ?",
    )
      .bind(user!.id)
      .first<{ organizationId: string; role: string }>();

    expect(membership?.role).toBe("admin");

    const company = await env.AUTH_DB.prepare(
      "SELECT name FROM organization WHERE id = ?",
    )
      .bind(membership!.organizationId)
      .first<{ name: string }>();

    expect(company?.name).toBe("Founder's company");
  });
});
