import type { Client } from "pg";
import { QUESTIONS } from "./questions";

export type SalesRow = Record<string, string | number>;

export type SalesOrderRow = {
  order_id: number;
  order_date: string;
  customer: string;
  customer_email: string;
  items: number;
  units: number;
  total: number;
};

export type OrderCursor = { date: string; id: number };

export type OrderListInput = {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  cursor?: OrderCursor;
  limit: number;
};

export type OrderListResult = {
  orders: SalesOrderRow[];
  nextCursor: string | null;
  hasMore: boolean;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A cursor names the last order of a page: its date and id. The string is an
 * opaque token for the model, so only this module builds or reads it, and a
 * malformed one fails cleanly instead of reaching SQL.
 */
export function encodeOrderCursor(cursor: OrderCursor): string {
  const json = JSON.stringify({ d: cursor.date, i: cursor.id });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeOrderCursor(value: string): OrderCursor | null {
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const parsed: unknown = JSON.parse(atob(base64));
    if (typeof parsed !== "object" || parsed === null) return null;

    const { d, i } = parsed as { d?: unknown; i?: unknown };
    if (typeof d !== "string" || !DATE_PATTERN.test(d)) return null;
    if (typeof i !== "number" || !Number.isInteger(i)) return null;

    return { date: d, id: i };
  } catch {
    return null;
  }
}

/**
 * Returns one page of orders, newest first, with a per-order summary instead
 * of its whole line list so the result stays small. Pages use keyset
 * pagination on (order_date, order_id): the cursor points at the last row of
 * the previous page, so inserts or deletes between pages neither skip nor
 * repeat a row.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  input: OrderListInput,
): Promise<OrderListResult> {
  const params: Array<string | number> = [orgId];
  const where: string[] = ["o.org_id = $1"];

  if (input.from) {
    params.push(input.from);
    where.push(`o.order_date >= $${params.length}::date`);
  }
  if (input.to) {
    params.push(input.to);
    where.push(`o.order_date <= $${params.length}::date`);
  }
  if (input.customer) {
    params.push(input.customer.toLowerCase());
    const p = `$${params.length}`;
    where.push(
      `(strpos(lower(cu.name), ${p}) > 0 OR strpos(lower(cu.email), ${p}) > 0)`,
    );
  }
  if (input.product) {
    params.push(input.product.toLowerCase());
    const p = `$${params.length}`;
    where.push(`EXISTS (
      SELECT 1
      FROM order_items x
      JOIN products pr ON pr.org_id = x.org_id AND pr.product_id = x.product_id
      WHERE x.org_id = o.org_id
        AND x.order_id = o.order_id
        AND strpos(lower(pr.name), ${p}) > 0
    )`);
  }
  if (input.cursor) {
    params.push(input.cursor.date, input.cursor.id);
    where.push(
      `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length}::int)`,
    );
  }

  // One extra row tells us whether another page exists without a count query.
  params.push(input.limit + 1);
  const limitParam = `$${params.length}`;

  const result = await client.query<SalesOrderRow>(
    `SELECT
       o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       cu.name AS customer,
       cu.email AS customer_email,
       count(oi.product_id)::int AS items,
       coalesce(sum(oi.quantity), 0)::int AS units,
       round(coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric, 2)::float8 AS total
     FROM orders o
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${where.join("\n       AND ")}
     GROUP BY o.org_id, o.order_id, o.order_date, cu.customer_id, cu.name, cu.email
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT ${limitParam}`,
    params,
  );

  const hasMore = result.rows.length > input.limit;
  const orders = hasMore ? result.rows.slice(0, input.limit) : result.rows;
  const last = orders[orders.length - 1];
  const nextCursor =
    hasMore && last ? encodeOrderCursor({ date: last.order_date, id: last.order_id }) : null;

  return { orders, nextCursor, hasMore };
}

export type SummaryGroupBy = "month" | "product" | "customer";

// Each summary is the same fixed, reviewed query behind answer_business_question,
// so the two tools can never disagree about a number.
const SUMMARY_QUESTIONS = {
  month: { question: "monthly_revenue", usesLimit: false },
  product: { question: "top_products", usesLimit: true },
  customer: { question: "best_customers", usesLimit: true },
} as const satisfies Record<SummaryGroupBy, { question: keyof typeof QUESTIONS; usesLimit: boolean }>;

export async function salesSummary(
  client: Client,
  orgId: string,
  groupBy: SummaryGroupBy,
  limit: number,
): Promise<SalesRow[]> {
  const spec = SUMMARY_QUESTIONS[groupBy];
  const def = QUESTIONS[spec.question];
  const params = spec.usesLimit ? [orgId, limit] : [orgId];
  const result = await client.query<SalesRow>(def.normalized, params);
  return result.rows;
}

export type CreateOrderItemInput = { productName: string; quantity: number };

export type CreateOrderInput = {
  orderDate: string;
  customerEmail: string;
  items: CreateOrderItemInput[];
};

export type CreatedOrder = {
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

/**
 * The input named a customer or product that does not exist in the caller's
 * company, or is otherwise unusable. Its message is safe to show the model
 * and tells it how to retry; the database is unchanged.
 */
export class OrderInputError extends Error {}

/**
 * Records one order with all its lines in one transaction: either the order
 * and every line are saved, or nothing is. The caller runs it inside
 * forTenant's transaction, so the company is set and any error rolls the
 * whole order back. The unit price is copied from the product's current list
 * price, the same copy-on-purpose design as step 5, so a later price change
 * never rewrites past sales.
 */
export async function createOrder(
  client: Client,
  orgId: string,
  input: CreateOrderInput,
): Promise<CreatedOrder> {
  const customerEmail = input.customerEmail.toLowerCase();
  const wanted = input.items.map((item) => item.productName.toLowerCase());

  // The next order number is max + 1 per company. The lock serialises order
  // creation for this one company until the transaction ends, so two
  // simultaneous calls cannot pick the same number and collide on the key.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1::text))", [orgId]);

  const customerResult = await client.query<{
    customer_id: number;
    name: string;
    email: string;
  }>(
    `SELECT customer_id, name, email
     FROM customers
     WHERE org_id = $1 AND lower(email) = $2`,
    [orgId, customerEmail],
  );
  const customer = customerResult.rows[0];
  if (!customer) {
    throw new OrderInputError(
      `No customer with email "${input.customerEmail}" exists for this company. Check the email with list_orders or get_sales_summary (by customer) and try again.`,
    );
  }

  const productResult = await client.query<{
    product_id: number;
    name: string;
    list_price: string;
  }>(
    `SELECT product_id, name, list_price
     FROM products
     WHERE org_id = $1 AND lower(name) = ANY($2::text[])
     ORDER BY product_id`,
    [orgId, wanted],
  );

  const byName = new Map<string, (typeof productResult.rows)[number]>();
  for (const product of productResult.rows) {
    const key = product.name.toLowerCase();
    if (byName.has(key)) {
      throw new OrderInputError(
        `More than one product is named "${product.name}", so the order line is ambiguous. Ask your company admin to give the products distinct names.`,
      );
    }
    byName.set(key, product);
  }

  const missing = input.items
    .filter((item) => !byName.has(item.productName.toLowerCase()))
    .map((item) => item.productName);
  if (missing.length > 0) {
    throw new OrderInputError(
      `Unknown product(s) for this company: ${missing.join(", ")}. Check the product names with get_sales_summary (by product) and try again.`,
    );
  }

  const nextResult = await client.query<{ next_id: number }>(
    `SELECT coalesce(max(order_id), 0) + 1 AS next_id
     FROM orders
     WHERE org_id = $1`,
    [orgId],
  );
  const orderId = nextResult.rows[0]?.next_id;
  if (orderId === undefined) {
    throw new Error("Could not allocate an order number.");
  }

  await client.query(
    `INSERT INTO orders (org_id, order_id, order_date, customer_id)
     VALUES ($1, $2, $3::date, $4)`,
    [orgId, orderId, input.orderDate, customer.customer_id],
  );

  const lines = input.items.map((item) => {
    const product = byName.get(item.productName.toLowerCase())!;
    const unitPrice = Number(product.list_price);
    return {
      productId: product.product_id,
      product: product.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal: Math.round(item.quantity * unitPrice * 100) / 100,
    };
  });

  await client.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, line.product_id, line.quantity, line.unit_price
     FROM unnest($3::int[], $4::int[], $5::numeric[]) AS line(product_id, quantity, unit_price)`,
    [
      orgId,
      orderId,
      lines.map((line) => line.productId),
      lines.map((line) => line.quantity),
      lines.map((line) => line.unitPrice.toFixed(2)),
    ],
  );

  const total = Math.round(lines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;
  return {
    orderId,
    orderDate: input.orderDate,
    customer: {
      customerId: customer.customer_id,
      name: customer.name,
      email: customer.email,
    },
    items: lines,
    total,
  };
}
