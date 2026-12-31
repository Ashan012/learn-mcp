import { Client } from "pg";

// Copies the demo company's sales data into another company (the learner's
// own org from Better Auth), so their signed-in account sees the same rows.
// Usage: npm run db:seed -- <orgId>
//
// Row-level security is forced on every business table, so the owner role
// must set the company for its transaction the same way the app does. The
// copy reads the demo company's rows and writes the target company's, and one
// transaction can only have one company set at a time. So everything runs in
// one transaction: read the demo's rows into memory with the demo set, then
// switch the setting to the target and insert from memory. (Session temp
// tables would not work: the pooled connection can hand the next transaction
// to a different backend, which never saw them.)
const DEMO_ORG = "demo";

type CustomerRow = { customer_id: number; name: string; email: string; city: string };
type ProductRow = {
  product_id: number;
  name: string;
  list_price: string;
  category_name: string;
  description: string | null;
};
type OrderRow = { order_id: number; order_date: string; customer_id: number };
type OrderItemRow = {
  order_id: number;
  product_id: number;
  quantity: number;
  unit_price: string;
};

async function setCompany(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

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
    try {
      await setCompany(client, DEMO_ORG);

      const customers = (
        await client.query<CustomerRow>(
          `SELECT customer_id, name, email, city
           FROM customers WHERE org_id = $1 ORDER BY customer_id`,
          [DEMO_ORG],
        )
      ).rows;
      if (customers.length === 0) {
        await client.query("ROLLBACK");
        console.error("The demo company has no data. Run the migrations first.");
        process.exit(1);
      }

      const categories = (
        await client.query<{ name: string }>(
          `SELECT name FROM categories WHERE org_id = $1 ORDER BY name`,
          [DEMO_ORG],
        )
      ).rows.map((row) => row.name);

      const products = (
        await client.query<ProductRow>(
          `SELECT p.product_id, p.name, p.list_price::text AS list_price,
                  c.name AS category_name, p.description
           FROM products p
           JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE p.org_id = $1 ORDER BY p.product_id`,
          [DEMO_ORG],
        )
      ).rows;

      const orders = (
        await client.query<OrderRow>(
          `SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_id
           FROM orders WHERE org_id = $1 ORDER BY order_id`,
          [DEMO_ORG],
        )
      ).rows;

      const orderItems = (
        await client.query<OrderItemRow>(
          `SELECT order_id, product_id, quantity, unit_price::text AS unit_price
           FROM order_items WHERE org_id = $1 ORDER BY order_id, product_id`,
          [DEMO_ORG],
        )
      ).rows;

      // Switch the setting to the target company: from here the policies
      // allow writing only the target's rows.
      await setCompany(client, targetOrg);

      const existing = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [targetOrg],
      );
      if ((existing.rows[0]?.count ?? 0) > 0) {
        await client.query("ROLLBACK");
        console.error(`Company ${targetOrg} already has sales data; nothing copied.`);
        process.exit(1);
      }

      const insertedCustomers = await client.query<{ customer_id: number; email: string }>(
        `INSERT INTO customers (org_id, name, email, city)
         SELECT $1, c.name, c.email, c.city
         FROM unnest($2::text[], $3::text[], $4::text[]) AS c(name, email, city)
         RETURNING customer_id, email`,
        [
          targetOrg,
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
        [targetOrg, categories],
      );
      const categoryIdByName = new Map(
        insertedCategories.rows.map((row) => [row.name, row.category_id]),
      );

      const insertedProducts = await client.query<{ product_id: number; name: string }>(
        `INSERT INTO products (org_id, name, list_price, category_id, description)
         SELECT $1, p.name, p.list_price, p.category_id, p.description
         FROM unnest($2::text[], $3::numeric[], $4::int[], $5::text[])
           AS p(name, list_price, category_id, description)
         RETURNING product_id, name`,
        [
          targetOrg,
          products.map((row) => row.name),
          products.map((row) => row.list_price),
          products.map((row) => categoryIdByName.get(row.category_name)!),
          products.map((row) => row.description),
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
          targetOrg,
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
          targetOrg,
          orderItems.map((row) => row.order_id),
          orderItems.map((row) => productIdByName.get(productNameByOldId.get(row.product_id)!)!),
          orderItems.map((row) => row.quantity),
          orderItems.map((row) => row.unit_price),
        ],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    console.log(`Copied the demo sales data into company ${targetOrg}.`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
