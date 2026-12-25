-- Third normal form (3NF): no non-key column depends on another non-key
-- column. Two facts still live in the wrong table:
--   orders.customer_name, customer_email and customer_city describe the
--   customer, not the order; each is stored again on every order.
--   products.category_name describes the category, not the product.
-- Move each to the table it describes. customers and categories get their own
-- keys, and orders and products point at them with foreign keys.
--
-- This also settles Ali Raza's two cities: the customer row keeps the city
-- from the latest order, and the old value in earlier rows is gone for good.

CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  email text NOT NULL CHECK (position('@' in email) > 1),
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

-- One row per customer, taking the details from their most recent order.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id, customer_name, customer_email, customer_city
FROM orders
ORDER BY org_id, customer_email, order_date DESC, order_id DESC;

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category_name
FROM products;

ALTER TABLE orders ADD COLUMN customer_id integer;
UPDATE orders o
SET customer_id = c.customer_id
FROM customers c
WHERE c.org_id = o.org_id AND c.email = o.customer_email;

ALTER TABLE orders
  ALTER COLUMN customer_id SET NOT NULL,
  DROP COLUMN customer_name,
  DROP COLUMN customer_email,
  DROP COLUMN customer_city,
  ADD CONSTRAINT orders_customer_fk
    FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id);

ALTER TABLE products ADD COLUMN category_id integer;
UPDATE products p
SET category_id = c.category_id
FROM categories c
WHERE c.org_id = p.org_id AND c.name = p.category_name;

ALTER TABLE products
  ALTER COLUMN category_id SET NOT NULL,
  DROP COLUMN category_name,
  ADD CONSTRAINT products_category_fk
    FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id);
