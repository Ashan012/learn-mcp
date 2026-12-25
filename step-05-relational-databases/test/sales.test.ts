import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authFor, callTool, rpc, seedMembership } from "./support";

// These tests run against the real Neon test database (DATABASE_URL in
// .dev.vars), not a mock: a wrong SQL statement or a missing org filter shows
// up here. Each run creates its own companies and removes them afterwards.

const RUN = crypto.randomUUID().slice(0, 8);
const ORG_A = `test-${RUN}-a`;
const ORG_B = `test-${RUN}-b`;
const USER_A = `user-${RUN}-a`;
const alice = authFor(USER_A, ORG_A);

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function copyDemoInto(orgId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1, name, email, city FROM customers WHERE org_id = 'demo'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO categories (org_id, name)
       SELECT $1, name FROM categories WHERE org_id = 'demo'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO products (org_id, name, list_price, category_id)
       SELECT $1, p.name, p.list_price, new_c.category_id
       FROM products p
       JOIN categories old_c ON old_c.org_id = p.org_id AND old_c.category_id = p.category_id
       JOIN categories new_c ON new_c.org_id = $1 AND new_c.name = old_c.name
       WHERE p.org_id = 'demo'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       SELECT $1, o.order_id, o.order_date, new_cu.customer_id
       FROM orders o
       JOIN customers old_cu ON old_cu.org_id = o.org_id AND old_cu.customer_id = o.customer_id
       JOIN customers new_cu ON new_cu.org_id = $1 AND new_cu.email = old_cu.email
       WHERE o.org_id = 'demo'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, oi.order_id, new_p.product_id, oi.quantity, oi.unit_price
       FROM order_items oi
       JOIN products old_p ON old_p.org_id = oi.org_id AND old_p.product_id = oi.product_id
       JOIN products new_p ON new_p.org_id = $1 AND new_p.name = old_p.name
       WHERE oi.org_id = 'demo'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)
       SELECT $1, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity
       FROM staging.flat_sales WHERE org_id = 'demo'`,
      [orgId],
    );
    await client.query("COMMIT");
  });
}

async function seedOrgB(): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Beta Buyer', 'beta@example.pk', 'Quetta')`,
      [ORG_B],
    );
    await client.query(
      `INSERT INTO categories (org_id, name) VALUES ($1, 'Gadgets')`,
      [ORG_B],
    );
    await client.query(
      `INSERT INTO products (org_id, name, list_price, category_id)
       SELECT $1, 'Beta Widget', 1000, category_id FROM categories WHERE org_id = $1`,
      [ORG_B],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       SELECT $1, 1, DATE '2026-02-02', customer_id FROM customers WHERE org_id = $1`,
      [ORG_B],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, 1, product_id, 2, 1000 FROM products WHERE org_id = $1`,
      [ORG_B],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)
       VALUES ($1, 1, DATE '2026-02-02', 'Beta Buyer', 'beta@example.pk', 'Quetta', 'Beta Widget', 'Gadgets', '1000', '2')`,
      [ORG_B],
    );
    await client.query("COMMIT");
  });
}

async function deleteOrg(orgId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    for (const table of ["order_items", "orders", "products", "categories", "customers"]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    await client.query("COMMIT");
  });
}

beforeAll(async () => {
  await copyDemoInto(ORG_A);
  await seedOrgB();
  await seedMembership(USER_A, ORG_A, "admin");
  await seedMembership("user-b", ORG_B, "member");
});

afterAll(async () => {
  await deleteOrg(ORG_A);
  await deleteOrg(ORG_B);
});

describe("describe_schema", () => {
  it("returns the five normalized tables with keys and no sample rows", async () => {
    const reply = await callTool(alice, 1, "describe_schema");
    expect(reply.result?.isError).toBeFalsy();

    const tables = reply.result?.structuredContent?.tables as Array<{
      name: string;
      columns: Array<{ name: string; type: string }>;
      primaryKey: string[];
      foreignKeys: Array<{ columns: string[]; referencesTable: string }>;
    }>;
    const names = tables.map((table) => table.name).sort();
    expect(names).toEqual(["categories", "customers", "order_items", "orders", "products"]);

    const orderItems = tables.find((table) => table.name === "order_items");
    expect(orderItems?.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(orderItems?.foreignKeys.map((fk) => fk.referencesTable).sort()).toEqual([
      "orders",
      "products",
    ]);

    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("customers:");
    expect(text).not.toContain("ali.raza@example.pk");
  });
});

describe("read-only tool annotations", () => {
  it("marks all three sales tools read-only", async () => {
    const reply = await rpc(alice, 2, "tools/list");
    const tools = reply.result?.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }> | undefined;
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools?.find((entry) => entry.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
    }
  });
});

describe("answer_business_question", () => {
  it("answers monthly_revenue for all twelve months", async () => {
    const reply = await callTool(alice, 3, "answer_business_question", {
      question: "monthly_revenue",
    });
    expect(reply.result?.isError).toBeFalsy();

    const rows = reply.result?.structuredContent?.rows as Array<{
      month: string;
      revenue: number;
    }>;
    expect(rows).toHaveLength(12);
    expect(typeof rows[0]?.revenue).toBe("number");
    expect(rows.map((row) => row.month)).toEqual([...rows.map((row) => row.month)].sort());
  });

  it("respects limit on ranked questions and returns numbers, not strings", async () => {
    const reply = await callTool(alice, 4, "answer_business_question", {
      question: "top_products",
      limit: 3,
    });
    const rows = reply.result?.structuredContent?.rows as Array<{
      product: string;
      revenue: number;
      units_sold: number;
    }>;
    expect(rows).toHaveLength(3);
    expect(typeof rows[0]?.revenue).toBe("number");
    expect(typeof rows[0]?.units_sold).toBe("number");
  });

  it("refuses a question name that is not on the list, so no SQL can be sent", async () => {
    const reply = await callTool(alice, 5, "answer_business_question", {
      question: "top_products; DROP TABLE orders",
    });
    const refused = reply.error !== undefined || reply.result?.isError === true;
    expect(refused).toBe(true);
  });

  it("shows only the signed-in user's company", async () => {
    const forA = await callTool(alice, 6, "answer_business_question", {
      question: "best_customers",
      limit: 25,
    });
    const forB = await callTool(authFor("user-b", ORG_B), 7, "answer_business_question", {
      question: "best_customers",
      limit: 25,
    });

    const customersA = (forA.result?.structuredContent?.rows as Array<{ customer: string }>).map(
      (row) => row.customer,
    );
    const customersB = (forB.result?.structuredContent?.rows as Array<{ customer: string }>).map(
      (row) => row.customer,
    );

    expect(customersA).toContain("Ali Raza");
    expect(customersA).not.toContain("Beta Buyer");
    expect(customersB).toEqual(["Beta Buyer"]);
  });
});

describe("compare_designs", () => {
  it("matches on monthly revenue across both designs", async () => {
    const reply = await callTool(alice, 8, "compare_designs", {
      question: "monthly_revenue",
    });
    expect(reply.result?.isError).toBeFalsy();
    expect(reply.result?.structuredContent?.rowsMatch).toBe(true);
    expect(reply.result?.structuredContent?.differences).toEqual([]);
  });

  it("reports the conflicting city, the repeating group and the line whose delete loses a customer", async () => {
    const reply = await callTool(alice, 9, "compare_designs", {
      question: "top_cities",
      limit: 25,
    });
    expect(reply.result?.structuredContent?.rowsMatch).toBe(false);

    const anomalies = reply.result?.structuredContent?.anomalies as Array<{
      type: string;
      evidence: string;
    }>;
    const byType = Object.fromEntries(anomalies.map((entry) => [entry.type, entry.evidence]));
    expect(byType.conflicting_city).toContain("ali.raza@example.pk");
    expect(byType.repeating_group).toContain("3");
    expect(byType.delete_anomaly).toContain("Zubair Ahmed");
  });

  it("scopes the comparison to the caller's company", async () => {
    const reply = await callTool(authFor("user-b", ORG_B), 10, "compare_designs", {
      question: "top_cities",
      limit: 25,
    });
    const anomalies = reply.result?.structuredContent?.anomalies as Array<{
      type: string;
      evidence: string;
    }>;
    const evidence = anomalies.map((entry) => entry.evidence).join(" ");
    expect(evidence).not.toContain("Ali Raza");
  });
});
