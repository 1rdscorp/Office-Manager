'use strict';

// How the parts of Office Manager work together: stock follows invoices,
// payments become income, stock purchases become expenses, and backups,
// restores and imports from the three old apps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { startApp } = require('./helpers');

const now = new Date().toISOString();

function addItem(db, { sku, name, quantity, price = 1000, cost = 400 }) {
  const r = db.run(
    `INSERT INTO inventory_items (sku, name, quantity, reorder_level, unit_cost, unit_price, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
    sku,
    name,
    quantity,
    cost,
    price,
    now,
    now
  );
  return Number(r.lastInsertRowid);
}

async function newInvoice(t) {
  await t.post('/customers', { name: 'Ada Lovelace', phone: '555 0100', email: 'ada@example.com' });
  const customer = t.db.get('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
  await t.get(`/customers/${customer.id}`);
  const res = await t.post('/invoices', { customer_id: String(customer.id) });
  return Number(/\/invoices\/(\d+)\/edit/.exec(res.location)[1]);
}

function saveLines(t, id, lines) {
  const fields = {
    device: '',
    issue_date: '2026-11-02',
    due_date: '2099-11-16',
    tax_rate: '0',
    discount_type: 'amount',
    discount_value: '0',
    notes: '',
  };
  lines.forEach((line, i) => {
    fields[`items[${i}][kind]`] = line.kind || 'part';
    fields[`items[${i}][description]`] = line.description;
    fields[`items[${i}][quantity]`] = String(line.quantity);
    fields[`items[${i}][unit_price]`] = String(line.price);
    if (line.item_id) fields[`items[${i}][item_id]`] = String(line.item_id);
  });
  return t.post(`/invoices/${id}`, fields);
}

const stock = (t, id) => t.db.get('SELECT quantity FROM inventory_items WHERE id = ?', id).quantity;

test('parts sold on an invoice come out of stock once it is sent, and go back if it is not', async () => {
  const t = await startApp();
  try {
    await t.signUp();
    const screen = addItem(t.db, { sku: 'SCR-1', name: 'Screen', quantity: 10, price: 8000 });
    const battery = addItem(t.db, { sku: 'BAT-1', name: 'Battery', quantity: 1, price: 3000 });
    const id = await newInvoice(t);

    // The search used by the invoice editor finds stock items.
    const found = JSON.parse((await t.get('/api/inventory/search?q=scr')).body);
    assert.equal(found[0].sku, 'SCR-1');

    await saveLines(t, id, [
      { description: 'Screen', quantity: 2, price: '80', item_id: screen },
      { description: 'Battery', quantity: 3, price: '30', item_id: battery },
      { kind: 'labor', description: 'Fitting', quantity: 1, price: '50', item_id: screen }, // labor never links
    ]);
    const lines = t.db.all('SELECT kind, item_id FROM invoice_items WHERE invoice_id = ? ORDER BY position', id);
    assert.deepEqual(
      lines.map((l) => l.item_id),
      [screen, battery, null]
    );
    assert.equal(stock(t, screen), 10, 'a draft takes nothing');

    await t.post(`/invoices/${id}/status`, { status: 'sent' });
    assert.equal(stock(t, screen), 8);
    assert.equal(stock(t, battery), -2, 'selling more than is in stock is allowed, and shows as negative');
    const sold = t.db.all("SELECT * FROM stock_movements WHERE invoice_id = ? AND kind = 'sold'", id);
    assert.equal(sold.length, 2);

    // Editing the lines of a sent invoice adjusts by the difference only.
    await saveLines(t, id, [{ description: 'Screen', quantity: 3, price: '80', item_id: screen }]);
    assert.equal(stock(t, screen), 7);
    assert.equal(stock(t, battery), 1, 'removed line goes back to stock');

    // The item page shows the sale.
    const activity = await t.get('/inventory/activity');
    assert.match(activity.body, /INV-1001/);

    // Back to draft puts everything back; sending again takes it again.
    await t.post(`/invoices/${id}/status`, { status: 'draft' });
    assert.equal(stock(t, screen), 10);
    await t.post(`/invoices/${id}/status`, { status: 'sent' });
    assert.equal(stock(t, screen), 7);

    // Deleting the invoice returns the parts.
    await t.post(`/invoices/${id}/delete`);
    assert.equal(stock(t, screen), 10);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM invoices').n, 0);
  } finally {
    await t.close();
  }
});

test('invoice payments become income, and removing the payment removes it', async () => {
  const t = await startApp();
  try {
    await t.signUp();
    const id = await newInvoice(t);
    await saveLines(t, id, [{ kind: 'labor', description: 'Repair', quantity: 1, price: '120' }]);
    await t.post(`/invoices/${id}/status`, { status: 'sent' });

    await t.post(`/invoices/${id}/payments`, { amount: '100', method: 'card', paid_on: '2026-11-05', note: '' });
    let income = t.db.all('SELECT t.*, c.name AS category FROM ledger_transactions t JOIN ledger_categories c ON c.id = t.category_id');
    assert.equal(income.length, 1);
    assert.equal(income[0].type, 'income');
    assert.equal(income[0].amount, 10000);
    assert.equal(income[0].date, '2026-11-05');
    assert.equal(income[0].category, 'Service Income');
    assert.equal(income[0].vendor, 'Ada Lovelace');
    assert.equal(income[0].payment_method, 'Card');
    assert.match(income[0].description, /INV-1001/);

    // It shows in the money list and the money totals.
    const list = await t.get('/money?period=all');
    assert.equal(list.status, 200);
    assert.match(list.body, /INV-1001/);
    assert.equal(t.app.ctx.ledger.totals('2026-11-01', '2026-11-30').income, 10000);

    // The entry belongs to the payment: it can not be deleted on its own.
    await t.post(`/money/${income[0].id}/delete`);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n, 1);

    const payment = t.db.get('SELECT id FROM payments');
    await t.post(`/invoices/${id}/payments/${payment.id}/delete`);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n, 0);

    // Switched off: payments stay out of income. Switched back on: they are added.
    const other = t.db.get("SELECT id FROM ledger_categories WHERE name = 'Sales Revenue'").id;
    await t.get('/settings');
    await t.post('/settings/money', { ledger_payment_category: String(other) });
    await t.post(`/invoices/${id}/payments`, { amount: '20', method: 'cash', paid_on: '2026-11-06' });
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n, 0);
    await t.post('/settings/money', { ledger_post_payments: '1', ledger_payment_category: String(other) });
    income = t.db.all('SELECT * FROM ledger_transactions');
    assert.equal(income.length, 1);
    assert.equal(income[0].category_id, other);
    assert.equal(income[0].payment_method, 'Cash');

    // Deleting the invoice deletes its payments and their income.
    await t.post(`/invoices/${id}/delete`);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n, 0);
  } finally {
    await t.close();
  }
});

test('receiving stock can record its cost as an expense', async () => {
  const t = await startApp();
  try {
    await t.signUp();
    const id = addItem(t.db, { sku: 'CAP-10', name: 'Capacitor 10uF', quantity: 5, cost: 25 });
    const { links, inventory } = t.app.ctx;
    const { movementId } = inventory.changeStock(id, 40, { kind: 'received', note: 'PO 77' });
    const item = inventory.get(id);
    const txId = links.recordStockPurchase({ item, quantity: 40, unitCost: 25, movementId, date: '2026-12-01' });
    const tx = t.db.get(
      'SELECT t.*, c.name AS category FROM ledger_transactions t JOIN ledger_categories c ON c.id = t.category_id WHERE t.id = ?',
      txId
    );
    assert.equal(tx.type, 'expense');
    assert.equal(tx.amount, 1000);
    assert.equal(tx.category, 'Cost of Goods / Inventory');
    assert.equal(tx.movement_id, movementId);
    assert.match(tx.description, /40 × Capacitor 10uF \(CAP-10\)/);
    assert.equal(stock(t, id), 45);
  } finally {
    await t.close();
  }
});

test('the dashboard shows jobs, invoices, money and stock together', async () => {
  const t = await startApp();
  try {
    await t.signUp();
    addItem(t.db, { sku: 'LOW-1', name: 'Fuse 2A', quantity: 0 });
    const res = await t.get('/');
    assert.equal(res.status, 200);
    for (const text of ['Open jobs', 'Unpaid invoices', 'Income this month', 'Profit this month', 'Stock on hand', 'Fuse 2A']) {
      assert.ok(res.body.includes(text), `dashboard shows ${text}`);
    }
    assert.equal((await t.get('/more')).status, 200);
  } finally {
    await t.close();
  }
});

test('a backup can be downloaded and restored, and you stay signed in', async () => {
  const t = await startApp();
  try {
    await t.signUp();
    await t.post('/customers', { name: 'Grace Hopper' });
    addItem(t.db, { sku: 'X-1', name: 'Widget', quantity: 3 });
    await t.get('/settings');
    const backup = await t.get('/settings/backup');
    assert.equal(backup.status, 200);
    assert.ok(Buffer.isBuffer(backup.body) && backup.body.subarray(0, 15).toString() === 'SQLite format 3');

    t.db.run('DELETE FROM customers');
    t.db.run('DELETE FROM inventory_items');
    await t.get('/settings');
    const res = await t.upload('/settings/restore', 'file', backup.body, 'backup.db');
    assert.equal(res.location, '/settings#backup');
    assert.equal(t.db.get('SELECT name FROM customers').name, 'Grace Hopper');
    assert.equal(t.db.get('SELECT sku FROM inventory_items').sku, 'X-1');
    assert.equal((await t.get('/customers')).status, 200, 'still signed in');

    // Not a backup.
    await t.get('/settings');
    const bad = await t.upload('/settings/restore', 'file', Buffer.from('hello'), 'notes.txt');
    assert.equal(bad.status, 400);
    assert.match(bad.body, /not an Office Manager backup/);
  } finally {
    await t.close();
  }
});

test('an old CRM database is upgraded when restored', async () => {
  const { openDatabase, MIGRATIONS } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-crm-'));
  const file = path.join(dir, 'rds.db');
  // Build a database exactly as the CRM left it (its first two migrations only).
  const raw = new DatabaseSync(file);
  raw.exec(MIGRATIONS[0]);
  raw.exec(MIGRATIONS[1]);
  raw.exec('PRAGMA user_version = 2');
  raw.prepare("INSERT INTO settings (key, value) VALUES ('business_name', 'Old Shop')").run();
  raw
    .prepare("INSERT INTO customers (name, created_at, updated_at) VALUES ('Old Customer', ?, ?)")
    .run(now, now);
  raw.close();
  const bytes = fs.readFileSync(file);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(openDatabase); // (the helper is what upgrades the copy)

  const t = await startApp();
  try {
    await t.signUp();
    await t.get('/settings');
    const res = await t.upload('/settings/restore', 'file', bytes, 'rds.db');
    assert.equal(res.location, '/settings#backup');
    assert.equal(t.db.get('SELECT name FROM customers').name, 'Old Customer');
    assert.equal(t.app.ctx.settings.get('business_name'), 'Old Shop');
    assert.ok(t.db.get('SELECT COUNT(*) AS n FROM ledger_categories').n >= 28, 'money categories are added');
    assert.equal((await t.get('/')).status, 200);
  } finally {
    await t.close();
  }
});

test('Inventory Manager data can be brought over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-inv-'));
  const file = path.join(dir, 'inventory.db');
  const raw = new DatabaseSync(file);
  // The schema Inventory Manager 2.3 uses (src/store.cpp).
  raw.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', supplier TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL DEFAULT 0, reorder_level REAL NOT NULL DEFAULT 0, unit_cost REAL NOT NULL DEFAULT 0,
      unit_price REAL NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      supplier_url TEXT NOT NULL DEFAULT '', datasheet_url TEXT NOT NULL DEFAULT '');
    CREATE TABLE movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER, sku TEXT NOT NULL, item_name TEXT NOT NULL,
      change REAL NOT NULL, quantity_after REAL NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE suppliers (name TEXT PRIMARY KEY COLLATE NOCASE, website TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
    CREATE TABLE attachments (item_id INTEGER PRIMARY KEY, filename TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, uploaded_at TEXT NOT NULL);
  `);
  raw
    .prepare(
      "INSERT INTO items (sku, name, category, supplier, quantity, reorder_level, unit_cost, unit_price, created_at, updated_at, supplier_url) VALUES ('R-10K', '10k resistor', 'Electronics', 'Digi-Key', 500, 100, 0.012, 0.1, ?, ?, 'https://www.digikey.com')"
    )
    .run(now, now);
  raw
    .prepare("INSERT INTO items (sku, name, quantity, created_at, updated_at) VALUES ('DUP-1', 'Duplicate', 1, ?, ?)")
    .run(now, now);
  raw
    .prepare("INSERT INTO movements (item_id, sku, item_name, change, quantity_after, kind, note, created_at) VALUES (1, 'R-10K', '10k resistor', 500, 500, 'received', 'PO 1', ?)")
    .run(now);
  raw.prepare("INSERT INTO suppliers (name, website, updated_at) VALUES ('Digi-Key', 'https://www.digikey.com', ?)").run(now);
  raw
    .prepare("INSERT INTO attachments (item_id, filename, size, data, uploaded_at) VALUES (1, 'r10k.pdf', 4, ?, ?)")
    .run(Buffer.from('%PDF'), now);
  raw.close();
  const bytes = fs.readFileSync(file);
  fs.rmSync(dir, { recursive: true, force: true });

  const t = await startApp();
  try {
    await t.signUp();
    addItem(t.db, { sku: 'DUP-1', name: 'Already here', quantity: 9 });
    await t.get('/settings');
    const res = await t.upload('/settings/import/inventory-manager', 'file', bytes, 'inventory.db');
    assert.equal(res.location, '/settings#backup');
    const item = t.db.get("SELECT * FROM inventory_items WHERE sku = 'R-10K'");
    assert.equal(item.quantity, 500);
    assert.equal(item.unit_cost, 1, '$0.012 rounds to 1 cent');
    assert.equal(item.unit_price, 10);
    assert.equal(item.supplier_url, 'https://www.digikey.com');
    assert.equal(t.db.get("SELECT name FROM inventory_items WHERE sku = 'DUP-1'").name, 'Already here');
    assert.equal(t.db.get('SELECT filename FROM item_datasheets WHERE item_id = ?', item.id).filename, 'r10k.pdf');
    assert.equal(t.db.get("SELECT COUNT(*) AS n FROM stock_movements WHERE item_id = ? AND kind = 'received'", item.id).n, 1);

    await t.get('/settings');
    const wrong = await t.upload('/settings/restore', 'file', bytes, 'inventory.db');
    assert.match(wrong.body, /Inventory Manager file/);
  } finally {
    await t.close();
  }
});

test('a Ledgerly backup can be brought over without doubling up', async () => {
  const backup = {
    app: 'ledgerly',
    version: 1,
    categories: [
      { id: 'c1', name: 'Rent & Lease', type: 'expense', icon: '🏢', budget: 150000 },
      { id: 'c2', name: 'Grooming', type: 'income', icon: '✂', budget: 0 },
    ],
    transactions: [
      { id: 't1', type: 'expense', categoryId: 'c1', amount: 120000, date: '2026-10-01', description: 'October rent', vendor: 'Landlord', recurringId: 'r1' },
      { id: 't2', type: 'income', categoryId: 'c2', amount: 4500, date: '2026-10-03', description: 'Dog wash', vendor: 'Rex' },
      { id: 'bad', type: 'income', amount: 'x', date: 'nope' },
    ],
    recurring: [
      { id: 'r1', type: 'expense', categoryId: 'c1', amount: 120000, description: 'October rent', vendor: 'Landlord', frequency: 'monthly', day: 1, startDate: '2026-10-01', nextDate: '2099-01-01', active: true },
    ],
    accounts: [{ id: 'a1', name: 'Checking', kind: 'bank' }],
    importRules: [{ id: 'i1', pattern: 'LANDLORD', categoryId: 'c1', ignore: false }],
    receipts: [{ id: 'x1', transactionId: 't1', name: 'rent.png', mime: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=' }],
  };
  const bytes = Buffer.from(JSON.stringify(backup));
  const t = await startApp();
  try {
    await t.signUp();
    await t.get('/settings');
    await t.upload('/settings/import/ledgerly', 'file', bytes, 'ledgerly-backup.json');
    const txs = t.db.all('SELECT * FROM ledger_transactions ORDER BY date');
    assert.equal(txs.length, 2);
    assert.equal(txs[0].amount, 120000);
    const rent = t.db.get("SELECT id FROM ledger_categories WHERE name = 'Rent & Lease' AND type = 'expense'").id;
    assert.equal(txs[0].category_id, rent, 'matched to the existing category');
    assert.ok(txs[0].recurring_id);
    assert.equal(t.db.get("SELECT COUNT(*) AS n FROM ledger_categories WHERE name = 'Grooming'").n, 1);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_receipts').n, 1);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_rules').n, 1);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_accounts').n, 1);

    // Importing the same file again adds nothing.
    await t.get('/settings');
    await t.upload('/settings/import/ledgerly', 'file', bytes, 'ledgerly-backup.json');
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n, 2);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_recurring').n, 1);
  } finally {
    await t.close();
  }
});

test('the Windows app signs itself in with its secret, and nothing else gets in', async () => {
  const token = 'a'.repeat(64);
  const t = await startApp({ desktopToken: token });
  try {
    assert.equal((await t.get('/')).status, 403);
    assert.equal((await t.get('/desktop-sign-in?token=wrong')).status, 403);
    assert.equal((await t.get('/desktop-sign-in?token=' + 'b'.repeat(64))).status, 403);
    const res = await t.get('/desktop-sign-in?token=' + token);
    assert.equal(res.location, '/');
    const page = await t.get('/');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.body, /action="\/logout"/, 'no log out button on the desktop');
    const settings = await t.get('/settings');
    assert.doesNotMatch(settings.body, /id="password"/, 'no shop password on the desktop');
  } finally {
    await t.close();
  }
});

test('xlsx files written by Office Manager read back the same', () => {
  const { writeXlsx, readXlsx } = require('../src/xlsx');
  const bytes = writeXlsx(
    [
      {
        name: 'Items',
        columns: [
          { header: 'SKU', type: 'text' },
          { header: 'Qty', type: 'number' },
          { header: 'Cost', type: 'money' },
          { header: 'Link', type: 'text' },
        ],
        rows: [
          ['A&B <1>', 3, 1.5, { value: 'site', link: 'https://example.com/?a=1&b=2' }],
          ['Ünïcode ✓', 0, { formula: 'B2*C2', value: 4.5 }, null],
        ],
      },
      { name: 'Second/Sheet:Name?', rows: [['x']] },
    ],
    { currencySymbol: '€' }
  );
  const sheets = readXlsx(bytes);
  assert.deepEqual(
    sheets.map((s) => s.name),
    ['Items', 'Second Sheet Name']
  );
  assert.deepEqual(sheets[0].rows[0].cells, ['SKU', 'Qty', 'Cost', 'Link']);
  assert.deepEqual(sheets[0].rows[1].cells, ['A&B <1>', 3, 1.5, 'site']);
  assert.deepEqual(sheets[0].rows[2].cells.slice(0, 3), ['Ünïcode ✓', 0, 4.5]);
});

test('CSV reading copes with quotes, semicolons and old Excel encodings', () => {
  const { parseCsv, decodeText, toCsv } = require('../src/csv');
  assert.deepEqual(parseCsv('a,b\n"1,5","say ""hi"""\n'), [
    ['a', 'b'],
    ['1,5', 'say "hi"'],
  ]);
  assert.deepEqual(parseCsv('Date;Amount\n01/02/2026;-5,20\n'), [
    ['Date', 'Amount'],
    ['01/02/2026', '-5,20'],
  ]);
  assert.equal(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9])), 'Café');
  assert.equal(toCsv([['=cmd()', '-12.5', 'x,y']]), "\ufeff'=cmd(),-12.5,\"x,y\"\r\n");
});
