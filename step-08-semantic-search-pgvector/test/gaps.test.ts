import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseError } from "../src/server";

// Checks the gaps from book lesson 19.10 that row-level security does not
// cover: TRUNCATE, SECURITY DEFINER functions, owner-rights views and
// materialized views, and rows leaking through errors or logs. The migration
// is db/migrations/0007_close_rls_gaps.sql.

let owner: Client;

beforeAll(async () => {
  owner = new Client({ connectionString: env.DATABASE_URL });
  owner.on("error", () => {});
  await owner.connect();
});

afterAll(async () => {
  await owner.end().catch(() => {});
});

describe("TRUNCATE", () => {
  it("is not granted to either app_connector or any table's owner", async () => {
    const result = await owner.query<{
      table_name: string;
      owner_name: string;
      connector_truncate: boolean;
      owner_truncate: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS table_name,
              pg_get_userbyid(c.relowner) AS owner_name,
              has_table_privilege('app_connector', c.oid, 'TRUNCATE') AS connector_truncate,
              has_table_privilege(pg_get_userbyid(c.relowner), c.oid, 'TRUNCATE') AS owner_truncate
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging')
         AND c.relkind IN ('r', 'p')
       ORDER BY 1`,
    );

    expect(result.rows.length).toBeGreaterThan(0);
    for (const row of result.rows) {
      expect(row.connector_truncate, `${row.table_name} (app_connector)`).toBe(false);
      expect(row.owner_truncate, `${row.table_name} (${row.owner_name})`).toBe(false);
    }
  });
});

describe("SECURITY DEFINER functions", () => {
  it("leaves no function in the business schemas executable by PUBLIC or app_connector", async () => {
    const result = await owner.query<{
      signature: string;
      security_definer: boolean;
      public_execute: boolean;
      connector_execute: boolean;
    }>(
      `SELECT n.nspname || '.' || p.proname || '(' ||
                pg_get_function_identity_arguments(p.oid) || ')' AS signature,
              p.prosecdef AS security_definer,
              EXISTS (
                SELECT 1
                FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
              ) AS public_execute,
              has_function_privilege('app_connector', p.oid, 'EXECUTE') AS connector_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'staging')
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'
         )
       ORDER BY 1`,
    );

    for (const row of result.rows) {
      expect(row.public_execute, `${row.signature} by PUBLIC`).toBe(false);
      expect(row.connector_execute, `${row.signature} by app_connector`).toBe(false);
      if (row.security_definer) {
        expect(row.connector_execute, `${row.signature} is SECURITY DEFINER`).toBe(false);
      }
    }
  });

  it("keeps a newly created SECURITY DEFINER function out of the connector's reach", async () => {
    await owner.query("BEGIN");
    try {
      await owner.query(
        `CREATE FUNCTION public.gap_test_secret() RETURNS text
         LANGUAGE sql SECURITY DEFINER AS $fn$ SELECT 'secret' $fn$`,
      );
      const result = await owner.query<{
        connector_execute: boolean;
        public_execute: boolean;
      }>(
        `SELECT has_function_privilege('app_connector', p.oid, 'EXECUTE') AS connector_execute,
                EXISTS (
                  SELECT 1
                  FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS a
                  WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
                ) AS public_execute
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'gap_test_secret'`,
      );

      expect(result.rows[0]).toEqual({
        connector_execute: false,
        public_execute: false,
      });
    } finally {
      await owner.query("ROLLBACK").catch(() => {});
    }
  });
});

describe("views and materialized views", () => {
  it("leaves no view reachable by app_connector unless it is security_invoker, and no materialized view reachable at all", async () => {
    const result = await owner.query<{
      relation: string;
      kind: string;
      security_invoker: boolean;
      connector_select: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS relation,
              c.relkind::text AS kind,
              coalesce(
                (SELECT option_value FROM pg_options_to_table(c.reloptions)
                 WHERE option_name = 'security_invoker'),
                'false'
              )::boolean AS security_invoker,
              has_table_privilege('app_connector', c.oid, 'SELECT') AS connector_select
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging')
         AND c.relkind IN ('v', 'm')
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e'
         )
       ORDER BY 1`,
    );

    for (const row of result.rows) {
      expect(row.connector_select, `${row.relation} reachable by app_connector`).toBe(false);
      if (row.kind === "v") {
        expect(row.security_invoker, `${row.relation} runs as its owner`).toBe(true);
      }
    }
  });

  it("keeps a newly created view and materialized view away from the connector", async () => {
    await owner.query("BEGIN");
    try {
      await owner.query(
        "CREATE VIEW public.gap_test_view AS SELECT org_id FROM public.orders",
      );
      await owner.query(
        "CREATE MATERIALIZED VIEW public.gap_test_matview AS SELECT 1 AS one",
      );
      const result = await owner.query<{
        view_select: boolean;
        matview_select: boolean;
      }>(
        `SELECT has_table_privilege('app_connector', 'public.gap_test_view', 'SELECT') AS view_select,
                has_table_privilege('app_connector', 'public.gap_test_matview', 'SELECT') AS matview_select`,
      );

      expect(result.rows[0]).toEqual({ view_select: false, matview_select: false });
    } finally {
      await owner.query("ROLLBACK").catch(() => {});
    }
  });
});

describe("database errors keep rows out of replies and logs", () => {
  it("returns a generic message and logs only the error code", () => {
    const leaked = Object.assign(
      new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'),
      {
        code: "23505",
        detail: "Key (org_id, email)=(org-a, ali.raza@example.pk) already exists.",
      },
    );
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });

    try {
      const reply = databaseError(leaked);
      const text = reply.content[0]?.text ?? "";
      const log = logged.join(" ");

      expect(reply.isError).toBe(true);
      expect(text).not.toContain("ali.raza@example.pk");
      expect(text).not.toContain("23505");
      expect(log).toContain("23505");
      expect(log).not.toContain("ali.raza@example.pk");
      expect(log).not.toContain("duplicate key");
    } finally {
      spy.mockRestore();
    }
  });
});
