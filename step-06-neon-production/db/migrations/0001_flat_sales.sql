-- The spreadsheet Stockroom's customer sent: one row per order line, with the
-- customer's details and the product's details repeated on every row.
-- Everything except the order number and date arrives as text, the way a
-- spreadsheet export does, and some cells hold more than one value.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_no integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  order_id integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  product_category text NOT NULL,
  product_unit_price text NOT NULL,
  quantity text NOT NULL
);

-- A year of sales: 96 orders spread across 2026, eleven customers and ten
-- products, owned by the demo company until the seed script copies them.
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, product_unit_price, quantity
)
SELECT
  'demo',
  oid,
  DATE '2026-01-01' + ((oid - 1001) * 350 / 95),
  c.name, c.email, c.city,
  p.name, p.category, p.price::text,
  (1 + (oid * 7) % 5)::text
FROM generate_series(1001, 1096) AS oid
JOIN (VALUES
  (1,  'Ali Raza',        'ali.raza@example.pk',      'Karachi'),
  (2,  'Sana Khan',       'sana.khan@example.pk',     'Lahore'),
  (3,  'Hassan Traders',  'hassan@traders.pk',        'Faisalabad'),
  (4,  'Ayesha Siddiqui', 'ayesha.s@example.pk',      'Karachi'),
  (5,  'Bilal Hussain',   'bilal.h@example.pk',       'Multan'),
  (6,  'Fatima Noor',     'fatima.noor@example.pk',   'Peshawar'),
  (7,  'Karachi Foods',   'karachi.foods@example.pk', 'Karachi'),
  (8,  'Sara Malik',      'sara.malik@example.pk',    'Lahore'),
  (9,  'Usman Tariq',     'usman.tariq@example.pk',   'Rawalpindi'),
  (10, 'Green Mart',      'green.mart@example.pk',    'Sialkot'),
  (11, 'Nida Aslam',      'nida.aslam@example.pk',    'Hyderabad')
) AS c(idx, name, email, city)
  ON c.idx = 1 + (oid % 11)
JOIN (VALUES
  (1,  'Office Chair',      'Furniture',    8500),
  (2,  'Desk Lamp',         'Lighting',     2200),
  (3,  'Standing Desk',     'Furniture',    18500),
  (4,  'Filing Cabinet',    'Furniture',    12000),
  (5,  'Ergonomic Keyboard','Electronics',  6500),
  (6,  'Wireless Mouse',    'Electronics',  1800),
  (7,  'Notebook Pack',     'Stationery',   450),
  (8,  'Gel Pen Box',       'Stationery',   600),
  (9,  'Monitor Stand',     'Electronics',  3200),
  (10, 'Whiteboard',        'Office Supplies', 4800)
) AS p(idx, name, category, price)
  ON p.idx = 1 + ((oid * 7) % 10);

-- Ali Raza moved from Lahore to Karachi during the year. Rows written before
-- the move still show the old city, which is the update anomaly.
UPDATE staging.flat_sales
SET customer_city = 'Lahore'
WHERE order_id = 1001;

-- Zubair Ahmed has exactly one order, for one product (the delete anomaly:
-- deleting that order erases the only record of Zubair).
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, product_unit_price, quantity
) VALUES
  ('demo', 1097, DATE '2026-12-18', 'Zubair Ahmed', 'zubair.ahmed@example.pk', 'Islamabad',
   'Ergonomic Keyboard', 'Electronics', '6500', '1');

-- Three rows with several products packed into one cell (a repeating group,
-- which breaks first normal form).
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, product_unit_price, quantity
) VALUES
  ('demo', 2001, DATE '2026-04-12', 'Ali Raza', 'ali.raza@example.pk', 'Karachi',
   'Office Chair, Desk Lamp', 'Furniture, Lighting', '8500, 2200', '1, 2'),
  ('demo', 2002, DATE '2026-08-03', 'Hassan Traders', 'hassan@traders.pk', 'Faisalabad',
   'Standing Desk, Filing Cabinet', 'Furniture, Furniture', '18500, 12000', '1, 1'),
  ('demo', 2003, DATE '2026-10-21', 'Ayesha Siddiqui', 'ayesha.s@example.pk', 'Karachi',
   'Notebook Pack, Gel Pen Box', 'Stationery, Stationery', '450, 600', '5, 2');
