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

// Row-level security is forced on every business table, so even the owner
// role (DATABASE_URL) must set the company for its transaction.
async function inTenant<T>(
  client: Client,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function asTenant<T>(orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient((client) => inTenant(client, orgId, fn));
}

// Copies the demo company's data into a test company. Row-level security is
// forced and one transaction can only have one company set, so the demo's
// rows are read into memory with the demo set, then the setting switches to
// the test company and the rows are inserted from memory. Temp tables would
// not work here: the pooled connection can hand the next transaction to a
// different backend.
async function copyDemoInto(orgId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo"]);

      const customers = (
        await client.query<{ customer_id: number; name: string; email: string; city: string }>(
          `SELECT customer_id, name, email, city
           FROM customers WHERE org_id = 'demo' ORDER BY customer_id`,
        )
      ).rows;
      const categories = (
        await client.query<{ name: string }>(
          `SELECT name FROM categories WHERE org_id = 'demo' ORDER BY name`,
        )
      ).rows.map((row) => row.name);
      const products = (
        await client.query<{
          product_id: number;
          name: string;
          list_price: string;
          category_name: string;
        }>(
          `SELECT p.product_id, p.name, p.list_price::text AS list_price,
                  c.name AS category_name
           FROM products p
           JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE p.org_id = 'demo' ORDER BY p.product_id`,
        )
      ).rows;
      const orders = (
        await client.query<{ order_id: number; order_date: string; customer_id: number }>(
          `SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_id
           FROM orders WHERE org_id = 'demo' ORDER BY order_id`,
        )
      ).rows;
      const orderItems = (
        await client.query<{
          order_id: number;
          product_id: number;
          quantity: number;
          unit_price: string;
        }>(
          `SELECT order_id, product_id, quantity, unit_price::text AS unit_price
           FROM order_items WHERE org_id = 'demo' ORDER BY order_id, product_id`,
        )
      ).rows;
      const flatSales = (
        await client.query<{
          order_id: number;
          order_date: string;
          customer_name: string;
          customer_email: string;
          customer_city: string;
          product_name: string;
          product_category: string;
          product_unit_price: string;
          quantity: string;
        }>(
          `SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date,
                  customer_name, customer_email, customer_city,
                  product_name, product_category, product_unit_price, quantity
           FROM staging.flat_sales WHERE org_id = 'demo' ORDER BY row_no`,
        )
      ).rows;

      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      const insertedCustomers = await client.query<{ customer_id: number; email: string }>(
        `INSERT INTO customers (org_id, name, email, city)
         SELECT $1, c.name, c.email, c.city
         FROM unnest($2::text[], $3::text[], $4::text[]) AS c(name, email, city)
         RETURNING customer_id, email`,
        [
          orgId,
          customers.map((row) => row.name),
          customers.map((row) => row.email),
          customers.map((row) => row.city),
        ],
      );
      const customerIdByEmail = new Map(
        insertedCustomers.rows.map((row) => [row.email, row.customer_id]),
      );
      const customerIdByOldId = new Map(
        customers.map((row) => [row.customer_id, customerIdByEmail.get(row.email)!]),
      );

      const insertedCategories = await client.query<{ category_id: number; name: string }>(
        `INSERT INTO categories (org_id, name)
         SELECT $1, c.name FROM unnest($2::text[]) AS c(name)
         RETURNING category_id, name`,
        [orgId, categories],
      );
      const categoryIdByName = new Map(
        insertedCategories.rows.map((row) => [row.name, row.category_id]),
      );

      const insertedProducts = await client.query<{ product_id: number; name: string }>(
        `INSERT INTO products (org_id, name, list_price, category_id)
         SELECT $1, p.name, p.list_price, p.category_id
         FROM unnest($2::text[], $3::numeric[], $4::int[]) AS p(name, list_price, category_id)
         RETURNING product_id, name`,
        [
          orgId,
          products.map((row) => row.name),
          products.map((row) => row.list_price),
          products.map((row) => categoryIdByName.get(row.category_name)!),
        ],
      );
      const productIdByName = new Map(
        insertedProducts.rows.map((row) => [row.name, row.product_id]),
      );
      const productNameByOldId = new Map(
        products.map((row) => [row.product_id, row.name]),
      );

      await client.query(
        `INSERT INTO orders (org_id, order_id, order_date, customer_id)
         SELECT $1, o.order_id, o.order_date, o.customer_id
         FROM unnest($2::int[], $3::date[], $4::int[]) AS o(order_id, order_date, customer_id)`,
        [
          orgId,
          orders.map((row) => row.order_id),
          orders.map((row) => row.order_date),
          orders.map((row) => customerIdByOldId.get(row.customer_id)!),
        ],
      );

      await client.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, i.order_id, i.product_id, i.quantity, i.unit_price
         FROM unnest($2::int[], $3::int[], $4::int[], $5::numeric[]) AS i(order_id, product_id, quantity, unit_price)`,
        [
          orgId,
          orderItems.map((row) => row.order_id),
          orderItems.map((row) => productIdByName.get(productNameByOldId.get(row.product_id)!)!),
          orderItems.map((row) => row.quantity),
          orderItems.map((row) => row.unit_price),
        ],
      );

      await client.query(
        `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)
         SELECT $1, f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
                f.product_name, f.product_category, f.product_unit_price, f.quantity
         FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
           AS f(order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)`,
        [
          orgId,
          flatSales.map((row) => row.order_id),
          flatSales.map((row) => row.order_date),
          flatSales.map((row) => row.customer_name),
          flatSales.map((row) => row.customer_email),
          flatSales.map((row) => row.customer_city),
          flatSales.map((row) => row.product_name),
          flatSales.map((row) => row.product_category),
          flatSales.map((row) => row.product_unit_price),
          flatSales.map((row) => row.quantity),
        ],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function seedOrgB(): Promise<void> {
  await asTenant(ORG_B, async (client) => {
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
  });
}

async function deleteOrg(orgId: string): Promise<void> {
  await asTenant(orgId, async (client) => {
    for (const table of ["order_items", "orders", "products", "categories", "customers"]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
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
  it("marks every sales tool read-only", async () => {
    const reply = await rpc(alice, 2, "tools/list");
    const tools = reply.result?.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }> | undefined;
    for (const name of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
    ]) {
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

describe("list_orders", () => {
  it("returns a small first page, newest first, scoped to the caller's company", async () => {
    const reply = await callTool(alice, 20, "list_orders", { limit: 5 });
    expect(reply.result?.isError).toBeFalsy();

    const orders = reply.result?.structuredContent?.orders as Array<{
      order_id: number;
      order_date: string;
      customer: string;
      items: number;
      units: number;
      total: number;
    }>;
    expect(orders).toHaveLength(5);
    expect(reply.result?.structuredContent?.hasMore).toBe(true);
    expect(typeof reply.result?.structuredContent?.nextCursor).toBe("string");

    const dates = orders.map((order) => order.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(typeof orders[0]?.total).toBe("number");
    expect(typeof orders[0]?.items).toBe("number");
    expect(orders.map((order) => order.customer)).not.toContain("Beta Buyer");
  });

  it("walks every order across pages with no gaps or repeats", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 100; page++) {
      const reply = await callTool(alice, 21 + page, "list_orders", {
        limit: 25,
        ...(cursor ? { cursor } : {}),
      });
      expect(reply.result?.isError).toBeFalsy();

      const orders = reply.result?.structuredContent?.orders as Array<{ order_id: number }>;
      seen.push(...orders.map((order) => order.order_id));

      if (!reply.result?.structuredContent?.hasMore) {
        expect(reply.result?.structuredContent?.nextCursor).toBeNull();
        break;
      }
      cursor = reply.result?.structuredContent?.nextCursor as string;
    }

    const expected = await asTenant(ORG_A, async (client) => {
      const result = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [ORG_A],
      );
      return result.rows[0]?.count ?? 0;
    });

    expect(seen).toHaveLength(expected);
    expect(new Set(seen).size).toBe(expected);
  });

  it("filters by date range, customer and product without crossing companies", async () => {
    const bounds = await asTenant(ORG_A, async (client) => {
      const result = await client.query<{ earliest: string }>(
        `SELECT to_char(min(order_date), 'YYYY-MM-DD') AS earliest
         FROM orders WHERE org_id = $1`,
        [ORG_A],
      );
      return result.rows[0]?.earliest ?? "";
    });

    const byDate = await callTool(alice, 30, "list_orders", {
      from: bounds,
      to: bounds,
      limit: 50,
    });
    const datedOrders = byDate.result?.structuredContent?.orders as Array<{
      order_date: string;
    }>;
    expect(datedOrders.length).toBeGreaterThan(0);
    for (const order of datedOrders) expect(order.order_date).toBe(bounds);

    const byCustomer = await callTool(alice, 31, "list_orders", {
      customer: "ali raza",
      limit: 50,
    });
    const customerOrders = byCustomer.result?.structuredContent?.orders as Array<{
      customer: string;
    }>;
    expect(customerOrders.length).toBeGreaterThan(0);
    for (const order of customerOrders) expect(order.customer).toBe("Ali Raza");

    const byProductB = await callTool(authFor("user-b", ORG_B), 32, "list_orders", {
      product: "beta widget",
    });
    const productOrdersB = byProductB.result?.structuredContent?.orders as Array<{
      customer: string;
    }>;
    expect(productOrdersB.map((order) => order.customer)).toEqual(["Beta Buyer"]);

    const byProductA = await callTool(alice, 33, "list_orders", { product: "Beta Widget" });
    expect(byProductA.result?.structuredContent?.orders).toEqual([]);
  });

  it("returns a clear error for a bad cursor or reversed dates", async () => {
    const badCursor = await callTool(alice, 34, "list_orders", { cursor: "not-a-cursor" });
    expect(badCursor.result?.isError).toBe(true);
    expect(badCursor.result?.content?.[0]?.text).toContain("cursor");

    const reversed = await callTool(alice, 35, "list_orders", {
      from: "2026-12-31",
      to: "2026-01-01",
    });
    expect(reversed.result?.isError).toBe(true);
    expect(reversed.result?.content?.[0]?.text).toContain("start date");
  });
});

describe("get_sales_summary", () => {
  it("matches answer_business_question for month, product and customer", async () => {
    const cases = [
      ["monthly_revenue", "month"],
      ["top_products", "product"],
      ["best_customers", "customer"],
    ] as const;

    for (const [question, groupBy] of cases) {
      const answered = await callTool(alice, 40, "answer_business_question", {
        question,
        limit: 10,
      });
      const summarized = await callTool(alice, 41, "get_sales_summary", {
        groupBy,
        limit: 10,
      });
      expect(summarized.result?.isError, groupBy).toBeFalsy();
      expect(summarized.result?.structuredContent?.groupBy, groupBy).toBe(groupBy);
      expect(summarized.result?.structuredContent?.rows, groupBy).toEqual(
        answered.result?.structuredContent?.rows,
      );
    }
  });

  it("respects limit and scopes totals to the caller's company", async () => {
    const limited = await callTool(alice, 42, "get_sales_summary", {
      groupBy: "product",
      limit: 3,
    });
    const productRows = limited.result?.structuredContent?.rows as unknown[];
    expect(productRows.length).toBeGreaterThan(0);
    expect(productRows.length).toBeLessThanOrEqual(3);

    const forB = await callTool(authFor("user-b", ORG_B), 43, "get_sales_summary", {
      groupBy: "customer",
    });
    expect(forB.result?.structuredContent?.rows).toEqual([
      {
        customer: "Beta Buyer",
        email: "beta@example.pk",
        city: "Quetta",
        orders: 1,
        revenue: 2000,
      },
    ]);
  });
});

describe("create_order", () => {
  type CreatedOrder = {
    orderId: number;
    orderDate: string;
    customer: { customerId: number; name: string; email: string };
    items: Array<{
      productId: number;
      product: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
    }>;
    total: number;
  };

  async function productPrices(orgId: string, names: string[]): Promise<Record<string, number>> {
    return asTenant(orgId, async (client) => {
      const result = await client.query<{ name: string; list_price: number }>(
        `SELECT name, list_price::float8 AS list_price
         FROM products
         WHERE org_id = $1 AND name = ANY($2::text[])`,
        [orgId, names],
      );
      return Object.fromEntries(
        result.rows.map((row) => [row.name, Number(row.list_price)]),
      );
    });
  }

  async function orderCount(orgId: string): Promise<number> {
    return asTenant(orgId, async (client) => {
      const result = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [orgId],
      );
      return result.rows[0]?.count ?? 0;
    });
  }

  it("saves the order and all its lines together, copying each product's current price", async () => {
    const prices = await productPrices(ORG_A, ["Office Chair", "Desk Lamp"]);
    const chairPrice = prices["Office Chair"] ?? 0;
    const lampPrice = prices["Desk Lamp"] ?? 0;

    const reply = await callTool(alice, 50, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "ali.raza@example.pk",
      items: [
        { productName: "Office Chair", quantity: 2 },
        { productName: "Desk Lamp", quantity: 3 },
      ],
    });
    expect(reply.result?.isError).toBeFalsy();

    const order = reply.result?.structuredContent as unknown as CreatedOrder;
    expect(order.orderId).toBeGreaterThan(1096);
    expect(order.orderDate).toBe("2026-12-20");
    expect(order.customer.email).toBe("ali.raza@example.pk");
    expect(order.items).toHaveLength(2);
    expect(order.items.map((item) => [item.product, item.unitPrice])).toEqual([
      ["Office Chair", chairPrice],
      ["Desk Lamp", lampPrice],
    ]);
    expect(order.items[0]?.lineTotal).toBe(chairPrice * 2);
    expect(order.total).toBe(chairPrice * 2 + lampPrice * 3);

    const stored = await asTenant(ORG_A, async (client) => {
      const result = await client.query<{ product_id: number; quantity: number; unit_price: number }>(
        `SELECT product_id, quantity, unit_price::float8 AS unit_price
         FROM order_items
         WHERE org_id = $1 AND order_id = $2
         ORDER BY product_id`,
        [ORG_A, order.orderId],
      );
      return result.rows;
    });
    expect(stored).toHaveLength(2);
    expect(stored.map((row) => row.quantity).sort()).toEqual([2, 3]);

    const listed = await callTool(alice, 51, "list_orders", {
      from: "2026-12-20",
      to: "2026-12-20",
    });
    const orders = listed.result?.structuredContent?.orders as Array<{
      order_id: number;
      customer: string;
      total: number;
    }>;
    expect(orders[0]?.order_id).toBe(order.orderId);
    expect(orders[0]?.customer).toBe("Ali Raza");
    expect(orders[0]?.total).toBe(order.total);
  });

  it("keeps the price from the time of sale when the catalog price changes later", async () => {
    const before = await productPrices(ORG_A, ["Gel Pen Box"]);
    const oldPrice = before["Gel Pen Box"] ?? 0;
    const newPrice = oldPrice + 100;

    const first = await callTool(alice, 52, "create_order", {
      orderDate: "2026-12-21",
      customerEmail: "sana.khan@example.pk",
      items: [{ productName: "Gel Pen Box", quantity: 1 }],
    });
    const firstOrder = first.result?.structuredContent as unknown as CreatedOrder;
    expect(firstOrder.items[0]?.unitPrice).toBe(oldPrice);

    await asTenant(ORG_A, async (client) => {
      await client.query(
        "UPDATE products SET list_price = $1 WHERE org_id = $2 AND name = 'Gel Pen Box'",
        [newPrice, ORG_A],
      );
    });

    try {
      const second = await callTool(alice, 53, "create_order", {
        orderDate: "2026-12-22",
        customerEmail: "sana.khan@example.pk",
        items: [{ productName: "Gel Pen Box", quantity: 1 }],
      });
      const secondOrder = second.result?.structuredContent as unknown as CreatedOrder;
      expect(secondOrder.items[0]?.unitPrice).toBe(newPrice);

      const storedFirst = await asTenant(ORG_A, async (client) => {
        const result = await client.query<{ unit_price: number }>(
          `SELECT unit_price::float8 AS unit_price
           FROM order_items
           WHERE org_id = $1 AND order_id = $2 AND product_id = $3`,
          [ORG_A, firstOrder.orderId, firstOrder.items[0]?.productId],
        );
        return result.rows[0]?.unit_price;
      });
      expect(storedFirst).toBe(oldPrice);
    } finally {
      await asTenant(ORG_A, async (client) => {
        await client.query(
          "UPDATE products SET list_price = $1 WHERE org_id = $2 AND name = 'Gel Pen Box'",
          [oldPrice, ORG_A],
        );
      });
    }
  });

  it("returns a clear, recoverable error and writes nothing when validation fails", async () => {
    const before = await orderCount(ORG_A);

    const badInputs = [
      ["empty items", { orderDate: "2026-12-20", customerEmail: "ali.raza@example.pk", items: [] }, "items"],
      [
        "zero quantity",
        {
          orderDate: "2026-12-20",
          customerEmail: "ali.raza@example.pk",
          items: [{ productName: "Office Chair", quantity: 0 }],
        },
        "quantity",
      ],
      [
        "bad date",
        {
          orderDate: "2026-02-30",
          customerEmail: "ali.raza@example.pk",
          items: [{ productName: "Office Chair", quantity: 1 }],
        },
        "date",
      ],
    ] as const;

    for (const [label, args, hint] of badInputs) {
      const reply = await callTool(alice, 60, "create_order", args as unknown as Record<string, unknown>);
      const refused = reply.error !== undefined || reply.result?.isError === true;
      expect(refused, label).toBe(true);
      const message = `${reply.error?.message ?? ""} ${reply.result?.content?.[0]?.text ?? ""}`.toLowerCase();
      expect(message, label).toContain(hint);
    }

    const duplicate = await callTool(alice, 61, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "ali.raza@example.pk",
      items: [
        { productName: "Office Chair", quantity: 1 },
        { productName: "office chair", quantity: 2 },
      ],
    });
    expect(duplicate.result?.isError).toBe(true);
    expect(duplicate.result?.content?.[0]?.text).toContain("more than once");

    const unknownProduct = await callTool(alice, 62, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "ali.raza@example.pk",
      items: [
        { productName: "Office Chair", quantity: 1 },
        { productName: "Nonexistent Thing", quantity: 1 },
      ],
    });
    expect(unknownProduct.result?.isError).toBe(true);
    expect(unknownProduct.result?.content?.[0]?.text).toContain("Nonexistent Thing");

    const unknownCustomer = await callTool(alice, 63, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "nobody@example.pk",
      items: [{ productName: "Office Chair", quantity: 1 }],
    });
    expect(unknownCustomer.result?.isError).toBe(true);
    expect(unknownCustomer.result?.content?.[0]?.text).toContain("No customer");

    expect(await orderCount(ORG_A)).toBe(before);
  });

  it("gives the same not-found error whether a row is missing or belongs to another company", async () => {
    const beforeA = await orderCount(ORG_A);
    const beforeB = await orderCount(ORG_B);

    const otherCustomer = await callTool(alice, 64, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "beta@example.pk",
      items: [{ productName: "Office Chair", quantity: 1 }],
    });
    const missingCustomer = await callTool(alice, 67, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "missing@example.pk",
      items: [{ productName: "Office Chair", quantity: 1 }],
    });
    expect(otherCustomer.result?.isError).toBe(true);
    const otherCustomerText = otherCustomer.result?.content?.[0]?.text ?? "";
    const missingCustomerText = missingCustomer.result?.content?.[0]?.text ?? "";
    expect(otherCustomerText).toContain("No customer");
    expect(otherCustomerText.replace("beta@example.pk", "<email>")).toBe(
      missingCustomerText.replace("missing@example.pk", "<email>"),
    );

    const otherProduct = await callTool(alice, 65, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "ali.raza@example.pk",
      items: [{ productName: "Beta Widget", quantity: 1 }],
    });
    const missingProduct = await callTool(alice, 68, "create_order", {
      orderDate: "2026-12-20",
      customerEmail: "ali.raza@example.pk",
      items: [{ productName: "Missing Widget", quantity: 1 }],
    });
    expect(otherProduct.result?.isError).toBe(true);
    const otherProductText = otherProduct.result?.content?.[0]?.text ?? "";
    const missingProductText = missingProduct.result?.content?.[0]?.text ?? "";
    expect(otherProductText).toContain("Unknown product");
    expect(otherProductText.replace("Beta Widget", "<product>")).toBe(
      missingProductText.replace("Missing Widget", "<product>"),
    );

    expect(await orderCount(ORG_A)).toBe(beforeA);
    expect(await orderCount(ORG_B)).toBe(beforeB);
  });

  it("is marked as a write tool that is not destructive or idempotent", async () => {
    const reply = await rpc(alice, 66, "tools/list");
    const tools = reply.result?.tools as Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }>;
    const tool = tools.find((entry) => entry.name === "create_order");
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(tool?.annotations?.idempotentHint).toBe(false);
  });
});
