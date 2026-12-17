'use strict';

// SQLite database: one file on disk, no separate database server to run.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Each entry runs once, in order. To change the schema later, append a new
// entry — never edit an old one.
const MIGRATIONS = [
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE customers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    phone        TEXT NOT NULL DEFAULT '',
    phone_digits TEXT NOT NULL DEFAULT '',
    email        TEXT NOT NULL DEFAULT '',
    notes        TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX customers_name ON customers(name COLLATE NOCASE);

  CREATE TABLE jobs (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id       INTEGER NOT NULL REFERENCES customers(id),
    device_type       TEXT NOT NULL DEFAULT '',
    brand_model       TEXT NOT NULL DEFAULT '',
    serial_number     TEXT NOT NULL DEFAULT '',
    problem           TEXT NOT NULL DEFAULT '',
    date_received     TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'received',
    status_changed_at TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX jobs_customer ON jobs(customer_id);
  CREATE INDEX jobs_status ON jobs(status);

  CREATE TABLE job_notes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL DEFAULT 'note',
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX job_notes_job ON job_notes(job_id);

  CREATE TABLE invoices (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    number         TEXT NOT NULL UNIQUE,
    customer_id    INTEGER NOT NULL REFERENCES customers(id),
    job_id         INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
    device         TEXT NOT NULL DEFAULT '',
    issue_date     TEXT NOT NULL,
    due_date       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'draft',
    tax_rate       REAL NOT NULL DEFAULT 0,
    tax_labor      INTEGER NOT NULL DEFAULT 1,
    discount_type  TEXT NOT NULL DEFAULT 'amount',
    discount_value REAL NOT NULL DEFAULT 0,
    subtotal       INTEGER NOT NULL DEFAULT 0,
    discount       INTEGER NOT NULL DEFAULT 0,
    tax            INTEGER NOT NULL DEFAULT 0,
    total          INTEGER NOT NULL DEFAULT 0,
    notes          TEXT NOT NULL DEFAULT '',
    emailed_at     TEXT,
    emailed_to     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE INDEX invoices_customer ON invoices(customer_id);
  CREATE INDEX invoices_job ON invoices(job_id);
  CREATE INDEX invoices_status ON invoices(status);

  CREATE TABLE invoice_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    position    INTEGER NOT NULL DEFAULT 0,
    kind        TEXT NOT NULL DEFAULT 'part',
    description TEXT NOT NULL DEFAULT '',
    quantity    REAL NOT NULL DEFAULT 1,
    unit_price  INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX invoice_items_invoice ON invoice_items(invoice_id);

  CREATE TABLE payments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    amount     INTEGER NOT NULL,
    method     TEXT NOT NULL DEFAULT 'cash',
    paid_on    TEXT NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX payments_invoice ON payments(invoice_id);
  CREATE INDEX payments_paid_on ON payments(paid_on);
  `,

  // 2: customers can have a postal address.
  `
  ALTER TABLE customers ADD COLUMN address TEXT NOT NULL DEFAULT '';
  `,

  // 3: Inventory (from Inventory Manager). Money is whole cents, like invoices.
  `
  CREATE TABLE inventory_items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    sku           TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL,
    category      TEXT NOT NULL DEFAULT '',
    location      TEXT NOT NULL DEFAULT '',
    supplier      TEXT NOT NULL DEFAULT '',
    supplier_url  TEXT NOT NULL DEFAULT '',
    datasheet_url TEXT NOT NULL DEFAULT '',
    quantity      REAL NOT NULL DEFAULT 0,
    reorder_level REAL NOT NULL DEFAULT 0,
    unit_cost     INTEGER NOT NULL DEFAULT 0,
    unit_price    INTEGER NOT NULL DEFAULT 0,
    notes         TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX inventory_items_name ON inventory_items(name COLLATE NOCASE);
  CREATE INDEX inventory_items_category ON inventory_items(category COLLATE NOCASE);

  -- Every change to a stock count. item_id is kept even after the item is
  -- deleted (no foreign key) so the history still makes sense; sku and
  -- item_name are copied for the same reason.
  CREATE TABLE stock_movements (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id        INTEGER,
    sku            TEXT NOT NULL,
    item_name      TEXT NOT NULL,
    change         REAL NOT NULL,
    quantity_after REAL NOT NULL,
    kind           TEXT NOT NULL,
    note           TEXT NOT NULL DEFAULT '',
    invoice_id     INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX stock_movements_item ON stock_movements(item_id);
  CREATE INDEX stock_movements_invoice ON stock_movements(invoice_id);

  -- Supplier websites are remembered by supplier name.
  CREATE TABLE suppliers (
    name       TEXT PRIMARY KEY COLLATE NOCASE,
    website    TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  -- One attached datasheet file per item.
  CREATE TABLE item_datasheets (
    item_id     INTEGER PRIMARY KEY REFERENCES inventory_items(id) ON DELETE CASCADE,
    filename    TEXT NOT NULL,
    mime        TEXT NOT NULL DEFAULT 'application/octet-stream',
    size        INTEGER NOT NULL,
    data        BLOB NOT NULL,
    uploaded_at TEXT NOT NULL
  );
  `,

  // 4: Income and expenses (from Ledgerly). Amounts are positive whole cents;
  // the type says which way the money went.
  `
  CREATE TABLE ledger_categories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL CHECK (type IN ('income', 'expense')),
    icon       TEXT NOT NULL DEFAULT '',
    budget     INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX ledger_categories_name ON ledger_categories(type, name COLLATE NOCASE);

  -- Bank accounts and credit cards that statements are imported from.
  CREATE TABLE ledger_accounts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'bank' CHECK (kind IN ('bank', 'card')),
    flip_signs  INTEGER NOT NULL DEFAULT 0,
    csv_mapping TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  -- Repeating bills and income. next_date is the next payment not yet recorded.
  CREATE TABLE ledger_recurring (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    type           TEXT NOT NULL CHECK (type IN ('income', 'expense')),
    category_id    INTEGER REFERENCES ledger_categories(id) ON DELETE SET NULL,
    amount         INTEGER NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    vendor         TEXT NOT NULL DEFAULT '',
    payment_method TEXT NOT NULL DEFAULT '',
    notes          TEXT NOT NULL DEFAULT '',
    frequency      TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
    day            INTEGER NOT NULL DEFAULT 1,
    start_date     TEXT NOT NULL,
    end_date       TEXT,
    next_date      TEXT,
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE TABLE ledger_transactions (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    type           TEXT NOT NULL CHECK (type IN ('income', 'expense')),
    category_id    INTEGER REFERENCES ledger_categories(id) ON DELETE SET NULL,
    amount         INTEGER NOT NULL,
    date           TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    vendor         TEXT NOT NULL DEFAULT '',
    payment_method TEXT NOT NULL DEFAULT '',
    notes          TEXT NOT NULL DEFAULT '',
    recurring_id   INTEGER REFERENCES ledger_recurring(id) ON DELETE SET NULL,
    account_id     INTEGER REFERENCES ledger_accounts(id) ON DELETE SET NULL,
    external_id    TEXT NOT NULL DEFAULT '',
    -- Links to the rest of Office Manager:
    customer_id    INTEGER REFERENCES customers(id) ON DELETE SET NULL,
    payment_id     INTEGER UNIQUE REFERENCES payments(id) ON DELETE CASCADE,
    movement_id    INTEGER UNIQUE REFERENCES stock_movements(id) ON DELETE SET NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE INDEX ledger_transactions_date ON ledger_transactions(date);
  CREATE INDEX ledger_transactions_category ON ledger_transactions(category_id);
  CREATE INDEX ledger_transactions_recurring ON ledger_transactions(recurring_id);
  CREATE INDEX ledger_transactions_account ON ledger_transactions(account_id, external_id);
  CREATE INDEX ledger_transactions_customer ON ledger_transactions(customer_id);

  CREATE TABLE ledger_receipts (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER NOT NULL REFERENCES ledger_transactions(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    mime           TEXT NOT NULL DEFAULT 'application/octet-stream',
    size           INTEGER NOT NULL,
    data           BLOB NOT NULL,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX ledger_receipts_transaction ON ledger_receipts(transaction_id);

  -- "When the bank's description contains <pattern>, use <category>" (or skip the line).
  CREATE TABLE ledger_rules (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    pattern     TEXT NOT NULL,
    category_id INTEGER REFERENCES ledger_categories(id) ON DELETE CASCADE,
    ignore      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  `,

  // 5: Invoice lines can be inventory items, so selling a part takes it out of stock.
  `
  ALTER TABLE invoice_items ADD COLUMN item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL;
  ALTER TABLE invoices ADD COLUMN stock_applied INTEGER NOT NULL DEFAULT 0;
  `,
];

// The standard small-business categories from Ledgerly, added to a new database.
const DEFAULT_LEDGER_CATEGORIES = [
  ['Sales Revenue', 'income', '🛒'],
  ['Service Income', 'income', '🧰'],
  ['Consulting Fees', 'income', '💼'],
  ['Interest Income', 'income', '🏦'],
  ['Refunds & Rebates', 'income', '↩'],
  ['Grants & Subsidies', 'income', '🎗'],
  ['Other Income', 'income', '➕'],
  ['Advertising & Marketing', 'expense', '📣'],
  ['Bank & Merchant Fees', 'expense', '💳'],
  ['Cost of Goods / Inventory', 'expense', '📦'],
  ['Contract Labor', 'expense', '🤝'],
  ['Equipment & Tools', 'expense', '🔨'],
  ['Insurance', 'expense', '🛡'],
  ['Legal & Professional Fees', 'expense', '⚖'],
  ['Meals & Entertainment', 'expense', '🍽'],
  ['Office Supplies', 'expense', '📎'],
  ['Payroll & Wages', 'expense', '👥'],
  ['Rent & Lease', 'expense', '🏢'],
  ['Repairs & Maintenance', 'expense', '🔧'],
  ['Shipping & Postage', 'expense', '🚚'],
  ['Software & Subscriptions', 'expense', '💻'],
  ['Taxes & Licenses', 'expense', '🧾'],
  ['Telephone & Internet', 'expense', '📞'],
  ['Training & Education', 'expense', '🎓'],
  ['Travel', 'expense', '✈'],
  ['Utilities', 'expense', '💡'],
  ['Vehicle & Fuel', 'expense', '⛽'],
  ['Miscellaneous', 'expense', '🗂'],
];

/** Adds the default categories once, the first time the ledger tables exist. */
function seedLedgerCategories(db) {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'ledger_seeded'").get();
  if (done) return;
  const now = new Date().toISOString();
  const insert = db.prepare(
    'INSERT OR IGNORE INTO ledger_categories (name, type, icon, budget, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
  );
  db.exec('BEGIN');
  try {
    for (const [name, type, icon] of DEFAULT_LEDGER_CATEGORIES) insert.run(name, type, icon, now, now);
    db.prepare("INSERT INTO settings (key, value) VALUES ('ledger_seeded', ?)").run(now);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  seedLedgerCategories(db);

  // Prepared statements are cached so each query is compiled only once.
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };

  let depth = 0;
  return {
    raw: db,
    file,
    get: (sql, ...params) => stmt(sql).get(...params),
    all: (sql, ...params) => stmt(sql).all(...params),
    run: (sql, ...params) => stmt(sql).run(...params),
    exec: (sql) => db.exec(sql),
    /** Run fn so that either all of its writes are saved or none are. */
    transaction(fn) {
      if (depth > 0) return fn();
      db.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
}

module.exports = { openDatabase, MIGRATIONS, DEFAULT_LEDGER_CATEGORIES };
