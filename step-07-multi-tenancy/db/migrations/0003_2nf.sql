-- Second normal form (2NF): in a table with a composite key, every non-key
-- column must depend on the whole key. In sales_1nf the key is
-- (org_id, order_id, product_name):
--   order_date and the customer's details depend on the order only;
--   the product's category and catalog price depend on the product only;
--   only the quantity belongs to the (order, product) pair itself.
-- So the table splits into orders, products and order_items.

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id integer GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  category_name text NOT NULL,
  list_price numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name)
);

-- unit_price is kept on the order line as a copy on purpose: it is the price
-- at the time of sale, a fact about the sale, not the catalog price.
CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

INSERT INTO orders (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, order_date;

INSERT INTO products (org_id, name, category_name, list_price)
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, product_category, product_unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  s.org_id,
  s.order_id,
  p.product_id,
  s.quantity,
  s.product_unit_price
FROM staging.sales_1nf s
JOIN products p ON p.org_id = s.org_id AND p.name = s.product_name;
