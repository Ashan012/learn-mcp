import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Checks the connector role created by db/migrations/0005_roles.sql against
// Postgres's own catalog on the test database (DATABASE_URL in .dev.vars).

const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.policy_documents",
  "public.policy_passages",
];

let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
});

afterAll(async () => {
  await client.end().catch(() => {});
});

describe("app_connector role", () => {
  it("exists as a login role with no BYPASSRLS and no superuser powers", async () => {
    const result = await client.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
      rolcanlogin: boolean;
    }>(
      `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolcanlogin
       FROM pg_roles
       WHERE rolname = 'app_connector'`,
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: true,
    });
  });

  it("is not a member of neon_superuser", async () => {
    const result = await client.query<{ memberships: number }>(
      `SELECT count(*)::int AS memberships
       FROM pg_auth_members m
       JOIN pg_roles granted ON granted.oid = m.roleid
       JOIN pg_roles member ON member.oid = m.member
       WHERE granted.rolname = 'neon_superuser'
         AND member.rolname = 'app_connector'`,
    );

    expect(result.rows[0]?.memberships).toBe(0);
  });

  it("can read and write rows in every business table, and cannot truncate any of them", async () => {
    for (const table of BUSINESS_TABLES) {
      const result = await client.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(
        `SELECT
           has_table_privilege('app_connector', $1, 'SELECT') AS can_select,
           has_table_privilege('app_connector', $1, 'INSERT') AS can_insert,
           has_table_privilege('app_connector', $1, 'UPDATE') AS can_update,
           has_table_privilege('app_connector', $1, 'DELETE') AS can_delete,
           has_table_privilege('app_connector', $1, 'TRUNCATE') AS can_truncate`,
        [table],
      );

      expect(result.rows[0], table).toEqual({
        can_select: true,
        can_insert: true,
        can_update: true,
        can_delete: true,
        can_truncate: false,
      });
    }
  });

  it("cannot change the schema or reach owner-only tables", async () => {
    const result = await client.query<{
      schema_create: boolean;
      database_create: boolean;
      flat_select: boolean;
      flat_insert: boolean;
      legacy_select: boolean;
      migrations_select: boolean;
    }>(
      `SELECT
         has_schema_privilege('app_connector', 'public', 'CREATE') AS schema_create,
         has_database_privilege('app_connector', current_database(), 'CREATE') AS database_create,
         has_table_privilege('app_connector', 'staging.flat_sales', 'SELECT') AS flat_select,
         has_table_privilege('app_connector', 'staging.flat_sales', 'INSERT') AS flat_insert,
         has_table_privilege('app_connector', 'staging.sales_1nf', 'SELECT') AS legacy_select,
         has_table_privilege('app_connector', 'public.schema_migrations', 'SELECT') AS migrations_select`,
    );

    expect(result.rows[0]).toEqual({
      schema_create: false,
      database_create: false,
      flat_select: true,
      flat_insert: false,
      legacy_select: false,
      migrations_select: false,
    });
  });
});
