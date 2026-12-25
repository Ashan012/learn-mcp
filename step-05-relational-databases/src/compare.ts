import type { Client } from "pg";
import { QUESTIONS, type QuestionName } from "./questions";

export type Row = Record<string, string | number>;

export type Difference = {
  key: string;
  field: string;
  flat: string | number | null;
  normalized: string | number | null;
};

export type Anomaly = {
  type: string;
  description: string;
  evidence: string;
};

export type DesignComparison = {
  question: QuestionName;
  rowsMatch: boolean;
  normalized: Row[];
  flat: Row[];
  differences: Difference[];
  anomalies: Anomaly[];
};

function keyOf(row: Row): string {
  const first = Object.values(row)[0];
  return String(first ?? "");
}

function differs(a: string | number | null, b: string | number | null): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) > 0.05;
  return a !== b;
}

function compareRows(normalized: Row[], flat: Row[]): Difference[] {
  const differences: Difference[] = [];
  const normByKey = new Map(normalized.map((row) => [keyOf(row), row]));
  const flatByKey = new Map(flat.map((row) => [keyOf(row), row]));

  const keys = new Set([...normByKey.keys(), ...flatByKey.keys()]);
  for (const key of [...keys].sort()) {
    const n = normByKey.get(key);
    const f = flatByKey.get(key);

    if (!n) {
      differences.push({ key, field: "(row)", flat: "present", normalized: null });
      continue;
    }
    if (!f) {
      differences.push({ key, field: "(row)", flat: null, normalized: "present" });
      continue;
    }

    const fields = new Set([...Object.keys(n), ...Object.keys(f)]);
    for (const field of fields) {
      if (field === key) continue;
      const nv = n[field] ?? null;
      const fv = f[field] ?? null;
      if (differs(fv, nv)) {
        differences.push({ key, field, flat: fv, normalized: nv });
      }
    }
  }
  return differences;
}

async function findAnomalies(client: Client, orgId: string): Promise<Anomaly[]> {
  const anomalies: Anomaly[] = [];

  const multi = await client.query<{ rows: number }>(
    `SELECT count(*)::int AS rows
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name LIKE '%,%'`,
    [orgId],
  );
  const multiCount = multi.rows[0]?.rows ?? 0;
  anomalies.push({
    type: "repeating_group",
    description:
      "Some spreadsheet cells hold several products, which breaks first normal form. The normalized tables store one row per product.",
    evidence: `${multiCount} flat row(s) with more than one product in a cell`,
  });

  const repeats = await client.query<{ flat_rows: number; customer_rows: number }>(
    `SELECT
       (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_rows,
       (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customer_rows`,
    [orgId],
  );
  const repeated = repeats.rows[0];
  if (repeated) {
    anomalies.push({
      type: "repeated_customer_facts",
      description:
        "The flat table repeats each customer's name, email and city on every order line, so one change must touch many rows.",
      evidence: `customer details appear on ${repeated.flat_rows} flat row(s) but in ${repeated.customer_rows} customer row(s)`,
    });
  }

  const cities = await client.query<{ email: string; flat_cities: string[]; normalized_city: string | null }>(
    `SELECT
       f.customer_email AS email,
       array_agg(DISTINCT f.customer_city ORDER BY f.customer_city) AS flat_cities,
       (SELECT c.city FROM customers c WHERE c.org_id = $1 AND c.email = f.customer_email) AS normalized_city
     FROM staging.flat_sales f
     WHERE f.org_id = $1
     GROUP BY f.customer_email
     HAVING count(DISTINCT f.customer_city) > 1`,
    [orgId],
  );
  for (const row of cities.rows) {
    anomalies.push({
      type: "conflicting_city",
      description:
        "An update anomaly: the same customer has two cities in the flat table. In the normalized design the city is stored once, in customers.",
      evidence: `${row.email}: flat has ${row.flat_cities.join(" and ")}; normalized has ${row.normalized_city ?? "none"}`,
    });
  }

  const singleRowCustomers = await client.query<{ customer_name: string }>(
    `SELECT customer_name
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_name, customer_email
     HAVING count(*) = 1
     ORDER BY customer_name`,
    [orgId],
  );
  if (singleRowCustomers.rows.length > 0) {
    anomalies.push({
      type: "delete_anomaly",
      description:
        "Deleting a customer's only order line also deletes every fact about the customer. In the normalized design the customer row stays in customers.",
      evidence: `customer(s) with a single flat row: ${singleRowCustomers.rows
        .map((row) => row.customer_name)
        .join(", ")}`,
    });
  }

  const catalog = await client.query<{ products: number; customers: number }>(
    `SELECT
       (SELECT count(*)::int FROM products WHERE org_id = $1) AS products,
       (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers`,
    [orgId],
  );
  const counts = catalog.rows[0];
  if (counts) {
    anomalies.push({
      type: "insert_anomaly",
      description:
        "In the flat table a new customer or product cannot be recorded until they place or receive an order, because the order line is the only place they exist. The normalized tables have their own rows.",
      evidence: `${counts.customers} customer row(s) and ${counts.products} product row(s) exist independently of orders`,
    });
  }

  return anomalies;
}

/** Runs one question against both designs for one company and explains any gap. */
export async function compareDesigns(
  client: Client,
  orgId: string,
  question: QuestionName,
  limit: number,
): Promise<DesignComparison> {
  const def = QUESTIONS[question];
  const params = def.usesLimit ? [orgId, limit] : [orgId];

  const normalized = (await client.query<Row>(def.normalized, params)).rows;
  const flat = (await client.query<Row>(def.flat, params)).rows;
  const differences = compareRows(normalized, flat);

  return {
    question,
    rowsMatch: differences.length === 0,
    normalized,
    flat,
    differences,
    anomalies: await findAnomalies(client, orgId),
  };
}
