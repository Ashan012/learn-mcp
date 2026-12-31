import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

// Applies db/migrations/*.sql in filename order, once each, and records which
// ones ran in public.schema_migrations. Numbered files are never edited once
// applied: every change is a new file.
//
// `npm run db:migrate` migrates DATABASE_URL (the shared database).
// `npm run db:migrate:all` migrates the shared database and every dedicated
// tenant database listed in ENTERPRISE_DATABASE_URLS (comma-separated), so one
// run brings every tenant database to the same version (book lesson 19.6).
const MIGRATIONS_DIR = join(process.cwd(), "db", "migrations");

async function migrate(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Migration client error:", error.message));
  await client.connect();

  try {
    // Two runners at once would both try to apply the same file.
    await client.query("SELECT pg_advisory_lock(7040501)");

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const applied = new Set(
      (
        await client.query<{ name: string }>("SELECT name FROM public.schema_migrations")
      ).rows.map((row) => row.name),
    );

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql"))
      .sort();

    let ran = 0;
    for (const file of files) {
      if (applied.has(file)) continue;

      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      console.log(`Applying ${file}...`);
      // Schema changes need no company set. Row-level security is forced on
      // every business table, so a migration that reads or writes business
      // rows must set the company for its transaction first, the same way the
      // app does: SELECT set_config('app.tenant_id', $1, true).
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        ran += 1;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    console.log(ran === 0 ? "No migrations to apply." : `Applied ${ran} migration(s).`);
  } finally {
    await client.query("SELECT pg_advisory_unlock(7040501)").catch(() => {});
    await client.end().catch(() => {});
  }
}

function databaseUrls(): string[] {
  const shared = process.env.DATABASE_URL;
  if (!shared) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars or the shell.");
    process.exit(1);
  }
  if (!process.argv.includes("--all")) return [shared];

  const enterprise = (process.env.ENTERPRISE_DATABASE_URLS ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  if (enterprise.length === 0) {
    console.error(
      "ENTERPRISE_DATABASE_URLS is empty. Add each dedicated tenant database's owner connection string, separated by commas.",
    );
    process.exit(1);
  }
  return [shared, ...enterprise];
}

async function main(): Promise<void> {
  const urls = databaseUrls();
  for (const [index, url] of urls.entries()) {
    const label = index === 0 ? "shared database" : `dedicated tenant database ${index}`;
    console.log(`\n--- Migrating ${label} ---`);
    await migrate(url);
  }
  console.log(`\nAll ${urls.length} database(s) are up to date.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
