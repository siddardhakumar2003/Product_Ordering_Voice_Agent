import Database from "better-sqlite3";
import { config } from "./config.js";

let db = null;

export function getDb() {
  if (!db) {
    db = new Database(config.dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
  }
  return db;
}

export function closeDb() {
  db?.close();
  db = null;
}

export const SCHEMA_SQL = `
DROP TABLE IF EXISTS order_lines;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS callbacks;
DROP TABLE IF EXISTS complaints;
DROP TABLE IF EXISTS escalations;
DROP TABLE IF EXISTS calls;
DROP TABLE IF EXISTS retailer_preferred_brands;
DROP TABLE IF EXISTS retailer_preferences;
DROP TABLE IF EXISTS distributor_inventory;
DROP TABLE IF EXISTS purchase_history;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS retailers;
DROP TABLE IF EXISTS call_scenarios;

CREATE TABLE retailers (
  retailer_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  preferred_language TEXT NOT NULL,
  outlet_type TEXT NOT NULL,
  segment TEXT NOT NULL,
  distributor_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  estimated_monthly_sales_inr INTEGER NOT NULL
);

CREATE TABLE products (
  sku_id TEXT PRIMARY KEY,
  brand TEXT NOT NULL,
  product_name TEXT NOT NULL,
  pack_size TEXT NOT NULL,
  category TEXT NOT NULL,
  mrp_inr REAL NOT NULL,
  distributor_billing_price_inr REAL NOT NULL,
  selling_unit TEXT NOT NULL,
  moq_units INTEGER NOT NULL
);

CREATE TABLE purchase_history (
  transaction_id TEXT PRIMARY KEY,
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  order_date TEXT NOT NULL,
  last_order_quantity_units INTEGER NOT NULL,
  previous_order_quantity_units INTEGER NOT NULL,
  average_monthly_quantity_units REAL NOT NULL,
  days_since_last_order INTEGER NOT NULL
);
CREATE INDEX ix_ph_retailer ON purchase_history(retailer_id);
CREATE INDEX ix_ph_retailer_sku ON purchase_history(retailer_id, sku_id);

CREATE TABLE distributor_inventory (
  distributor_id TEXT NOT NULL,
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  available_stock_units INTEGER NOT NULL,
  stock_status TEXT NOT NULL,
  last_updated TEXT NOT NULL,
  PRIMARY KEY (distributor_id, sku_id)
);

CREATE TABLE retailer_preferences (
  retailer_id TEXT PRIMARY KEY REFERENCES retailers(retailer_id),
  preferred_calling_window TEXT NOT NULL,
  preferred_language TEXT NOT NULL,
  preferred_brands TEXT NOT NULL,
  purchase_frequency_days INTEGER NOT NULL,
  typical_order_value_inr REAL NOT NULL,
  cross_sell_opportunity TEXT NOT NULL,
  do_not_call_flag INTEGER NOT NULL
);

CREATE TABLE retailer_preferred_brands (
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  brand TEXT NOT NULL
);
CREATE INDEX ix_rpb_retailer ON retailer_preferred_brands(retailer_id);

CREATE TABLE call_scenarios (
  scenario_id TEXT PRIMARY KEY,
  scenario_name TEXT NOT NULL,
  retailer_statement_or_setup TEXT NOT NULL,
  expected_agent_behaviour TEXT NOT NULL,
  pass_criteria TEXT NOT NULL
);

CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  language_used TEXT,
  status TEXT NOT NULL,
  transcript_json TEXT
);

CREATE TABLE orders (
  order_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  distributor_id TEXT NOT NULL,
  order_value_inr REAL NOT NULL,
  confirmation_status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE order_lines (
  order_line_id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(order_id),
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  quantity_units INTEGER NOT NULL,
  unit_price_inr REAL NOT NULL,
  line_value_inr REAL NOT NULL
);

CREATE TABLE callbacks (
  callback_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  requested_window TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE escalations (
  escalation_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE complaints (
  complaint_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
  details TEXT NOT NULL,
  context TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_complaints_retailer ON complaints(retailer_id);
`;
