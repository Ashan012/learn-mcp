import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashEmbedding } from "../../src/test-embedder";
import { toVectorLiteral } from "../../src/vectors";
import { authFor, callTool, rpc, seedMembership, type McpReply } from "../support";

// The cross-tenant suite (book lesson 19.12). Two companies live in two
// different places:
//
//   company A: shared tier, in the shared database behind row-level security
//   company B: enterprise tier, in its own dedicated database
//
// Every test acts as one company and tries to reach the other's data, or acts
// as a removed or demoted member. Every attempt must fail. Each run uses its
// own org ids and cleans them up afterwards.

const RUN = crypto.randomUUID().slice(0, 8);
const ORG_A = `tenancy-${RUN}-shared`;
const ORG_B = `tenancy-${RUN}-dedicated`;

const ADMIN_A = `tenancy-${RUN}-admin-a`;
const MEMBER_A = `tenancy-${RUN}-member-a`;
const ADMIN_B = `tenancy-${RUN}-admin-b`;
// A second admin, because the demotion test turns ADMIN_B into a member for
// the rest of the file.
const ADMIN_B2 = `tenancy-${RUN}-admin-b2`;
const MEMBER_B = `tenancy-${RUN}-member-b`;

const A_NAME = `Alpha Buyer ${RUN}`;
const A_EMAIL = `alpha.${RUN}@example.pk`;
const A_PRODUCT = `Alpha Product ${RUN}`;
const B_NAME = `Bravo Buyer ${RUN}`;
const B_EMAIL = `bravo.${RUN}@example.pk`;
const B_PRODUCT = `Bravo Product ${RUN}`;

const asA = authFor(ADMIN_A, ORG_A);
const asB = authFor(ADMIN_B, ORG_B);
let nextId = 0;
const id = () => ++nextId;

let sharedOwner: Client;
let dedicatedOwner: Client;
let sharedConnector: Client;
let dedicatedConnector: Client;

function textOf(reply: McpReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

function expectNoLeak(reply: McpReply, label: string): void {
  const text = JSON.stringify(reply);
  for (const marker of [ORG_B, B_NAME, B_EMAIL, B_PRODUCT]) {
    expect(text, `${label} leaked "${marker}"`).not.toContain(marker);
  }
}

async function inTenant<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function seedOrg(
  client: Client,
  orgId: string,
  data: { name: string; email: string; product: string; orderId: number },
): Promise<void> {
  await inTenant(client, orgId, async () => {
    const customer = await client.query<{ customer_id: number }>(
      `INSERT INTO customers (org_id, name, email, city)
       VALUES ($1, $2, $3, 'Karachi') RETURNING customer_id`,
      [orgId, data.name, data.email],
    );
    const category = await client.query<{ category_id: number }>(
      `INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id`,
      [orgId, `Category ${RUN}`],
    );
    const description = `${data.name} product description for sale.`;
    const product = await client.query<{ product_id: number }>(
      `INSERT INTO products
         (org_id, name, list_price, category_id, description, description_embedding)
       VALUES ($1, $2, 2500, $3, $4, $5::vector) RETURNING product_id`,
      [
        orgId,
        data.product,
        category.rows[0]!.category_id,
        description,
        toVectorLiteral(hashEmbedding(description)),
      ],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       VALUES ($1, $2, DATE '2026-02-10', $3)`,
      [orgId, data.orderId, customer.rows[0]!.customer_id],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 3, 2500)`,
      [orgId, data.orderId, product.rows[0]!.product_id],
    );
    await client.query(
      `INSERT INTO company_settings (org_id, currency) VALUES ($1, 'PKR')
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );
    await client.query(
      `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
       VALUES ($1, 'tenancy-policy', $2, 'test-seed')`,
      [orgId, `${data.name} Policy`],
    );
    const policyText = `${data.name} tenancy rule about ${data.product}.`;
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, 'tenancy-policy', 1, $2, $3::vector)`,
      [orgId, policyText, toVectorLiteral(hashEmbedding(policyText))],
    );
  });
}

async function deleteOrg(client: Client, orgId: string): Promise<void> {
  await inTenant(client, orgId, async () => {
    for (const table of [
      "policy_passages",
      "policy_documents",
      "order_items",
      "orders",
      "products",
      "categories",
      "customers",
      "company_settings",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
  });
}

beforeAll(async () => {
  if (!env.ENTERPRISE_DATABASE_URL) {
    throw new Error(
      "ENTERPRISE_DATABASE_URL is not set. The cross-tenant suite needs the dedicated tenant database's owner connection string in .dev.vars.",
    );
  }

  sharedOwner = new Client({ connectionString: env.DATABASE_URL });
  sharedOwner.on("error", () => {});
  await sharedOwner.connect();

  dedicatedOwner = new Client({ connectionString: env.ENTERPRISE_DATABASE_URL });
  dedicatedOwner.on("error", () => {});
  await dedicatedOwner.connect();

  // Register company B as the enterprise tier and point the router at its
  // dedicated Hyperdrive binding. Company A has no row, so it is on the shared
  // tier by default.
  await sharedOwner.query(
    `INSERT INTO tenants (org_id, tier, database_binding)
     VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')
     ON CONFLICT (org_id) DO UPDATE
       SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
    [ORG_B],
  );

  await seedOrg(sharedOwner, ORG_A, {
    name: A_NAME,
    email: A_EMAIL,
    product: A_PRODUCT,
    orderId: 1,
  });
  await seedOrg(dedicatedOwner, ORG_B, {
    name: B_NAME,
    email: B_EMAIL,
    product: B_PRODUCT,
    orderId: 7,
  });

  await seedMembership(ADMIN_A, ORG_A, "admin");
  await seedMembership(MEMBER_A, ORG_A, "member");
  await seedMembership(ADMIN_B, ORG_B, "admin");
  await seedMembership(ADMIN_B2, ORG_B, "admin");
  await seedMembership(MEMBER_B, ORG_B, "member");

  sharedConnector = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  sharedConnector.on("error", () => {});
  await sharedConnector.connect();

  dedicatedConnector = new Client({
    connectionString: env.HYPERDRIVE_ENTERPRISE.connectionString,
  });
  dedicatedConnector.on("error", () => {});
  await dedicatedConnector.connect();
});

afterAll(async () => {
  await deleteOrg(sharedOwner, ORG_A).catch(() => {});
  await deleteOrg(dedicatedOwner, ORG_B).catch(() => {});
  await sharedOwner
    .query("DELETE FROM tenants WHERE org_id = $1", [ORG_B])
    .catch(() => {});
  await env.SETTINGS_KV.delete(`org:${ORG_A}:settings`).catch(() => {});
  await env.SETTINGS_KV.delete(`org:${ORG_B}:settings`).catch(() => {});
  await sharedConnector.end().catch(() => {});
  await dedicatedConnector.end().catch(() => {});
  await sharedOwner.end().catch(() => {});
  await dedicatedOwner.end().catch(() => {});
});

describe("the tenant router sends each company to its own database", () => {
  it("serves company A from the shared database and company B from the dedicated one", async () => {
    const ordersA = await callTool(asA, id(), "list_orders");
    expect(ordersA.result?.isError).toBeFalsy();
    expect(textOf(ordersA)).toContain(A_NAME);
    expectNoLeak(ordersA, "list_orders as A");

    const ordersB = await callTool(asB, id(), "list_orders");
    expect(ordersB.result?.isError).toBeFalsy();
    expect(textOf(ordersB)).toContain(B_NAME);
    expect(textOf(ordersB)).not.toContain(A_NAME);
  });

  it("writes a new order for company B into the dedicated database only", async () => {
    const created = await callTool(asB, id(), "create_order", {
      orderDate: "2026-02-12",
      customerEmail: B_EMAIL,
      items: [{ productName: B_PRODUCT, quantity: 1 }],
    });
    expect(created.result?.isError).toBeFalsy();

    const inDedicated = await inTenant(dedicatedOwner, ORG_B, () =>
      dedicatedOwner.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [ORG_B],
      ),
    );
    expect(inDedicated.rows[0]?.count).toBe(2);

    const inShared = await inTenant(sharedOwner, ORG_B, () =>
      sharedOwner.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [ORG_B],
      ),
    );
    expect(inShared.rows[0]?.count).toBe(0);
  });
});

describe("company A tries to reach company B's data", () => {
  it("cannot see company B's orders by guessing its order id or filtering for it", async () => {
    // B's first order is #7. Even with B's org id in the WHERE clause, the
    // shared connector sees nothing for B.
    const guessed = await inTenant(sharedConnector, ORG_A, () =>
      sharedConnector.query("SELECT * FROM orders WHERE order_id = $1", [7]),
    );
    expect(guessed.rows).toHaveLength(0);

    const byOrg = await inTenant(sharedConnector, ORG_A, () =>
      sharedConnector.query("SELECT * FROM orders WHERE org_id = $1", [ORG_B]),
    );
    expect(byOrg.rows).toHaveLength(0);

    const viaTool = await callTool(asA, id(), "answer_business_question", {
      question: "best_customers",
    });
    expect(viaTool.result?.isError).toBeFalsy();
    expectNoLeak(viaTool, "answer_business_question as A");

    const toolByOrg = await callTool(asA, id(), "list_orders", {
      customer: B_NAME,
    });
    expect(textOf(toolByOrg)).not.toContain(B_NAME);
    expectNoLeak(toolByOrg, "list_orders filtered for B");
  });

  it("is blocked by row-level security even with the WHERE clause removed", async () => {
    const orgs = await inTenant(sharedConnector, ORG_A, () =>
      sharedConnector.query<{ org_id: string }>(
        "SELECT DISTINCT org_id FROM orders ORDER BY org_id",
      ),
    );
    expect(orgs.rows.map((row) => row.org_id)).toEqual([ORG_A]);

    const allRows = await inTenant(sharedConnector, ORG_A, () =>
      sharedConnector.query<{ org_id: string }>("SELECT org_id FROM company_settings"),
    );
    expect(allRows.rows.map((row) => row.org_id)).toEqual([ORG_A]);
  });

  it("cannot move A's rows to B or write a row for B through the connector", async () => {
    await expect(
      inTenant(sharedConnector, ORG_A, () =>
        sharedConnector.query("UPDATE orders SET org_id = $1 WHERE org_id = $2", [
          ORG_B,
          ORG_A,
        ]),
      ),
    ).rejects.toThrow(/row-level security/i);

    await expect(
      inTenant(sharedConnector, ORG_A, () =>
        sharedConnector.query(
          "INSERT INTO company_settings (org_id, currency) VALUES ($1, 'USD')",
          [ORG_B],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("keeps the dedicated database under the same forced row-level security", async () => {
    const withoutTenant = await dedicatedConnector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM orders",
    );
    expect(withoutTenant.rows[0]?.count).toBe(0);

    const asB = await inTenant(dedicatedConnector, ORG_B, () =>
      dedicatedConnector.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders"),
    );
    expect(asB.rows.map((row) => row.org_id)).toEqual([ORG_B]);

    const asA = await inTenant(dedicatedConnector, ORG_A, () =>
      dedicatedConnector.query("SELECT * FROM orders"),
    );
    expect(asA.rows).toHaveLength(0);
  });

  it("cannot switch to a company the user does not belong to", async () => {
    // A valid token for A may claim B only if someone minted one; membership
    // is re-checked, so it is refused.
    const forged = authFor(ADMIN_A, ORG_B);
    const reply = await callTool(forged, id(), "list_orders");
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("no longer a member");
    expectNoLeak(reply, "forged org claim");
  });

  it("has no tool that takes a company or user id as input", async () => {
    const reply = await rpc(asA, id(), "tools/list");
    const tools = (reply.result?.tools ?? []) as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema?.properties ?? {});
      for (const field of fields) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|tenant|company|user/i);
      }
    }

    const extra = await callTool(asA, id(), "list_orders", {
      org_id: ORG_B,
      orgId: ORG_B,
      userId: ADMIN_B,
    });
    expect(textOf(extra)).not.toContain(B_NAME);
    expectNoLeak(extra, "list_orders with an org_id argument");
  });

  it("exposes no resources or prompts that could cross companies", async () => {
    const resources = await rpc(asA, id(), "resources/list");
    expect(resources.result?.resources ?? []).toEqual([]);
    const prompts = await rpc(asA, id(), "prompts/list");
    expect(prompts.result?.prompts ?? []).toEqual([]);
  });
});

describe("per-company settings in KV and in each company's database", () => {
  it("caches settings under org:<orgId>:settings and never shares an entry", async () => {
    const updatedA = await callTool(asA, id(), "update_company_settings", {
      currency: "USD",
      salesThreshold: 50000,
    });
    expect(updatedA.result?.isError).toBeFalsy();
    expect(updatedA.result?.structuredContent).toMatchObject({ currency: "USD" });

    const settingsA = await callTool(asA, id(), "get_company_settings");
    expect(settingsA.result?.structuredContent).toMatchObject({
      currency: "USD",
      salesThreshold: 50000,
    });

    const settingsB = await callTool(asB, id(), "get_company_settings");
    expect(settingsB.result?.isError).toBeFalsy();
    expect(settingsB.result?.structuredContent).toMatchObject({
      currency: "PKR",
      salesThreshold: 0,
    });
    expectNoLeak(settingsB, "get_company_settings as B");

    const keysA = await env.SETTINGS_KV.get(`org:${ORG_A}:settings`, "json");
    const keysB = await env.SETTINGS_KV.get(`org:${ORG_B}:settings`, "json");
    expect(keysA).toMatchObject({ currency: "USD" });
    expect(keysB).toMatchObject({ currency: "PKR" });
  });

  it("stores B's settings in the dedicated database and A's in the shared one", async () => {
    const updatedB = await callTool(asB, id(), "update_company_settings", {
      currency: "EUR",
    });
    expect(updatedB.result?.isError).toBeFalsy();

    const bInDedicated = await inTenant(dedicatedOwner, ORG_B, () =>
      dedicatedOwner.query<{ currency: string }>(
        "SELECT currency FROM company_settings WHERE org_id = $1",
        [ORG_B],
      ),
    );
    expect(bInDedicated.rows[0]?.currency).toBe("EUR");

    const bInShared = await inTenant(sharedOwner, ORG_B, () =>
      sharedOwner.query("SELECT currency FROM company_settings WHERE org_id = $1", [
        ORG_B,
      ]),
    );
    expect(bInShared.rows).toHaveLength(0);
  });
});

describe("search by meaning stays inside each company and each tier", () => {
  it("never returns another company's passages, whichever tier the caller is on", async () => {
    // A is on the shared database and searches for B's words: it must never
    // get B's dedicated-database passage back.
    const aSearch = await callTool(asA, id(), "search_sales_policy", {
      question: `${B_NAME} tenancy rule`,
    });
    expect(aSearch.result?.isError).toBeFalsy();
    expectNoLeak(aSearch, "search_sales_policy as A");
    const aResult = aSearch.result?.structuredContent as unknown as {
      abstained: boolean;
      passages: Array<{ content: string }>;
    };
    expect(aResult.passages.every((passage) => passage.content.includes(A_NAME))).toBe(true);

    // B is on the dedicated database and searches for A's words: never A's.
    const bSearch = await callTool(asB, id(), "search_sales_policy", {
      question: `${A_NAME} tenancy rule`,
    });
    expect(bSearch.result?.isError).toBeFalsy();
    expect(textOf(bSearch)).not.toContain(A_NAME);
    const bResult = bSearch.result?.structuredContent as unknown as {
      abstained: boolean;
      passages: Array<{ content: string }>;
    };
    expect(bResult.passages.every((passage) => passage.content.includes(B_NAME))).toBe(true);

    // B finds its own passage, served from the dedicated database.
    const bOwn = await callTool(asB, id(), "search_sales_policy", {
      question: `${B_NAME} tenancy policy rule`,
    });
    expect(bOwn.result?.isError).toBeFalsy();
    expect(textOf(bOwn)).toContain(B_NAME);
  });

  it("keeps find_products inside the signed-in company and its database", async () => {
    const aProducts = await callTool(asA, id(), "find_products", {
      query: `${B_PRODUCT} product description`,
    });
    expect(aProducts.result?.isError).toBeFalsy();
    expectNoLeak(aProducts, "find_products as A");

    const bProducts = await callTool(asB, id(), "find_products", {
      query: `${B_PRODUCT} product description`,
    });
    expect(bProducts.result?.isError).toBeFalsy();
    expect(textOf(bProducts)).toContain(B_PRODUCT);
    expect(textOf(bProducts)).not.toContain(A_PRODUCT);
  });

  it("keeps a newly added document in A's database only", async () => {
    const added = await callTool(asA, id(), "add_policy_document", {
      documentId: "tenancy-added",
      title: "Added Tenancy Policy",
      content: "1. Added rules live only in company A's database.",
    });
    expect(added.result?.isError).toBeFalsy();

    const inShared = await inTenant(sharedOwner, ORG_A, () =>
      sharedOwner.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM policy_passages WHERE org_id = $1 AND document_id = 'tenancy-added'",
        [ORG_A],
      ),
    );
    expect(inShared.rows[0]?.count).toBe(1);

    const inDedicated = await inTenant(dedicatedOwner, ORG_B, () =>
      dedicatedOwner.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM policy_passages WHERE document_id = 'tenancy-added'",
      ),
    );
    expect(inDedicated.rows[0]?.count).toBe(0);
  });

  it("protects policy tables under forced row-level security on both databases", async () => {
    const withoutTenant = await dedicatedConnector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM policy_passages",
    );
    expect(withoutTenant.rows[0]?.count).toBe(0);

    const asAOnDedicated = await inTenant(dedicatedConnector, ORG_A, () =>
      dedicatedConnector.query("SELECT * FROM policy_passages"),
    );
    expect(asAOnDedicated.rows).toHaveLength(0);

    const asAOnShared = await inTenant(sharedConnector, ORG_A, () =>
      sharedConnector.query<{ org_id: string }>("SELECT DISTINCT org_id FROM policy_passages"),
    );
    expect(asAOnShared.rows.map((row) => row.org_id)).toEqual([ORG_A]);

    // B's passages live in the dedicated database only, never the shared one.
    const bInShared = await inTenant(sharedOwner, ORG_B, () =>
      sharedOwner.query("SELECT * FROM policy_passages WHERE org_id = $1", [ORG_B]),
    );
    expect(bInShared.rows).toHaveLength(0);
  });
});

describe("members lose access when their membership changes", () => {
  it("refuses a member's call after the admin removes them", async () => {
    const before = await callTool(authFor(MEMBER_A, ORG_A), id(), "list_orders");
    expect(before.result?.isError).toBeFalsy();

    const removed = await callTool(asA, id(), "remove_member", {
      email: `${MEMBER_A}@example.com`,
    });
    expect(removed.result?.isError).toBeFalsy();
    expect(removed.result?.structuredContent).toMatchObject({ removed: true });

    // The same token is still valid, but the membership row is gone.
    const after = await callTool(authFor(MEMBER_A, ORG_A), id(), "list_orders");
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("no longer a member");
  });

  it("refuses an admin tool on the next call after the admin is demoted", async () => {
    const before = await callTool(
      authFor(ADMIN_B, ORG_B),
      id(),
      "update_company_settings",
      { currency: "GBP" },
    );
    expect(before.result?.isError).toBeFalsy();

    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?",
    )
      .bind(ADMIN_B, ORG_B)
      .run();

    const after = await callTool(
      authFor(ADMIN_B, ORG_B),
      id(),
      "update_company_settings",
      { currency: "CAD" },
    );
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("Only a company admin");

    // A member can still read settings, but sees the value from before the
    // demotion, not the refused change.
    const read = await callTool(authFor(ADMIN_B, ORG_B), id(), "get_company_settings");
    expect(read.result?.structuredContent).toMatchObject({ currency: "GBP" });
  });

  it("removes a dedicated-tier member and refuses their next call", async () => {
    const removed = await callTool(authFor(ADMIN_B2, ORG_B), id(), "remove_member", {
      email: `${MEMBER_B}@example.com`,
    });
    expect(removed.result?.isError).toBeFalsy();

    const after = await callTool(authFor(MEMBER_B, ORG_B), id(), "list_orders");
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("no longer a member");
  });
});
