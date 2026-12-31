import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { compareDesigns } from "../src/compare";
import { QUESTION_NAMES } from "../src/questions";
import { addPolicyDocument, findProducts, searchSalesPolicy } from "../src/retrieval";
import { createOrder, listOrders, salesSummary } from "../src/sales";
import { testEmbedder } from "../src/test-embedder";

// Row-level security hides another company's rows even when a query forgets
// its org_id filter, so the data matrix in matrix.test.ts cannot catch that
// bug. This check looks at the SQL itself: the business functions send every
// statement through a fake client that records it and returns no rows, and
// each statement that touches a business table must filter org_id against a
// bound parameter ($1, $2, ...). Inserts must name org_id in their column list
// (row-level security's WITH CHECK guards those).

type Captured = { sql: string; params: unknown[] | undefined };

const BUSINESS_TABLE =
  /\b(?:customers|categories|products|orders|order_items|flat_sales|policy_documents|policy_passages)\b/i;
const ORG_PARAM = /\borg_id\s*=\s*\$\d+/i;
const INSERT_WITH_ORG = /\binsert\s+into\s+[\w.]+\s*\(\s*org_id\b/i;

function fakeClient(respond: (sql: string) => Record<string, unknown>[] = () => []) {
  const captured: Captured[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      captured.push({ sql, params });
      const rows = respond(sql);
      return { rows, rowCount: rows.length };
    },
  } as unknown as Client;
  return { client, captured };
}

async function captureToolQueries(): Promise<Captured[]> {
  const all: Captured[] = [];

  const orderReader = fakeClient();
  await listOrders(orderReader.client, "org-check", { limit: 20 });
  await listOrders(orderReader.client, "org-check", {
    from: "2026-01-01",
    to: "2026-12-31",
    customer: "ali",
    product: "chair",
    cursor: { date: "2026-06-01", id: 5 },
    limit: 10,
  });
  all.push(...orderReader.captured);

  const summaryReader = fakeClient();
  for (const groupBy of ["month", "product", "customer"] as const) {
    await salesSummary(summaryReader.client, "org-check", groupBy, 5);
  }
  all.push(...summaryReader.captured);

  const orderWriter = fakeClient((sql) => {
    if (/FROM customers\b/i.test(sql)) {
      return [{ customer_id: 1, name: "Ali Raza", email: "ali.raza@example.pk" }];
    }
    if (/FROM products\b/i.test(sql)) {
      return [{ product_id: 1, name: "Office Chair", list_price: "8500.00" }];
    }
    if (/max\(order_id\)/i.test(sql)) return [{ next_id: 1 }];
    return [];
  });
  await createOrder(orderWriter.client, "org-check", {
    orderDate: "2026-02-01",
    customerEmail: "ali.raza@example.pk",
    items: [{ productName: "Office Chair", quantity: 1 }],
  });
  all.push(...orderWriter.captured);

  const comparison = fakeClient();
  for (const question of QUESTION_NAMES) {
    await compareDesigns(comparison.client, "org-check", question, 5);
  }
  all.push(...comparison.captured);

  const policySearch = fakeClient();
  await searchSalesPolicy(policySearch.client, "org-check", "what is the discount?", testEmbedder);
  all.push(...policySearch.captured);

  const productSearch = fakeClient();
  await findProducts(productSearch.client, "org-check", "a chair", testEmbedder, 5);
  all.push(...productSearch.captured);

  const documentWriter = fakeClient((sql) => {
    if (/FROM public\.policy_documents\b/i.test(sql)) return [{ version: 1 }];
    return [];
  });
  await addPolicyDocument(
    documentWriter.client,
    "org-check",
    "user-check",
    {
      documentId: "discounts",
      title: "Discount Policy",
      content: "1. A first rule.\n2. A second rule.",
    },
    testEmbedder,
  );
  all.push(...documentWriter.captured);

  return all;
}

describe("query check: every business query filters on the company", () => {
  it("records the business queries of every tool that runs SQL", async () => {
    const captured = await captureToolQueries();
    const business = captured.filter(({ sql }) => BUSINESS_TABLE.test(sql));
    expect(business.length).toBeGreaterThanOrEqual(20);
  });

  it("has org_id = $n in every query that reads a business table, and org_id in every insert", async () => {
    const captured = await captureToolQueries();
    const business = captured.filter(({ sql }) => BUSINESS_TABLE.test(sql));
    const offenders: string[] = [];

    for (const { sql } of business) {
      const compact = sql.replace(/\s+/g, " ").trim();
      const isInsert = /^insert\s+into/i.test(compact);
      const ok = isInsert ? INSERT_WITH_ORG.test(compact) : ORG_PARAM.test(compact);
      if (!ok) {
        // Show the start of the statement and its WHERE/GROUP BY tail, where
        // the missing org_id filter would have been.
        const shown =
          compact.length > 220
            ? `${compact.slice(0, 90)} ... ${compact.slice(-130)}`
            : compact;
        offenders.push(shown);
      }
    }

    expect(
      offenders,
      `Business queries without an org_id filter (${offenders.length}):\n${offenders.join("\n")}`,
    ).toEqual([]);
  });
});
