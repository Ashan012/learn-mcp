import { describe, expect, it } from "vitest";
import {
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/tenant";

const ctx: TenantContext = {
  userId: "user-1",
  orgId: "org-acme",
  role: "admin",
  tier: "shared",
};

describe("tenant-scoped helpers", () => {
  it("builds KV keys that start with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org-acme:settings");
    expect(tenantKey(ctx, "cache", "rates", "user-1")).toBe(
      "org:org-acme:cache:rates:user-1",
    );
  });

  it("gives two companies different keys for the same name", () => {
    const other: TenantContext = { ...ctx, orgId: "org-beta" };
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(other, "settings"));
  });

  it("names a Durable Object from the verified company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org-acme:user:user-1");
    const otherUser: TenantContext = { ...ctx, userId: "user-2" };
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(otherUser));
    const otherCompany: TenantContext = { ...ctx, orgId: "org-beta" };
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(otherCompany));
  });

  it("carries the company, user and request id in a tenant envelope", () => {
    expect(tenantEnvelope(ctx, "req-42")).toEqual({
      orgId: "org-acme",
      userId: "user-1",
      requestId: "req-42",
    });
  });
});
