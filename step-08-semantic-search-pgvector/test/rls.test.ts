import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Checks the row-level security added by db/migrations/0006_row_level_security.sql
// against the real test database: the catalog says every business table is
// protected, and app_connector (the Worker's role) really sees and writes only
// the company set for its transaction.

const RUN = crypto.randomUUID().slice(0, 8);
const ORG_A = `rls-${RUN}-a`;
const ORG_B = `rls-${RUN}-b`;
const TABLES = [
  "public.company_settings",
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.policy_documents",
  "public.policy_passages",
  "staging.flat_sales",
];

let owner: Client;
let connector: Client;

async function asOwner<T>(orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  await owner.query("BEGIN");
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(owner);
    await owner.query("COMMIT");
    return result;
  } catch (error) {
    await owner.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function asConnector<T>(orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  await connector.query("BEGIN");
  try {
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(connector);
    await connector.query("COMMIT");
    return result;
  } catch (error) {
    await connector.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function seedOrg(orgId: string, label: string): Promise<void> {
  await asOwner(orgId, async (client) => {
    await client.query(
      `INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi')`,
      [orgId, `${label} Buyer`, `${label.toLowerCase()}@example.pk`],
    );
    await client.query(`INSERT INTO categories (org_id, name) VALUES ($1, $2)`, [
      orgId,
      `${label} Category`,
    ]);
    await client.query(
      `INSERT INTO products (org_id, name, list_price, category_id)
       SELECT $1, $2, 1000, category_id FROM categories WHERE org_id = $1`,
      [orgId, `${label} Product`],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_date, customer_id)
       SELECT $1, 1, DATE '2026-02-02', customer_id FROM customers WHERE org_id = $1`,
      [orgId],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, 1, product_id, 2, 1000 FROM products WHERE org_id = $1`,
      [orgId],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_unit_price, quantity)
       VALUES ($1, 1, DATE '2026-02-02', $2, $3, 'Karachi', $4, $5, '1000', '2')`,
      [
        orgId,
        `${label} Buyer`,
        `${label.toLowerCase()}@example.pk`,
        `${label} Product`,
        `${label} Category`,
      ],
    );
  });
}

async function deleteOrg(orgId: string): Promise<void> {
  await asOwner(orgId, async (client) => {
    for (const table of ["order_items", "orders", "products", "categories", "customers"]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  });
}

beforeAll(async () => {
  owner = new Client({ connectionString: env.DATABASE_URL });
  owner.on("error", () => {});
  await owner.connect();

  await seedOrg(ORG_A, "Alpha");
  await seedOrg(ORG_B, "Beta");

  connector = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  connector.on("error", () => {});
  await connector.connect();
});

afterAll(async () => {
  await deleteOrg(ORG_A);
  await deleteOrg(ORG_B);
  await connector.end().catch(() => {});
  await owner.end().catch(() => {});
});

describe("row-level security is enabled and forced on every business table", () => {
  it("has ENABLE and FORCE row level security on all nine tables", async () => {
    const result = await owner.query<{
      table: string;
      rls_enabled: boolean;
      rls_forced: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS table, c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.oid = ANY($1::regclass[])
       ORDER BY 1`,
      [TABLES],
    );

    expect(result.rows.map((row) => row.table).sort()).toEqual([...TABLES].sort());
    for (const row of result.rows) {
      expect(row.rls_enabled, row.table).toBe(true);
      expect(row.rls_forced, row.table).toBe(true);
    }
  });

  it("has one policy for all roles with the same company check in USING and WITH CHECK", async () => {
    const result = await owner.query<{
      table: string;
      polname: string;
      command: string;
      roles: string;
      using_expr: string | null;
      check_expr: string | null;
    }>(
      `SELECT n.nspname || '.' || c.relname AS table, p.polname, p.polcmd::text AS command,
              p.polroles::text AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS using_expr,
              pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
       FROM pg_policy p
       JOIN pg_class c ON c.oid = p.polrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.oid = ANY($1::regclass[])
       ORDER BY 1, 2`,
      [TABLES],
    );

    for (const table of TABLES) {
      const policies = result.rows.filter((row) => row.table === table);
      expect(policies, table).toHaveLength(1);

      const policy = policies[0]!;
      expect(policy.polname, table).toBe("tenant_isolation");
      expect(policy.command, table).toBe("*");
      expect(policy.roles, table).toBe("{0}");
      expect(policy.using_expr, table).toMatch(/org_id\s*=\s*current_setting\('app\.tenant_id'(::text)?,\s*true\)/);
      expect(policy.check_expr, table).toBe(policy.using_expr);
    }
  });
});

describe("app_connector under row-level security", () => {
  it("sees no rows when no company is set", async () => {
    for (const table of ["customers", "orders", "staging.flat_sales"]) {
      const result = await connector.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${table}`,
      );
      expect(result.rows[0]?.count, table).toBe(0);
    }
  });

  it("sees only the company set for the transaction, even with no company filter", async () => {
    await asConnector(ORG_A, async (client) => {
      const orders = await client.query<{ org_id: string }>(
        "SELECT DISTINCT org_id FROM orders ORDER BY org_id",
      );
      expect(orders.rows.map((row) => row.org_id)).toEqual([ORG_A]);

      const customers = await client.query<{ name: string }>(
        "SELECT name FROM customers ORDER BY name",
      );
      expect(customers.rows.map((row) => row.name)).toEqual(["Alpha Buyer"]);
    });

    await asConnector(ORG_B, async (client) => {
      const customers = await client.query<{ name: string }>(
        "SELECT name FROM customers ORDER BY name",
      );
      expect(customers.rows.map((row) => row.name)).toEqual(["Beta Buyer"]);
    });
  });

  it("forgets the company when the transaction ends, so the pooled connection is clean", async () => {
    await asConnector(ORG_A, async (client) => {
      const visible = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders",
      );
      expect(visible.rows[0]?.count).toBe(1);
    });

    const afterCommit = await connector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM orders",
    );
    expect(afterCommit.rows[0]?.count).toBe(0);
  });

  it("refuses to insert a row for another company", async () => {
    await expect(
      asConnector(ORG_A, (client) =>
        client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Sneaky')", [ORG_B]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("refuses to move a row to another company", async () => {
    await expect(
      asConnector(ORG_A, (client) =>
        client.query("UPDATE orders SET org_id = $1, order_id = 999 WHERE org_id = $2", [
          ORG_B,
          ORG_A,
        ]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("cannot delete another company's rows", async () => {
    const deleted = await asConnector(ORG_A, (client) =>
      client.query("DELETE FROM orders WHERE org_id = $1", [ORG_B]),
    );
    expect(deleted.rowCount).toBe(0);

    const stillThere = await asOwner(ORG_B, (client) =>
      client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [ORG_B],
      ),
    );
    expect(stillThere.rows[0]?.count).toBe(1);
  });

  it("can still insert and update rows for its own company", async () => {
    await asConnector(ORG_A, async (client) => {
      await client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Allowed')", [ORG_A]);
      const updated = await client.query(
        "UPDATE categories SET name = 'Renamed' WHERE org_id = $1 AND name = 'Allowed'",
        [ORG_A],
      );
      expect(updated.rowCount).toBe(1);
    });
  });
});
