'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMoney, formatMoney, toInputAmount, computeTotals } = require('../src/money');
const dates = require('../src/dates');

test('parseMoney reads what people actually type', () => {
  assert.equal(parseMoney('12'), 1200);
  assert.equal(parseMoney('12.5'), 1250);
  assert.equal(parseMoney('$1,234.56'), 123456);
  assert.equal(parseMoney(' 0.07 '), 7);
  assert.equal(parseMoney('19.99'), 1999); // no floating point drift
  assert.equal(parseMoney(''), 0);
  assert.equal(parseMoney('abc'), 0);
  assert.equal(parseMoney('-5'), 0);
  assert.equal(parseMoney(undefined), 0);
});

test('formatMoney and toInputAmount', () => {
  assert.equal(formatMoney(123456), '$1,234.56');
  assert.equal(formatMoney(5, '£'), '£0.05');
  assert.equal(formatMoney(-250), '-$2.50');
  assert.equal(toInputAmount(123456), '1234.56');
});

test('totals: parts and labor, no tax or discount', () => {
  const totals = computeTotals(
    [
      { kind: 'part', quantity: 2, unit_price: 1250 },
      { kind: 'labor', quantity: 1.5, unit_price: 8000 },
    ],
    {}
  );
  assert.deepEqual(totals, { subtotal: 14500, discount: 0, tax: 0, total: 14500 });
});

test('totals: percent discount comes off before tax', () => {
  const items = [
    { kind: 'labor', quantity: 1.5, unit_price: 8000 }, // 120.00
    { kind: 'part', quantity: 2, unit_price: 1250 }, // 25.00
  ];
  const totals = computeTotals(items, { taxRate: 8.25, taxLabor: true, discountType: 'percent', discountValue: 10 });
  // 145.00 - 14.50 = 130.50; tax 10.766 -> 10.77
  assert.deepEqual(totals, { subtotal: 14500, discount: 1450, tax: 1077, total: 14127 });
});

test('totals: when labor is not taxed, only the parts share is taxed', () => {
  const items = [
    { kind: 'labor', quantity: 1.5, unit_price: 8000 },
    { kind: 'part', quantity: 2, unit_price: 1250 },
  ];
  const totals = computeTotals(items, { taxRate: 8.25, taxLabor: false, discountType: 'percent', discountValue: 10 });
  // parts 25.00 less 10% = 22.50; tax 1.856 -> 1.86
  assert.deepEqual(totals, { subtotal: 14500, discount: 1450, tax: 186, total: 13236 });
});

test('totals: a flat discount can never exceed the subtotal', () => {
  const totals = computeTotals([{ kind: 'part', quantity: 1, unit_price: 2000 }], {
    taxRate: 10,
    discountType: 'amount',
    discountValue: 5000,
  });
  assert.deepEqual(totals, { subtotal: 2000, discount: 2000, tax: 0, total: 0 });
});

test('totals: empty invoice', () => {
  assert.deepEqual(computeTotals([], { taxRate: 8 }), { subtotal: 0, discount: 0, tax: 0, total: 0 });
});

test('date helpers', () => {
  assert.equal(dates.addDays('2026-12-25', 14), '2027-01-08');
  assert.equal(dates.daysBetween('2026-11-01', '2026-11-18'), 17);
  assert.deepEqual(dates.monthRange('2028-02-10'), { start: '2028-02-01', end: '2028-02-29' });
  assert.equal(dates.formatDate('2026-11-18'), 'Nov 18, 2026');
  assert.equal(dates.isValidDate('2026-02-30'), false);
  assert.equal(dates.isValidDate('2026-02-28'), true);
  assert.equal(dates.isValidTimeZone('America/Chicago'), true);
  assert.equal(dates.isValidTimeZone('Not/AZone'), false);
  assert.match(dates.today('Pacific/Auckland'), /^\d{4}-\d{2}-\d{2}$/);
});

// ====================================================================
// Income & expenses (/money): transactions, recurring, categories,
// reports and statement imports, against a throwaway database.
// ====================================================================

const { startApp } = require('./helpers');
const { readXlsx } = require('../src/xlsx');
const bank = require('../src/ledger/bank-import');
const reports = require('../src/ledger/reports');

const catId = (t, type, name) =>
  t.db.get('SELECT id FROM ledger_categories WHERE type = ? AND name = ?', type, name).id;
const txCount = (t) => t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n;

async function withApp(fn) {
  const t = await startApp();
  try {
    await t.signUp();
    await fn(t);
  } finally {
    await t.close();
  }
}

test('money: add, edit, copy and delete a transaction, with validation', () =>
  withApp(async (t) => {
    const rent = catId(t, 'expense', 'Rent & Lease');
    const form = await t.get('/money/new?type=expense');
    assert.equal(form.status, 200);
    assert.match(form.body, /New expense/);

    // Mistakes come back on the form, nothing is saved.
    let res = await t.post('/money', { type: 'expense', amount: 'abc', date: '2026-03-01', category_id: String(rent) });
    assert.equal(res.status, 400);
    assert.match(res.body, /amount greater than zero/);
    res = await t.post('/money', { type: 'expense', amount: '10', date: '2026-02-31', category_id: String(rent) });
    assert.equal(res.status, 400);
    assert.match(res.body, /valid date/);
    const sales = catId(t, 'income', 'Sales Revenue');
    res = await t.post('/money', { type: 'expense', amount: '10', date: '2026-03-01', category_id: String(sales) });
    assert.equal(res.status, 400);
    assert.match(res.body, /expense category/);
    assert.equal(txCount(t), 0);

    res = await t.post('/money', {
      type: 'expense',
      amount: '1,250.50',
      date: '2026-03-01',
      category_id: String(rent),
      description: 'March rent',
      vendor: 'Acme Properties',
      payment_method: 'Bank transfer',
      notes: '<b>keep</b>',
    });
    assert.equal(res.status, 302);
    const tx = t.db.get('SELECT * FROM ledger_transactions');
    assert.equal(tx.amount, 125050);
    assert.equal(tx.category_id, rent);
    assert.equal(tx.vendor, 'Acme Properties');

    const list = await t.get('/money?month=2026-03');
    assert.match(list.body, /March rent/);
    assert.match(list.body, /Acme Properties/);
    assert.match(list.body, /−\$1,250\.50/);
    // Search and type filters.
    assert.match((await t.get('/money?period=all&q=acme')).body, /March rent/);
    assert.doesNotMatch((await t.get('/money?period=all&q=nothing-like-it')).body, /March rent/);
    assert.doesNotMatch((await t.get('/money?period=all&type=income')).body, /March rent/);

    const edit = await t.get(`/money/${tx.id}/edit`);
    assert.match(edit.body, /value="1250.50"/);
    assert.match(edit.body, /&lt;b&gt;keep&lt;\/b&gt;/, 'notes are escaped');
    res = await t.post(`/money/${tx.id}`, {
      type: 'expense',
      amount: '1300',
      date: '2026-03-02',
      category_id: String(rent),
      description: 'March rent',
    });
    assert.equal(res.status, 302);
    assert.equal(t.db.get('SELECT amount, date FROM ledger_transactions WHERE id = ?', tx.id).amount, 130000);

    res = await t.post(`/money/${tx.id}/duplicate`);
    assert.equal(res.status, 302);
    const copy = t.db.get('SELECT * FROM ledger_transactions WHERE id != ?', tx.id);
    assert.equal(copy.amount, 130000);
    assert.equal(copy.date, require('../src/dates').today());

    await t.post(`/money/${copy.id}/delete`);
    assert.equal(txCount(t), 1);
    await t.post('/money/bulk-delete', { ids: String(tx.id) });
    assert.equal(txCount(t), 0);

    assert.equal((await t.get('/money/999/edit')).status, 404);
  }));

test('money: rows recorded from an invoice payment are protected', () =>
  withApp(async (t) => {
    await t.post('/customers', { name: 'Ada Lovelace' });
    const customer = t.db.get('SELECT id FROM customers');
    await t.get(`/customers/${customer.id}`);
    const created = await t.post('/invoices', { customer_id: String(customer.id) });
    const invoiceId = Number(/\/invoices\/(\d+)\/edit/.exec(created.location)[1]);
    await t.get(`/invoices/${invoiceId}/edit`);
    await t.post(`/invoices/${invoiceId}`, {
      issue_date: '2026-11-02',
      due_date: '2099-11-16',
      tax_rate: '0',
      discount_type: 'amount',
      discount_value: '0',
      'items[0][kind]': 'labor',
      'items[0][description]': 'Repair',
      'items[0][quantity]': '1',
      'items[0][unit_price]': '120',
    });
    await t.post(`/invoices/${invoiceId}/status`, { status: 'sent' });
    await t.post(`/invoices/${invoiceId}/payments`, { amount: '100', method: 'card', paid_on: '2026-11-05', note: '' });
    const row = t.db.get('SELECT * FROM ledger_transactions');
    assert.ok(row.payment_id, 'the payment became income');

    const list = await t.get('/money?month=2026-11');
    assert.match(list.body, new RegExp(`href="/invoices/${invoiceId}">from invoice`));
    const edit = await t.get(`/money/${row.id}/edit`);
    assert.match(edit.body, /Recorded from invoice/);
    assert.doesNotMatch(edit.body, /Delete transaction/);

    // Amount and date can not be changed here; category and notes can.
    const other = catId(t, 'income', 'Sales Revenue');
    await t.post(`/money/${row.id}`, { amount: '1', date: '2020-01-01', category_id: String(other), notes: 'walk-in' });
    const after = t.db.get('SELECT * FROM ledger_transactions WHERE id = ?', row.id);
    assert.equal(after.amount, 10000);
    assert.equal(after.date, '2026-11-05');
    assert.equal(after.category_id, other);
    assert.equal(after.notes, 'walk-in');

    // Not deleted on its own, nor in bulk, nor by duplicating.
    await t.post(`/money/${row.id}/delete`);
    await t.post('/money/bulk-delete', { ids: String(row.id) });
    assert.equal(txCount(t), 1);
    assert.match((await t.flash()).message, /Invoice payments can|cannot|invoice/i);
  }));

test('money: recurring payments post on time, clamp to month end, stop and resume', () =>
  withApp(async (t) => {
    const ledger = t.app.ctx.ledger;
    const rent = catId(t, 'expense', 'Rent & Lease');
    const dates = () => t.db.all('SELECT date FROM ledger_transactions WHERE recurring_id IS NOT NULL ORDER BY date').map((r) => r.date);

    const id = ledger.saveRecurring(
      { type: 'expense', amount: 100000, category_id: rent, description: 'Rent', frequency: 'monthly', start_date: '2026-01-31' },
      '2026-05-15'
    );
    assert.deepEqual(dates(), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
    assert.equal(ledger.recurringRule(id).next_date, '2026-05-31');
    assert.equal(ledger.recurringRule(id).describe, 'Monthly on the 31st');
    assert.equal(ledger.postDueRecurring('2026-05-15'), 0, 'running again posts nothing new');
    assert.equal(ledger.postDueRecurring('2026-05-31'), 1);
    assert.equal(ledger.postDueRecurring('2026-05-31'), 0);

    const upcoming = ledger.upcomingRecurring('2026-06-01', 30);
    assert.deepEqual(upcoming.map((u) => u.date), ['2026-06-30']);
    assert.equal(upcoming[0].amount, 100000);

    // Paused: nothing is recorded. Resumed: the missed months are skipped.
    ledger.setRecurringActive(id, false, '2026-06-01');
    assert.equal(ledger.postDueRecurring('2026-09-15'), 0);
    ledger.setRecurringActive(id, true, '2026-09-15');
    assert.equal(ledger.recurringRule(id).next_date, '2026-09-30');
    assert.equal(ledger.postDueRecurring('2026-10-01'), 1);
    assert.equal(dates().length, 6);

    // An end date stops it.
    const weekly = ledger.saveRecurring(
      { type: 'expense', amount: 2500, category_id: rent, description: 'Cleaner', frequency: 'weekly', start_date: '2026-01-05', end_date: '2026-01-26' },
      '2026-03-01'
    );
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions WHERE recurring_id = ?', weekly).n, 4);
    assert.ok(ledger.recurringRule(weekly).finished);

    // Deleting the rule keeps what was recorded.
    await t.get('/money/recurring');
    const before = txCount(t);
    await t.post(`/money/recurring/${id}/delete`);
    assert.equal(txCount(t), before);
    assert.equal(ledger.recurringRule(id), null);

    // "Repeat this transaction" from the form.
    const res = await t.post('/money', {
      type: 'expense',
      amount: '30',
      date: '2026-01-10',
      category_id: String(rent),
      description: 'Phone line',
      repeat: '1',
      repeat_frequency: 'monthly',
      record_missed: '1',
    });
    assert.equal(res.status, 302);
    const phone = t.db.all("SELECT * FROM ledger_transactions WHERE description = 'Phone line' ORDER BY date");
    assert.ok(phone.length >= 2, 'missed months are recorded');
    assert.ok(phone.every((p) => p.recurring_id === phone[0].recurring_id && p.recurring_id));
    const page = await t.get('/money/recurring');
    assert.match(page.body, /Phone line/);
    assert.match(page.body, /Monthly on the 10th/);

    // A bad end date on the form saves nothing at all.
    const count = txCount(t);
    const bad = await t.post('/money/recurring', {
      type: 'expense',
      amount: '5',
      frequency: 'monthly',
      start_date: '2026-01-01',
      ends: 'date',
      end_date: '',
      category_id: String(rent),
    });
    assert.equal(bad.status, 400);
    assert.equal(txCount(t), count);
  }));

test('money: deleting a category moves its transactions, and defaults come back', () =>
  withApp(async (t) => {
    const ledger = t.app.ctx.ledger;
    const fuel = catId(t, 'expense', 'Vehicle & Fuel');
    const misc = catId(t, 'expense', 'Miscellaneous');
    ledger.createTransaction({ type: 'expense', amount: 4000, date: '2026-04-02', category_id: fuel });
    ledger.createTransaction({ type: 'expense', amount: 6000, date: '2026-04-03', category_id: fuel });

    const page = await t.get(`/money/categories/${fuel}/delete`);
    assert.match(page.body, /used by 2 transactions/);
    // Moving to an income category is refused.
    await t.post(`/money/categories/${fuel}/delete`, { mode: 'move', move_to: String(catId(t, 'income', 'Sales Revenue')) });
    assert.ok(ledger.category(fuel));

    await t.post(`/money/categories/${fuel}/delete`, { mode: 'move', move_to: String(misc) });
    assert.equal(ledger.category(fuel), null);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_transactions WHERE category_id = ?', misc).n, 2);

    // Add, rename with a budget, and duplicate names are refused.
    let res = await t.post('/money/categories', { type: 'expense', name: 'Parking', icon: '🅿', budget: '50' });
    assert.equal(res.status, 302);
    const parking = ledger.categoryByName('expense', 'parking');
    assert.equal(parking.budget, 5000);
    res = await t.post('/money/categories', { type: 'expense', name: 'PARKING', icon: '🅿' });
    assert.equal(res.status, 400);
    assert.match(res.body, /already an expense category/);

    await t.post('/money/categories/restore-defaults');
    assert.ok(ledger.categoryByName('expense', 'Vehicle & Fuel'), 'the standard one is back');
    assert.equal((await t.get('/money/categories')).status, 200);
  }));

test('money: monthly and annual reports add up, and export to Excel and CSV', () =>
  withApp(async (t) => {
    const ledger = t.app.ctx.ledger;
    const add = (type, name, amount, date) =>
      ledger.createTransaction({ type, amount, date, category_id: catId(t, type, name), description: name });
    add('income', 'Service Income', 300000, '2026-03-04');
    add('income', 'Sales Revenue', 100000, '2026-03-20');
    add('expense', 'Rent & Lease', 120000, '2026-03-01');
    add('expense', 'Utilities', 30000, '2026-03-15');
    add('expense', 'Utilities', 10000, '2026-04-15');
    add('income', 'Service Income', 50000, '2025-07-01');

    const m = reports.monthly(t.db, { year: 2026, month: 3, today: '2026-12-17' });
    const stat = (r, label) => r.stats.find((s) => s.label === label).value.v;
    assert.equal(stat(m, 'Total income'), 400000);
    assert.equal(stat(m, 'Total expenses'), 150000);
    assert.equal(stat(m, 'Net profit'), 250000);
    assert.equal(stat(m, 'Avg. daily spending'), Math.round(150000 / 31));
    const expenses = m.tables.find((x) => x.title === 'Expenses by category');
    const total = expenses.rows.find((r) => r.kind === 'total');
    assert.equal(total.cells[2].v, 150000);
    assert.equal(m.chart.labels.length, 31);

    const a = reports.annual(t.db, { year: 2026 });
    assert.equal(stat(a, 'Total income'), 400000);
    assert.equal(stat(a, 'Total expenses'), 160000);
    assert.equal(a.chart.expense[3], 10000, 'April');

    const yoy = reports.yearOverYear(t.db, {});
    assert.equal(yoy.tables[0].rows.length, 2);

    for (const q of ['kind=monthly&year=2026&month=3', 'kind=annual&year=2026', 'kind=yoy']) {
      const page = await t.get('/money/reports?' + q);
      assert.equal(page.status, 200, q);
      assert.match(page.body, /<svg class="report-chart"/);
    }
    const monthPage = await t.get('/money/reports?kind=monthly&year=2026&month=3');
    assert.match(monthPage.body, /\$4,000\.00/);
    assert.match(monthPage.body, /\$2,500\.00/);

    const x = await t.get('/money/reports/export.xlsx?kind=annual&year=2026');
    assert.equal(x.status, 200);
    assert.match(x.headers.get('content-disposition'), /Annual-report-2026\.xlsx/);
    const sheets = readXlsx(x.body);
    assert.ok(sheets.length >= 2);
    const flat = sheets.flatMap((s) => s.rows.flatMap((r) => r.cells.map((c) => (c && typeof c === 'object' ? c.value : c))));
    assert.ok(flat.includes(4000), 'income total as a number');

    const csv = await t.get('/money/reports/export.csv?kind=monthly&year=2026&month=3');
    assert.match(csv.body, /Total income,4000\.00/);

    // The transaction list exports too, with the same filters.
    const list = await t.get('/money/export.xlsx?period=year&year=2026&type=expense');
    const rows = readXlsx(list.body)[0].rows;
    const text = JSON.stringify(rows);
    assert.match(text, /Utilities/);
    assert.doesNotMatch(text, /Service Income/);
    const listCsv = await t.get('/money/export.csv?period=all');
    assert.match(listCsv.body, /2026-03-01,Expense,Rent & Lease/);
    assert.match(listCsv.body, /-1200\.00/);
  }));

test('money: statements are read from OFX, QIF and CSV files', () => {
  const ofx = `OFXHEADER:100
DATA:OFXSGML
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>1234</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260302120000<TRNAMT>-45.20<FITID>A1<NAME>STAPLES 00123<MEMO>Office supplies</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260305<TRNAMT>1500.00<FITID>A2<NAME>CLIENT PAYMENT &amp; CO</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const o = bank.parseStatement(Buffer.from(ofx), 'march.ofx');
  assert.equal(o.format, 'OFX');
  assert.equal(o.lines.length, 2);
  assert.deepEqual([o.lines[0].date, o.lines[0].amount, o.lines[0].externalId], ['2026-03-02', -4520, 'ofx:A1']);
  assert.equal(o.lines[1].amount, 150000);
  assert.match(o.lines[1].description, /CLIENT PAYMENT & CO/);

  const qif = '!Type:Bank\nD03/05/2026\nT-12.50\nPCOFFEE SHOP\n^\nD3/7\'26\nT1,000.00\nPDEPOSIT\n^\n';
  const q = bank.parseStatement(Buffer.from(qif), 'export.qif');
  assert.equal(q.format, 'QIF');
  assert.deepEqual(q.lines.map((l) => [l.date, l.amount]), [['2026-03-05', -1250], ['2026-03-07', 100000]]);

  // Separate debit and credit columns, day-first dates (25/03 can only be day-first).
  const csv = 'Date,Details,Debit,Credit,Balance\n25/03/2026,TESCO STORES,12.40,,100.00\n03/04/2026,SALARY,,2000.00,2100.00\n';
  const c = bank.parseStatement(Buffer.from(csv), 'statement.csv');
  assert.equal(c.format, 'CSV');
  assert.ifError(c.error || null);
  assert.equal(c.csvMapping.dateFormat, 'dd/MM/yyyy');
  assert.deepEqual(c.lines.map((l) => [l.date, l.amount]), [['2026-03-25', -1240], ['2026-04-03', 200000]]);

  // A single amount column with US dates and a quoted thousands separator.
  const us = 'Posted Date,Description,Amount\n03/04/2026,"AMAZON MKTPLACE","-1,234.56"\n03/05/2026,REFUND,20\n';
  const u = bank.parseStatement(Buffer.from(us), 'us.csv');
  assert.deepEqual(u.lines.map((l) => [l.date, l.amount]), [['2026-03-04', -123456], ['2026-03-05', 2000]]);

  // Columns it can not work out: asks for them.
  const odd = bank.parseStatement(Buffer.from('a;b;c\nx;y;z\n'), 'odd.csv');
  assert.match(odd.error, /could not recognise the columns/);
});

test('money: importing a statement twice does not double up, and rules pick the category', () =>
  withApp(async (t) => {
    const ledger = t.app.ctx.ledger;
    await t.get('/money/bank');
    await t.post('/money/bank/accounts', { name: 'Business checking', kind: 'bank' });
    const account = t.db.get('SELECT * FROM ledger_accounts');
    const software = catId(t, 'expense', 'Software & Subscriptions');
    await t.post('/money/bank/rules', { pattern: 'github', category_id: String(software) });
    await t.post('/money/bank/rules', { pattern: 'transfer to savings', category_id: 'ignore' });
    assert.equal(ledger.rules().length, 2);

    // A hand-entered expense that the bank also lists.
    ledger.createTransaction({ type: 'expense', amount: 9900, date: '2026-03-09', category_id: software, description: 'Adobe' });

    const csv = [
      'Date,Description,Amount,Reference',
      '2026-03-08,GITHUB INC SAN FRANCISCO,-21.00,R1',
      '2026-03-10,ADOBE CREATIVE CLOUD,-99.00,R2',
      '2026-03-11,TRANSFER TO SAVINGS 445,-500.00,R3',
      '2026-03-12,CUSTOMER DEPOSIT,250.00,R4',
    ].join('\n');
    await t.get('/money/bank');
    let res = await t.upload('/money/bank/import', 'statement', Buffer.from(csv), 'march.csv', { account_id: String(account.id) });
    assert.equal(res.status, 302);
    const reviewUrl = res.location;
    assert.match(reviewUrl, /^\/money\/bank\/import\/[0-9a-f]{32}$/);
    const review = await t.get(reviewUrl);
    assert.equal(review.status, 200);
    assert.match(review.body, /Possible duplicate/);

    const token = reviewUrl.split('/').pop();
    const jobs = review.body.match(/name="inc_(\d+)" value="1"( checked)?/g);
    assert.equal(jobs.length, 4);
    // GitHub line: category from the rule, ticked.
    assert.match(review.body, new RegExp(`name="cat_0"[\\s\\S]*?<option value="${software}" selected`));
    assert.match(review.body, /name="inc_0" value="1" checked/);
    assert.doesNotMatch(review.body, /name="inc_1" value="1" checked/, 'possible duplicate starts unticked');
    assert.doesNotMatch(review.body, /name="inc_2" value="1" checked/, 'skip rule');

    res = await t.post(`/money/bank/import/${token}`, { inc_0: '1', cat_0: String(software), inc_3: '1', cat_3: String(catId(t, 'income', 'Sales Revenue')) });
    assert.equal(res.status, 302);
    const imported = t.db.all('SELECT * FROM ledger_transactions WHERE account_id = ? ORDER BY date', account.id);
    assert.equal(imported.length, 2);
    assert.equal(imported[0].category_id, software);
    assert.equal(imported[0].amount, 2100);
    assert.equal(imported[1].type, 'income');
    assert.equal(imported[1].payment_method, 'Business checking');
    assert.ok(t.db.get('SELECT csv_mapping FROM ledger_accounts').csv_mapping, 'the column choices are remembered');

    // The token is used up.
    assert.equal((await t.get(reviewUrl)).status, 410);

    // Same file again: the imported lines are recognised.
    res = await t.upload('/money/bank/import', 'statement', Buffer.from(csv), 'march.csv', { account_id: String(account.id) });
    const again = await t.get(res.location);
    assert.equal((again.body.match(/class="pill st-draft">Already imported/g) || []).length, 2);
    assert.doesNotMatch(again.body, /name="inc_0" value="1" checked/);
    // Even if ticked by hand, nothing is imported twice.
    await t.post(`/money/bank/import/${res.location.split('/').pop()}`, { inc_0: '1', cat_0: String(software) });
    assert.equal(t.db.all('SELECT * FROM ledger_transactions WHERE account_id = ?', account.id).length, 2);
  }));

test('money: receipts are stored and served safely', () =>
  withApp(async (t) => {
    const id = t.app.ctx.ledger.createTransaction({ type: 'expense', amount: 500, date: '2026-03-01' });
    await t.get(`/money/${id}/edit`);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64'
    );
    let res = await t.upload(`/money/${id}/receipts`, 'receipt', png, 'till.png');
    assert.equal(res.status, 302);
    // The browser's file type decides: a file sent without one is refused.
    assert.ok(!t.db.get('SELECT id FROM ledger_receipts'));
    assert.match((await t.flash()).message, /picture|PDF/i);
    // Anything that is not a picture or PDF is refused.
    const form = new FormData();
    form.append('receipt', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
    res = await t.request(`/money/${id}/receipts?_csrf=${encodeURIComponent(t.csrf())}`, { method: 'POST', body: form });
    assert.equal(res.status, 302);
    assert.equal(t.db.get("SELECT COUNT(*) AS n FROM ledger_receipts WHERE mime LIKE 'text/%'").n, 0);
    const typed = new FormData();
    typed.append('receipt', new Blob([png], { type: 'image/png' }), 'till.png');
    await t.request(`/money/${id}/receipts?_csrf=${encodeURIComponent(t.csrf())}`, { method: 'POST', body: typed });
    const ok = t.db.get("SELECT * FROM ledger_receipts WHERE mime = 'image/png'");
    assert.ok(ok, 'a PNG is kept');
    const served = await t.get(`/money/${id}/receipts/${ok.id}`);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match((await t.get(`/money/${id}/edit`)).body, /till\.png/);
    await t.post(`/money/${id}/receipts/${ok.id}/delete`);
    assert.equal(t.db.get('SELECT COUNT(*) AS n FROM ledger_receipts').n, 0);
  }));

test('money: every money page opens', () =>
  withApp(async (t) => {
    const ledger = t.app.ctx.ledger;
    const tx = ledger.createTransaction({ type: 'income', amount: 1000, date: '2026-03-01' });
    await t.post('/money/bank/accounts', { name: 'Visa', kind: 'card' });
    const acc = t.db.get('SELECT id FROM ledger_accounts').id;
    const cat = t.db.get("SELECT id FROM ledger_categories WHERE type = 'expense' LIMIT 1").id;
    const rule = ledger.saveRecurring({ type: 'expense', amount: 100, category_id: cat, frequency: 'yearly', start_date: '2026-06-01' }, '2026-03-01');
    for (const p of [
      '/money',
      '/money?period=year',
      '/money?period=all&type=income',
      '/money/new?type=income',
      `/money/${tx}/edit`,
      '/money/recurring',
      '/money/recurring/new',
      `/money/recurring/${rule}/edit`,
      '/money/categories',
      '/money/categories/new',
      `/money/categories/${cat}/edit`,
      `/money/categories/${cat}/delete`,
      '/money/reports',
      '/money/bank',
      `/money/bank/accounts/${acc}/edit`,
    ]) {
      const res = await t.get(p);
      assert.equal(res.status, 200, p);
    }
  }));
