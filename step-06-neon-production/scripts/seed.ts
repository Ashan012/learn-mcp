import { Client } from "pg";

// Copies the demo company's sales data into another company (the learner's
// own org from Better Auth), so their signed-in account sees the same rows.
// Usage: npm run db:seed -- <orgId>
const DEMO_ORG = "demo";

async function main(): Promise<void> {
  const targetOrg = process.argv[2];
  if (!targetOrg) {
    console.error("Usage: npm run db:seed -- <orgId>");
    process.exit(1);
  }
  if (targetOrg === DEMO_ORG) {
    console.log("The demo company already has this data.");
    return;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars or the shell.");
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Seed client error:", error.message));
  await client.connect();

  try {
    await client.query("BEGIN");

    const existing = await client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
      [targetOrg],
    );
    if ((existing.rows[0]?.count ?? 0) > 0) {
      await client.query("ROLLBACK");
      console.error(`Company ${targetOrg} already has sales data; nothing copied.`);
      process.exit(1);
    }

    const demo = await client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM customers WHERE org_id = $1",
      [DEMO_ORG],
    );
    if ((demo.rows[0]?.count ?? 0) === 0) {
      await client.query("ROLLBACK");
      console.error("The demo company has no data. Run the migrations first.");
      process.exit(1);
    }

    await client.query(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1, name, email, city FROM customers WHERE org_id = $2`,
      [targetOrg, DEMO_ORG],
    );

    await client.query(
      `INSERT INTO categories (org_id, name)
       SELECT $1, name FROM categories WHERE org_id = $2`,
      [targetOrg, DEMO_ORG],
    );

    await client.query(
      `INSERT INTO products (org_id, name, list_price, category_id)
       SELECT $1, p.name, p.list_price, new_c.category_id
       FROM products p
       JOIN categories old_c ON old_c.org_id = p.org_id AND old_c.category_id = p.category_id
       JOIN categories new_c ON new_c.org_id = $1 AND new_c.name = old_c.name
       WHERE p.org_id = $2`,
      [targetOrg, DEMO_ORG],
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       SELECT $1, o.order_id, o.order_date, new_cu.customer_id
       FROM orders o
       JOIN customers old_cu ON old_cu.org_id = o.org_id AND old_cu.customer_id = o.customer_id
       JOIN customers new_cu ON new_cu.org_id = $1 AND new_cu.email = old_cu.email
       WHERE o.org_id = $2`,
      [targetOrg, DEMO_ORG],
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, oi.order_id, new_p.product_id, oi.quantity, oi.unit_price
       FROM order_items oi
       JOIN products old_p ON old_p.org_id = oi.org_id AND old_p.product_id = oi.product_id
       JOIN products new_p ON new_p.org_id = $1 AND new_p.name = old_p.name
       WHERE oi.org_id = $2`,
      [targetOrg, DEMO_ORG],
    );

    await client.query("COMMIT");
    console.log(`Copied the demo sales data into company ${targetOrg}.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
