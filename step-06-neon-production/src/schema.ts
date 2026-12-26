import type { Client } from "pg";

export const DESIGN_TABLES = [
  "categories",
  "customers",
  "order_items",
  "orders",
  "products",
] as const;

export type ColumnInfo = { name: string; type: string; nullable: boolean };
export type ForeignKeyInfo = {
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
};
export type TableInfo = {
  name: string;
  columns: ColumnInfo[];
  primaryKey: string[];
  unique: string[][];
  foreignKeys: ForeignKeyInfo[];
  checks: string[];
};
export type SchemaDescription = { tables: TableInfo[] };

type ColumnRow = {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: "YES" | "NO";
  numeric_precision: number | null;
  numeric_scale: number | null;
};

type ConstraintRow = {
  table_name: string;
  kind: string;
  columns: string[];
  ref_table: string | null;
  ref_columns: string[] | null;
  definition: string;
};

function displayType(row: ColumnRow): string {
  if (row.data_type === "numeric" && row.numeric_precision !== null) {
    return `numeric(${row.numeric_precision},${row.numeric_scale ?? 0})`;
  }
  return row.data_type;
}

/**
 * Reads the live design from Postgres: tables, columns and keys only, no
 * sample rows, so the result stays small as the schema grows.
 */
export async function describeSchema(client: Client): Promise<SchemaDescription> {
  const columns = await client.query<ColumnRow>(
    `SELECT table_name, column_name, data_type, is_nullable,
            numeric_precision, numeric_scale
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [[...DESIGN_TABLES]],
  );

  const constraints = await client.query<ConstraintRow>(
    `SELECT
       c.conrelid::regclass::text AS table_name,
       c.contype::text AS kind,
       array_agg(a.attname::text ORDER BY k.ord) AS columns,
       CASE WHEN c.confrelid <> 0 THEN c.confrelid::regclass::text END AS ref_table,
       array_agg(af.attname::text ORDER BY k.ord) FILTER (WHERE c.confrelid <> 0) AS ref_columns,
       pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     LEFT JOIN LATERAL unnest(c.confkey) WITH ORDINALITY AS kf(attnum, ord) ON kf.ord = k.ord
     LEFT JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = kf.attnum
     WHERE c.connamespace = 'public'::regnamespace
       AND c.conrelid = ANY($1::regclass[])
       AND c.contype IN ('p', 'u', 'f', 'c')
     GROUP BY c.oid, c.conrelid, c.contype, c.confrelid
     ORDER BY table_name, kind, columns`,
    [DESIGN_TABLES.map((table) => `public.${table}`)],
  );

  const tables: TableInfo[] = DESIGN_TABLES.map((name) => {
    const tableColumns = columns.rows
      .filter((row) => row.table_name === name)
      .map((row) => ({
        name: row.column_name,
        type: displayType(row),
        nullable: row.is_nullable === "YES",
      }));

    const own = constraints.rows.filter((row) => row.table_name === name);
    return {
      name,
      columns: tableColumns,
      primaryKey: own.find((row) => row.kind === "p")?.columns ?? [],
      unique: own.filter((row) => row.kind === "u").map((row) => row.columns),
      foreignKeys: own
        .filter((row) => row.kind === "f" && row.ref_table && row.ref_columns)
        .map((row) => ({
          columns: row.columns,
          referencesTable: row.ref_table as string,
          referencesColumns: row.ref_columns as string[],
        })),
      checks: own.filter((row) => row.kind === "c").map((row) => row.definition),
    };
  });

  return { tables };
}
