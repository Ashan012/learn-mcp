import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/questions";
import { hashEmbedding } from "../src/test-embedder";
import { toVectorLiteral } from "../src/vectors";
import { authFor, callTool, rpc, seedMembership, type McpReply } from "./support";

// The data matrix from book lesson 19.12: act as company A against every
// table and every tool, and find nothing that belongs to company B. It checks
// both halves: A never sees B's markers, and A does see its own canaries, so
// a query that runs without the company set (and so sees nothing under forced
// row-level security) fails too.
//
// The tables are discovered from Postgres's catalog by their org_id column,
// so a business table added later is covered without editing this list. The
// write probes try to insert and move rows for company B as company A, which
// is what catches a policy whose WITH CHECK no longer checks the company.

const RUN = crypto.randomUUID().slice(0, 8);
const ORG_A = `matrix-${RUN}-a`;
const ORG_B = `matrix-${RUN}-b`;
const USER_A = `matrix-user-${RUN}-a`;
const USER_B = `matrix-user-${RUN}-b`;

const A_NAME = `Alpha ${RUN}`;
const A_EMAIL = `alpha.${RUN}@example.pk`;
const A_CITY = `Lahore-${RUN}`;
const A_CATEGORY = `CatA ${RUN}`;
const A_PRODUCT = `ProductA ${RUN}`;
const A_PRICE = 1500;

const B_NAME = `Bravo ${RUN}`;
const B_EMAIL = `bravo.${RUN}@example.pk`;
const B_CITY = `Quetta-${RUN}`;
const B_CATEGORY = `CatB ${RUN}`;
const B_PRODUCT = `ProductB ${RUN}`;

// Any of these appearing in company A's replies or table reads means a leak.
const FORBIDDEN = [ORG_B, B_NAME, B_EMAIL, B_CITY, B_CATEGORY, B_PRODUCT];

const KNOWN_TABLES = [
  "public.categories",
  "public.company_settings",
  "public.customers",
  "public.order_items",
  "public.orders",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "staging.flat_sales",
];

// The tenant directory (0009_tenants.sql) carries org_id but holds routing
// data only: which tier and database binding each company uses. It is
// readable by the connector without a tenant set, because the router must read
// a company's tier before it can choose a database, and it has no row-level
// security by design. It is not a business table, so the per-company canary
// reads skip it; a test below checks it stays read-only for the connector.
const ROUTING_TABLES = new Set(["public.tenants"]);

type SeededIds = { customerId: number; categoryId: number; productId: number };
type OrgTable = { table_name: string; writable: boolean };
type WriteProbe = { insert: { sql: string; params: unknown[] }; move: { sql: string; params: unknown[] } };

let owner: Client;
let connector: Client;
let bIds: SeededIds;
let writeProbes: Record<string, WriteProbe>;
const asA = authFor(USER_A, ORG_A);
let nextId = 0;
const id = () => ++nextId;

function hasForbidden(value: unknown): string | null {
  const text = JSON.stringify(value);
  return FORBIDDEN.find((marker) => text.includes(marker)) ?? null;
}

function expectNoOtherCompany(reply: McpReply, label: string): void {
  const leaked = hasForbidden(reply);
  expect(leaked, `${label} leaked "${leaked}"`).toBeNull();
}

function textOf(reply: McpReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

async function asCompany<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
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

// Runs one write attempt as company A on the connector connection and always
// rolls back, so even a successful leak leaves no row behind.
async function attemptAsA<T>(
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  await connector.query("BEGIN");
  try {
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
    const value = await fn();
    await connector.query("ROLLBACK");
    return { ok: true, value };
  } catch (error) {
    await connector.query("ROLLBACK").catch(() => {});
    return { ok: false, error };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function seedOrg(
  orgId: string,
  data: {
    name: string;
    email: string;
    city: string;
    category: string;
    product: string;
    price: number;
    orders: Array<{ id: number; date: string; quantity: number }>;
  },
): Promise<SeededIds> {
  return asCompany(owner, orgId, async () => {
    // Every company has a settings row, so the matrix has a canary to read in
    // company_settings as well.
    await owner.query(
      `INSERT INTO company_settings (org_id, currency) VALUES ($1, 'PKR')
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );
    const customer = await owner.query<{ customer_id: number }>(
      `INSERT INTO customers (org_id, name, email, city)
       VALUES ($1, $2, $3, $4) RETURNING customer_id`,
      [orgId, data.name, data.email, data.city],
    );
    const category = await owner.query<{ category_id: number }>(
      `INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id`,
      [orgId, data.category],
    );

    const customerId = customer.rows[0]!.customer_id;
    const categoryId = category.rows[0]!.category_id;

    const description = `A product description of ${data.product} for ${data.category}.`;
    const product = await owner.query<{ product_id: number }>(
      `INSERT INTO products
         (org_id, name, list_price, category_id, description, description_embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector) RETURNING product_id`,
      [
        orgId,
        data.product,
        data.price,
        categoryId,
        description,
        toVectorLiteral(hashEmbedding(description)),
      ],
    );
    const productId = product.rows[0]!.product_id;

    await owner.query(
      `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
       VALUES ($1, 'matrix-policy', $2, $3), ($1, 'matrix-empty', $4, $3)`,
      [orgId, `${data.name} Policy`, `seed-${RUN}`, `${data.name} Empty Policy`],
    );
    const policyText = `${data.name} policy rule: every ${data.category} follows this rule.`;
    await owner.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, 'matrix-policy', 1, $2, $3::vector)`,
      [orgId, policyText, toVectorLiteral(hashEmbedding(policyText))],
    );

    for (const order of data.orders) {
      await owner.query(
        `INSERT INTO orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, $2, $3::date, $4)`,
        [orgId, order.id, order.date, customerId],
      );
      await owner.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5)`,
        [orgId, order.id, productId, order.quantity, data.price],
      );
      await owner.query(
        `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)
         VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10)`,
        [
          orgId,
          order.id,
          order.date,
          data.name,
          data.email,
          data.city,
          data.product,
          data.category,
          String(data.price),
          String(order.quantity),
        ],
      );
    }

    return { customerId, categoryId, productId };
  });
}

async function deleteOrg(orgId: string): Promise<void> {
  await asCompany(owner, orgId, async () => {
    for (const table of ["policy_passages", "policy_documents", "order_items", "orders", "products", "categories", "customers", "company_settings"]) {
      await owner.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await owner.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  });
}

beforeAll(async () => {
  owner = new Client({ connectionString: env.DATABASE_URL });
  owner.on("error", () => {});
  await owner.connect();

  await seedOrg(ORG_A, {
    name: A_NAME,
    email: A_EMAIL,
    city: A_CITY,
    category: A_CATEGORY,
    product: A_PRODUCT,
    price: A_PRICE,
    orders: [
      { id: 1, date: "2026-02-01", quantity: 2 },
      { id: 2, date: "2026-02-15", quantity: 3 },
    ],
  });
  bIds = await seedOrg(ORG_B, {
    name: B_NAME,
    email: B_EMAIL,
    city: B_CITY,
    category: B_CATEGORY,
    product: B_PRODUCT,
    price: 999,
    orders: [{ id: 1, date: "2026-02-05", quantity: 4 }],
  });

  writeProbes = {
    "public.customers": {
      insert: {
        sql: "INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Probe City')",
        params: [ORG_B, `Sneaky ${RUN}`, `sneaky.${RUN}@example.pk`],
      },
      move: {
        sql: "UPDATE public.customers SET org_id = $1 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.categories": {
      insert: {
        sql: "INSERT INTO public.categories (org_id, name) VALUES ($1, $2)",
        params: [ORG_B, `Sneaky ${RUN}`],
      },
      move: {
        sql: "UPDATE public.categories SET org_id = $1 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.products": {
      insert: {
        sql: "INSERT INTO public.products (org_id, name, list_price, category_id) VALUES ($1, $2, 10, $3)",
        params: [ORG_B, `Sneaky ${RUN}`, bIds.categoryId],
      },
      move: {
        sql: "UPDATE public.products SET org_id = $1 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.orders": {
      insert: {
        sql: "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 99, DATE '2026-02-03', $2)",
        params: [ORG_B, bIds.customerId],
      },
      move: {
        sql: "UPDATE public.orders SET org_id = $1, order_id = 999 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.order_items": {
      insert: {
        sql: "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 10)",
        params: [ORG_B, 1, bIds.productId],
      },
      move: {
        sql: "UPDATE public.order_items SET org_id = $1 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.company_settings": {
      insert: {
        sql: "INSERT INTO public.company_settings (org_id, currency) VALUES ($1, 'USD')",
        params: [ORG_B],
      },
      move: {
        sql: "UPDATE public.company_settings SET org_id = $1 WHERE org_id = $2",
        params: [ORG_B, ORG_A],
      },
    },
    "public.policy_documents": {
      insert: {
        sql: "INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, 'sneaky-doc', 'Sneaky')",
        params: [ORG_B],
      },
      move: {
        sql: "UPDATE public.policy_documents SET org_id = $1 WHERE org_id = $2 AND document_id = 'matrix-empty'",
        params: [ORG_B, ORG_A],
      },
    },
    "public.policy_passages": {
      insert: {
        sql: "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'matrix-policy', 99, 'Sneaky', $2::vector)",
        params: [ORG_B, toVectorLiteral(hashEmbedding("sneaky"))],
      },
      move: {
        sql: "UPDATE public.policy_passages SET org_id = $1, line = 999 WHERE org_id = $2 AND document_id = 'matrix-policy'",
        params: [ORG_B, ORG_A],
      },
    },
  };

  await seedMembership(USER_A, ORG_A, "admin");
  await seedMembership(USER_B, ORG_B, "member");

  connector = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  connector.on("error", () => {});
  await connector.connect();
});

afterAll(async () => {
  await deleteOrg(ORG_A).catch(() => {});
  await deleteOrg(ORG_B).catch(() => {});
  await connector.end().catch(() => {});
  await owner.end().catch(() => {});
});

describe("data matrix: every table, acted on as company A", () => {
  it("finds every business table reachable by the connector, including the known ones", async () => {
    const result = await owner.query<OrgTable>(
      `SELECT n.nspname || '.' || c.relname AS table_name,
              has_table_privilege('app_connector', c.oid, 'INSERT') AS writable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
         AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p')
         AND n.nspname IN ('public', 'staging')
         AND has_table_privilege('app_connector', c.oid, 'SELECT')
       ORDER BY 1`,
    );
    const names = result.rows
      .map((row) => row.table_name)
      .filter((name) => !ROUTING_TABLES.has(name));
    for (const table of KNOWN_TABLES) expect(names, table).toContain(table);
  });

  it("keeps the tenant routing directory read-only for the connector", async () => {
    const result = await owner.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      rls_enabled: boolean;
    }>(
      `SELECT has_table_privilege('app_connector', c.oid, 'SELECT') AS can_select,
              has_table_privilege('app_connector', c.oid, 'INSERT') AS can_insert,
              has_table_privilege('app_connector', c.oid, 'UPDATE') AS can_update,
              has_table_privilege('app_connector', c.oid, 'DELETE') AS can_delete,
              c.relrowsecurity AS rls_enabled
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'tenants'`,
    );
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.can_select).toBe(true);
    expect(row.can_insert).toBe(false);
    expect(row.can_update).toBe(false);
    expect(row.can_delete).toBe(false);
  });

  it("reads only company A's rows from every table, and sees its own canary in each", async () => {
    const tables = await owner.query<{ table_name: string }>(
      `SELECT n.nspname || '.' || c.relname AS table_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
         AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p')
         AND n.nspname IN ('public', 'staging')
         AND has_table_privilege('app_connector', c.oid, 'SELECT')
       ORDER BY 1`,
    );

    const businessTables = tables.rows.filter((row) => !ROUTING_TABLES.has(row.table_name));
    expect(businessTables.length).toBeGreaterThanOrEqual(KNOWN_TABLES.length);

    for (const { table_name: table } of businessTables) {
      const rows = await asCompany(connector, ORG_A, async () => {
        const result = await connector.query<Record<string, unknown>>(`SELECT * FROM ${table}`);
        return result.rows;
      });

      expect(rows.length, `${table} returned no rows for A`).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.org_id, `${table} row from another company`).toBe(ORG_A);
      }
      const leaked = hasForbidden(rows);
      expect(leaked, `${table} rows contained "${leaked}"`).toBeNull();
    }
  });

  it("lists every table the matrix probes for writes, so a new writable table cannot be skipped", async () => {
    const result = await owner.query<OrgTable>(
      `SELECT n.nspname || '.' || c.relname AS table_name,
              has_table_privilege('app_connector', c.oid, 'INSERT') AS writable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
         AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p')
         AND n.nspname IN ('public', 'staging')
         AND has_table_privilege('app_connector', c.oid, 'SELECT')
       ORDER BY 1`,
    );

    const writable = result.rows
      .filter((row) => row.writable && !ROUTING_TABLES.has(row.table_name))
      .map((row) => row.table_name);
    expect(writable.sort()).toEqual(Object.keys(writeProbes).sort());
  });

  it("refuses to insert a row for company B into every writable table", async () => {
    for (const [table, probe] of Object.entries(writeProbes)) {
      const attempt = await attemptAsA(() => connector.query(probe.insert.sql, probe.insert.params));
      expect(attempt.ok, `${table} accepted a row for company B`).toBe(false);
      if (!attempt.ok) {
        expect(errorMessage(attempt.error), table).toMatch(/row-level security/i);
      }
    }
  });

  it("refuses to move company A's rows to company B in every writable table", async () => {
    for (const [table, probe] of Object.entries(writeProbes)) {
      const attempt = await attemptAsA(() => connector.query(probe.move.sql, probe.move.params));
      expect(attempt.ok, `${table} let company A move its rows to company B`).toBe(false);
      if (!attempt.ok) {
        expect(errorMessage(attempt.error), table).toMatch(/row-level security/i);
      }
    }
  });

  it("cannot delete company B's rows from any writable table", async () => {
    for (const table of Object.keys(writeProbes)) {
      const attempt = await attemptAsA(() =>
        connector.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_B]),
      );
      expect(attempt.ok, `${table} delete threw`).toBe(true);
      if (attempt.ok) {
        expect(attempt.value.rowCount, `${table} deleted company B's rows`).toBe(0);
      }
    }
  });
});

describe("data matrix: every tool, called as company A", () => {
  it("covers every tool the server registers", async () => {
    const reply = await rpc(asA, id(), "tools/list");
    const tools = reply.result?.tools as Array<{ name: string }> | undefined;
    const registered = (tools ?? []).map((tool) => tool.name).sort();

    // Every registered tool is called somewhere in this file.
    expect(registered).toEqual([
      "add_policy_document",
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "search_sales_policy",
      "update_company_settings",
    ]);
  });

  it("list_orders pages through only company A's orders", async () => {
    const first = await callTool(asA, id(), "list_orders", { limit: 1 });
    expect(first.result?.isError).toBeFalsy();
    expectNoOtherCompany(first, "list_orders page 1");
    expect(textOf(first)).toContain(A_NAME);

    const page1 = first.result?.structuredContent as {
      orders: Array<{ order_id: number }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(page1.orders).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    const second = await callTool(asA, id(), "list_orders", {
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(second.result?.isError).toBeFalsy();
    expectNoOtherCompany(second, "list_orders page 2");
    expect(textOf(second)).toContain(A_NAME);

    const page2 = second.result?.structuredContent as {
      orders: Array<{ order_id: number }>;
      hasMore: boolean;
    };
    expect(page2.orders).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect([...page1.orders, ...page2.orders].map((order) => order.order_id)).toEqual([2, 1]);
  });

  // These tools open a fresh Neon connection per call, so a loop over all ten
  // questions needs a longer timeout than the default.
  it("list_orders filters reach only company A's rows", { timeout: 30_000 }, async () => {
    const own = await callTool(asA, id(), "list_orders", {
      from: "2026-02-01",
      to: "2026-02-10",
      customer: A_EMAIL,
      product: A_PRODUCT,
    });
    expect(own.result?.isError).toBeFalsy();
    expectNoOtherCompany(own, "list_orders own filters");
    expect(textOf(own)).toContain(A_NAME);
    const ownPage = own.result?.structuredContent as { orders: Array<{ order_id: number }> };
    expect(ownPage.orders.map((order) => order.order_id)).toEqual([1]);

    const bCustomer = await callTool(asA, id(), "list_orders", { customer: B_NAME });
    expect(bCustomer.result?.isError).toBeFalsy();
    expectNoOtherCompany(bCustomer, "list_orders by B's customer");
    expect(textOf(bCustomer)).toContain("No orders match");
    expect((bCustomer.result?.structuredContent as { orders: unknown[] }).orders).toHaveLength(0);

    const bEmail = await callTool(asA, id(), "list_orders", { customer: B_EMAIL });
    expectNoOtherCompany(bEmail, "list_orders by B's email");
    expect(textOf(bEmail)).toContain("No orders match");

    const bProduct = await callTool(asA, id(), "list_orders", { product: B_PRODUCT });
    expectNoOtherCompany(bProduct, "list_orders by B's product");
    expect(textOf(bProduct)).toContain("No orders match");
  });

  it("get_sales_summary totals only company A's sales", { timeout: 30_000 }, async () => {
    const expectations: Record<string, string> = {
      month: "2026-02",
      product: A_PRODUCT,
      customer: A_NAME,
    };
    for (const [groupBy, marker] of Object.entries(expectations)) {
      const reply = await callTool(asA, id(), "get_sales_summary", { groupBy, limit: 25 });
      expect(reply.result?.isError, groupBy).toBeFalsy();
      expectNoOtherCompany(reply, `get_sales_summary ${groupBy}`);
      const rows = reply.result?.structuredContent?.rows as Array<Record<string, unknown>>;
      expect(rows.length, groupBy).toBeGreaterThan(0);
      expect(JSON.stringify(rows), groupBy).toContain(marker);

      if (groupBy === "month") {
        expect(rows).toEqual([{ month: "2026-02", revenue: 7500 }]);
      }
    }
  });

  it("answer_business_question answers every question from company A's rows only", { timeout: 60_000 }, async () => {
    for (const question of QUESTION_NAMES) {
      const reply = await callTool(asA, id(), "answer_business_question", {
        question,
        limit: 25,
      });
      expect(reply.result?.isError, question).toBeFalsy();
      expectNoOtherCompany(reply, `answer_business_question ${question}`);
      const rows = reply.result?.structuredContent?.rows as Array<Record<string, unknown>>;
      expect(rows.length, question).toBeGreaterThan(0);

      if (question === "average_order_value") {
        // Two of A's orders have lines; a query that saw nothing would return 0.
        expect(rows[0]?.orders, question).toBe(2);
      }
      if (question === "monthly_revenue") {
        expect(rows, question).toEqual([{ month: "2026-02", revenue: 7500 }]);
      }
    }
  });

  it("compare_designs compares only company A's data in both designs", { timeout: 60_000 }, async () => {
    for (const question of QUESTION_NAMES) {
      const reply = await callTool(asA, id(), "compare_designs", {
        question,
        limit: 25,
      });
      expect(reply.result?.isError, question).toBeFalsy();
      expectNoOtherCompany(reply, `compare_designs ${question}`);
      expect(reply.result?.structuredContent?.rowsMatch, question).toBe(true);
    }
  });

  it("describe_schema describes the design and returns no rows", async () => {
    const reply = await callTool(asA, id(), "describe_schema");
    expect(reply.result?.isError).toBeFalsy();
    expectNoOtherCompany(reply, "describe_schema");
    const tables = reply.result?.structuredContent?.tables as Array<{ name: string }>;
    expect(tables).toHaveLength(5);
  });

  it("lists and invites only within company A", async () => {
    const members = await callTool(asA, id(), "list_company_members");
    expect(members.result?.isError).toBeFalsy();
    expectNoOtherCompany(members, "list_company_members");
    const listed = members.result?.structuredContent?.members as Array<{ userId: string }>;
    expect(listed.map((member) => member.userId)).toEqual([USER_A]);

    const invited = await callTool(asA, id(), "invite_member", {
      email: `invitee.${RUN}@example.com`,
      role: "member",
    });
    expect(invited.result?.isError).toBeFalsy();
    expectNoOtherCompany(invited, "invite_member");

    const refusedRemove = await callTool(asA, id(), "remove_member", {
      email: `${USER_B}@example.com`,
    });
    expect(refusedRemove.result?.isError).toBe(true);
    expectNoOtherCompany(refusedRemove, "remove_member");
  });

  it("lists companies, reads and updates settings for company A only", async () => {
    const companies = await callTool(asA, id(), "list_my_companies");
    expect(companies.result?.isError).toBeFalsy();
    expectNoOtherCompany(companies, "list_my_companies");
    const list = companies.result?.structuredContent as {
      currentCompanyId: string;
      companies: Array<{ companyId: string; current: boolean }>;
    };
    expect(list.currentCompanyId).toBe(ORG_A);
    expect(list.companies.map((company) => company.companyId)).toEqual([ORG_A]);

    const settings = await callTool(asA, id(), "get_company_settings");
    expect(settings.result?.isError).toBeFalsy();
    expect(settings.result?.structuredContent).toMatchObject({ currency: "PKR" });
    expectNoOtherCompany(settings, "get_company_settings");

    const updated = await callTool(asA, id(), "update_company_settings", {
      currency: "USD",
    });
    expect(updated.result?.isError).toBeFalsy();
    expect(updated.result?.structuredContent).toMatchObject({ currency: "USD" });
    expectNoOtherCompany(updated, "update_company_settings");
  });

  it("searches only company A's passages and products, and adds a document for A", async () => {
    const policy = await callTool(asA, id(), "search_sales_policy", {
      question: `${A_NAME} policy rule`,
    });
    expect(policy.result?.isError).toBeFalsy();
    expectNoOtherCompany(policy, "search_sales_policy");
    expect(textOf(policy)).toContain(A_NAME);
    expect(textOf(policy)).not.toContain("Empty Policy");

    const products = await callTool(asA, id(), "find_products", {
      query: `${A_PRODUCT} product description`,
    });
    expect(products.result?.isError).toBeFalsy();
    expectNoOtherCompany(products, "find_products");
    expect(textOf(products)).toContain(A_PRODUCT);

    const added = await callTool(asA, id(), "add_policy_document", {
      documentId: "matrix-added",
      title: `Added Policy ${RUN}`,
      content: `1. Every ${A_CATEGORY} order follows the added rule.`,
    });
    expect(added.result?.isError).toBeFalsy();
    expect(added.result?.structuredContent).toMatchObject({ version: 1, passages: 1 });
    expectNoOtherCompany(added, "add_policy_document");
  });

  it("create_order will not use company B's customer or product, then records an order for A", async () => {
    const bCustomer = await callTool(asA, id(), "create_order", {
      orderDate: "2026-02-20",
      customerEmail: B_EMAIL,
      items: [{ productName: A_PRODUCT, quantity: 1 }],
    });
    expect(bCustomer.result?.isError).toBe(true);
    expect(textOf(bCustomer)).toContain("No customer with email");

    const bProduct = await callTool(asA, id(), "create_order", {
      orderDate: "2026-02-20",
      customerEmail: A_EMAIL,
      items: [{ productName: B_PRODUCT, quantity: 1 }],
    });
    expect(bProduct.result?.isError).toBe(true);
    expect(textOf(bProduct)).toContain("Unknown product");

    const created = await callTool(asA, id(), "create_order", {
      orderDate: "2026-02-20",
      customerEmail: A_EMAIL,
      items: [{ productName: A_PRODUCT, quantity: 1 }],
    });
    expect(created.result?.isError).toBeFalsy();
    expectNoOtherCompany(created, "create_order");
    const order = created.result?.structuredContent as {
      orderId: number;
      customer: { email: string };
      total: number;
    };
    expect(order.orderId).toBe(3);
    expect(order.customer.email).toBe(A_EMAIL);
    expect(order.total).toBe(A_PRICE);
  });
});
