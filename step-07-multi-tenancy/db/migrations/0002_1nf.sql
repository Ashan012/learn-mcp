-- First normal form (1NF): every cell holds one value, and there are no
-- repeating groups. The rows that packed several products into one cell are
-- split into one row per product, and the text prices and quantities become
-- real numbers.
--
-- What still breaks the next forms is on purpose: customer details repeat on
-- every order line (transitive dependency, 3NF), and the key is made of the
-- order and the product together, so order_date and customer details depend
-- on only part of the key (partial dependency, 2NF).

CREATE TABLE staging.sales_1nf (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  product_category text NOT NULL,
  product_unit_price numeric(10, 2) NOT NULL CHECK (product_unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

-- string_to_array splits a cell on ", ". The four unnest calls step through
-- their arrays together, so product, category, price and quantity stay lined
-- up for each row; a one-product cell just yields one row.
INSERT INTO staging.sales_1nf (
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, product_unit_price, quantity
)
SELECT
  f.org_id,
  f.order_id,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(product),
  btrim(category),
  btrim(price)::numeric(10, 2),
  btrim(qty)::integer
FROM staging.flat_sales f,
LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.product_category, ','),
  string_to_array(f.product_unit_price, ','),
  string_to_array(f.quantity, ',')
) AS parts(product, category, price, qty);
