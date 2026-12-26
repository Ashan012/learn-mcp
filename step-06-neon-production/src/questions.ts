import { z } from "zod";

// The ten business questions a client can ask. Each one is a fixed, reviewed
// SQL statement scoped to the caller's company: the model picks a name from
// this list, never writes SQL itself.
export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_by_month",
  "average_order_value",
  "top_cities",
  "product_units_sold",
  "sales_by_quarter",
  "customer_order_counts",
] as const;

export const questionNameSchema = z.enum(QUESTION_NAMES);
export type QuestionName = z.infer<typeof questionNameSchema>;

export type QuestionDef = {
  description: string;
  usesLimit: boolean;
  /** Runs on the normalized tables. $1 is org_id, $2 is the limit. */
  normalized: string;
  /** Runs on staging.flat_sales, unpacking the cells that hold several values. */
  flat: string;
};

// Expands the flat spreadsheet to one product per row so its totals can be
// compared with the normalized tables. $1 is org_id.
const FLAT = `
  WITH flat AS (
    SELECT
      f.org_id, f.order_id, f.order_date,
      f.customer_name, f.customer_email, f.customer_city,
      btrim(parts.product) AS product_name,
      btrim(parts.category) AS product_category,
      btrim(parts.price)::numeric(10, 2) AS unit_price,
      btrim(parts.qty)::integer AS quantity
    FROM staging.flat_sales f,
    LATERAL unnest(
      string_to_array(f.product_name, ','),
      string_to_array(f.product_category, ','),
      string_to_array(f.product_unit_price, ','),
      string_to_array(f.quantity, ',')
    ) AS parts(product, category, price, qty)
    WHERE f.org_id = $1
  )
`;

const FLAT_ORDERS = `
  WITH flat_orders AS (
    SELECT DISTINCT ON (order_id) order_id, org_id, order_date, customer_name, customer_email, customer_city
    FROM staging.flat_sales
    WHERE org_id = $1
    ORDER BY order_id, order_date DESC
  ),
  flat AS (
    SELECT
      f.org_id, f.order_id, f.order_date,
      f.customer_name, f.customer_email, f.customer_city,
      btrim(parts.product) AS product_name,
      btrim(parts.category) AS product_category,
      btrim(parts.price)::numeric(10, 2) AS unit_price,
      btrim(parts.qty)::integer AS quantity
    FROM staging.flat_sales f,
    LATERAL unnest(
      string_to_array(f.product_name, ','),
      string_to_array(f.product_category, ','),
      string_to_array(f.product_unit_price, ','),
      string_to_array(f.quantity, ',')
    ) AS parts(product, category, price, qty)
    WHERE f.org_id = $1
  )
`;

export const QUESTIONS: Record<QuestionName, QuestionDef> = {
  monthly_revenue: {
    description: "Total sales revenue for each month of the year, oldest month first.",
    usesLimit: false,
    normalized: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
    flat: `${FLAT}
      SELECT
        to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY 1
      ORDER BY 1
    `,
  },

  top_products: {
    description: "The best-selling products by revenue, with units sold, highest revenue first.",
    usesLimit: true,
    normalized: `
      SELECT
        p.name AS product,
        c.name AS category,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $2
    `,
    flat: `${FLAT}
      SELECT
        product_name AS product,
        product_category AS category,
        sum(quantity)::int AS units_sold,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY 1, 2
      ORDER BY revenue DESC, product
      LIMIT $2
    `,
  },

  best_customers: {
    description: "The customers who spent the most, with their order count and total revenue.",
    usesLimit: true,
    normalized: `
      SELECT
        cu.name AS customer,
        cu.email AS email,
        cu.city AS city,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.email, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $2
    `,
    flat: `${FLAT}
      SELECT
        customer_name AS customer,
        customer_email AS email,
        min(customer_city) AS city,
        count(DISTINCT order_id)::int AS orders,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY customer_name, customer_email
      ORDER BY revenue DESC, customer
      LIMIT $2
    `,
  },

  revenue_by_category: {
    description: "Total sales revenue for each product category, highest first.",
    usesLimit: false,
    normalized: `
      SELECT
        c.name AS category,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM categories c
      JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
      JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE c.org_id = $1
      GROUP BY c.name
      ORDER BY revenue DESC, category
    `,
    flat: `${FLAT}
      SELECT
        product_category AS category,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY 1
      ORDER BY revenue DESC, category
    `,
  },

  orders_by_month: {
    description: "The number of orders and order lines placed in each month.",
    usesLimit: false,
    normalized: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id)::int AS orders,
        count(*)::int AS items
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
    flat: `${FLAT_ORDERS}
      SELECT
        to_char(date_trunc('month', fo.order_date), 'YYYY-MM') AS month,
        count(DISTINCT fo.order_id)::int AS orders,
        count(*)::int AS items
      FROM flat f
      JOIN flat_orders fo ON fo.order_id = f.order_id
      GROUP BY 1
      ORDER BY 1
    `,
  },

  average_order_value: {
    description: "The average value of an order across the year, and the number of orders.",
    usesLimit: false,
    normalized: `
      SELECT
        round(avg(total)::numeric, 1)::float8 AS average_order_value,
        count(*)::int AS orders
      FROM (
        SELECT order_id, sum(quantity * unit_price) AS total
        FROM order_items
        WHERE org_id = $1
        GROUP BY order_id
      ) per_order
    `,
    flat: `${FLAT}
      SELECT
        round(avg(total)::numeric, 1)::float8 AS average_order_value,
        count(*)::int AS orders
      FROM (
        SELECT order_id, sum(quantity * unit_price) AS total
        FROM flat
        GROUP BY order_id
      ) per_order
    `,
  },

  top_cities: {
    description: "Revenue and customer count for each customer city, highest revenue first.",
    usesLimit: true,
    normalized: `
      SELECT
        cu.city AS city,
        count(DISTINCT cu.customer_id)::int AS customers,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT $2
    `,
    flat: `${FLAT}
      SELECT
        customer_city AS city,
        count(DISTINCT customer_email)::int AS customers,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY 1
      ORDER BY revenue DESC, city
      LIMIT $2
    `,
  },

  product_units_sold: {
    description: "How many units of each product were sold, most sold first.",
    usesLimit: true,
    normalized: `
      SELECT
        p.name AS product,
        sum(oi.quantity)::int AS units_sold
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.name
      ORDER BY units_sold DESC, product
      LIMIT $2
    `,
    flat: `${FLAT}
      SELECT
        product_name AS product,
        sum(quantity)::int AS units_sold
      FROM flat
      GROUP BY 1
      ORDER BY units_sold DESC, product
      LIMIT $2
    `,
  },

  sales_by_quarter: {
    description: "Total sales revenue for each quarter of the year.",
    usesLimit: false,
    normalized: `
      SELECT
        to_char(o.order_date, 'YYYY-"Q"Q') AS quarter,
        round(sum(oi.quantity * oi.unit_price)::numeric, 1)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
    flat: `${FLAT}
      SELECT
        to_char(order_date, 'YYYY-"Q"Q') AS quarter,
        round(sum(quantity * unit_price)::numeric, 1)::float8 AS revenue
      FROM flat
      GROUP BY 1
      ORDER BY 1
    `,
  },

  customer_order_counts: {
    description: "How many orders each customer placed and the date of their latest order.",
    usesLimit: true,
    normalized: `
      SELECT
        cu.name AS customer,
        count(o.order_id)::int AS orders,
        to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order_date
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name
      ORDER BY orders DESC, customer
      LIMIT $2
    `,
    flat: `${FLAT_ORDERS}
      SELECT
        fo.customer_name AS customer,
        count(DISTINCT fo.order_id)::int AS orders,
        to_char(max(fo.order_date), 'YYYY-MM-DD') AS last_order_date
      FROM flat_orders fo
      GROUP BY fo.customer_name
      ORDER BY orders DESC, customer
      LIMIT $2
    `,
  },
};

export const QUESTION_LIST = QUESTION_NAMES.map((name) => ({
  name,
  description: QUESTIONS[name].description,
}));
