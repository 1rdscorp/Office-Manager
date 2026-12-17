'use strict';

// Pages for income and expenses: /money (transactions), /money/recurring,
// /money/categories, /money/reports and /money/bank (statement import).

const crypto = require('node:crypto');
const express = require('express');
const { parseMoney, toInputAmount } = require('../money');
const { isValidDate, formatDate, monthRange } = require('../dates');
const { str, toId, notFound, safePath, UserError } = require('../util');
const { upload, contentDisposition } = require('../uploads');
const { writeXlsx } = require('../xlsx');
const { toCsv } = require('../csv');
const rec = require('./recurrence');
const reports = require('./reports');
const bank = require('./bank-import');

const MAX_REVIEW_LINES = 2000;
const IMPORT_TTL_MS = 60 * 60 * 1000;

module.exports = function ledgerRoutes({ db, ledger, settings }) {
  const router = express.Router();
  const symbol = () => settings.get('currency_symbol') || '$';

  const back = (req, res, fallback, type, message) => {
    if (message) req.flash(type, message);
    res.redirect(safePath(req.body && req.body.back, fallback));
  };

  /** Runs fn; a UserError becomes a flash message and a redirect instead of an error page. */
  function attempt(req, res, fallback, fn) {
    try {
      return fn();
    } catch (err) {
      if (!(err instanceof UserError) || err.status === 404) throw err;
      req.flash('error', err.message);
      res.redirect(fallback);
      return undefined;
    }
  }

  // /money/:id only matches numbers, so /money/recurring and friends reach their own routes.
  const numeric = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

  const findTransaction = (req) => {
    const t = ledger.getTransaction(toId(req.params.id));
    if (!t) throw notFound();
    return t;
  };

  // ================================================================ list

  /** Reads the period / type / category / search filters from the address. */
  function readFilters(query, today) {
    let period = ['month', 'year', 'all'].includes(query.period) ? query.period : 'month';
    let month = /^\d{4}-\d{2}$/.test(query.month || '') ? query.month : today.slice(0, 7);
    if (Number(month.slice(5)) < 1 || Number(month.slice(5)) > 12) month = today.slice(0, 7);
    const year = /^\d{4}$/.test(query.year || '') ? Number(query.year) : Number(today.slice(0, 4));
    const f = {
      period,
      month,
      year,
      type: ['income', 'expense'].includes(query.type) ? query.type : '',
      category: toId(query.category) || '',
      q: str(query.q, 100),
    };
    if (period === 'month') {
      const r = monthRange(month + '-01');
      f.from = r.start;
      f.to = r.end;
      f.label = `${rec.MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
    } else if (period === 'year') {
      f.from = `${year}-01-01`;
      f.to = `${year}-12-31`;
      f.label = String(year);
    } else {
      period = 'all';
      f.from = null;
      f.to = null;
      f.label = 'All time';
    }
    return f;
  }

  function filterQuery(f, overrides = {}) {
    const v = { ...f, ...overrides };
    const params = new URLSearchParams();
    if (v.period !== 'month') params.set('period', v.period);
    if (v.period === 'month' && v.month) params.set('month', v.month);
    if (v.period === 'year') params.set('year', String(v.year));
    if (v.type) params.set('type', v.type);
    if (v.category) params.set('category', String(v.category));
    if (v.q) params.set('q', v.q);
    const s = params.toString();
    return s ? '?' + s : '';
  }

  function shiftMonth(month, delta) {
    const [y, m] = month.split('-').map(Number);
    const index = y * 12 + (m - 1) + delta;
    return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
  }

  const modelFilters = (f) => ({ from: f.from, to: f.to, type: f.type, categoryId: f.category, q: f.q });

  router.get('/money', (req, res) => {
    const f = readFilters(req.query, req.today);
    const LIMIT = 1500;
    const rows = ledger.listTransactions(modelFilters(f), LIMIT + 1);
    const truncated = rows.length > LIMIT;
    if (truncated) rows.pop();
    const days = [];
    for (const t of rows) {
      let day = days[days.length - 1];
      if (!day || day.date !== t.date) days.push((day = { date: t.date, income: 0, expense: 0, rows: [] }));
      day[t.type] += t.amount;
      day.rows.push(t);
    }
    const currentYear = Number(req.today.slice(0, 4));
    res.render('ledger/index', {
      title: 'Income & expenses',
      scripts: ['money'],
      f,
      days,
      truncated,
      totals: ledger.filteredTotals(modelFilters(f)),
      categories: ledger.categories(),
      years: ledger.years(currentYear),
      query: filterQuery(f),
      urlFor: (overrides) => '/money' + filterQuery(f, overrides),
      prevMonth: shiftMonth(f.month, -1),
      nextMonth: shiftMonth(f.month, 1),
      isEmpty: rows.length === 0 && !ledger.listTransactions({}, 1).length,
    });
  });

  // ---- export

  function exportRows(req) {
    const f = readFilters(req.query, req.today);
    return { f, rows: ledger.listTransactions(modelFilters(f), 100000) };
  }

  const exportName = (f, ext) => `Transactions-${f.label.replace(/[^A-Za-z0-9]+/g, '-')}.${ext}`;

  router.get('/money/export.xlsx', (req, res) => {
    const { f, rows } = exportRows(req);
    let income = 0;
    let expense = 0;
    const body = rows.map((t) => {
      if (t.type === 'income') income += t.amount;
      else expense += t.amount;
      return [
        t.date,
        t.type === 'income' ? 'Income' : 'Expense',
        t.category_name || '',
        t.description,
        t.vendor || t.customer_name || '',
        t.payment_method,
        t.notes,
        t.type === 'income' ? t.amount / 100 : null,
        t.type === 'expense' ? t.amount / 100 : null,
        t.invoice_number || '',
      ];
    });
    body.push([
      { value: 'Total', style: 'total' },
      null,
      null,
      null,
      null,
      null,
      null,
      { value: income / 100, style: 'totalMoney' },
      { value: expense / 100, style: 'totalMoney' },
      null,
    ]);
    const file = writeXlsx(
      [
        {
          name: 'Transactions',
          title: `${settings.get('business_name')} — Transactions`,
          subtitle: f.label,
          autoFilter: true,
          columns: [
            { header: 'Date', width: 12 },
            { header: 'Type', width: 10 },
            { header: 'Category', width: 26 },
            { header: 'Description', width: 34 },
            { header: 'Vendor / customer', width: 24 },
            { header: 'Payment method', width: 16 },
            { header: 'Notes', width: 30 },
            { header: 'Income', width: 14, type: 'money' },
            { header: 'Expense', width: 14, type: 'money' },
            { header: 'Invoice', width: 12 },
          ],
          rows: body,
        },
      ],
      { currencySymbol: symbol() }
    );
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': contentDisposition('attachment', exportName(f, 'xlsx')),
      'Cache-Control': 'no-store',
    });
    res.send(file);
  });

  router.get('/money/export.csv', (req, res) => {
    const { f, rows } = exportRows(req);
    const lines = [['Date', 'Type', 'Category', 'Description', 'Vendor / customer', 'Payment method', 'Notes', 'Amount', 'Invoice']];
    for (const t of rows) {
      lines.push([
        t.date,
        t.type === 'income' ? 'Income' : 'Expense',
        t.category_name || '',
        t.description,
        t.vendor || t.customer_name || '',
        t.payment_method,
        t.notes,
        ((t.type === 'income' ? 1 : -1) * t.amount / 100).toFixed(2),
        t.invoice_number || '',
      ]);
    }
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': contentDisposition('attachment', exportName(f, 'csv')),
      'Cache-Control': 'no-store',
    });
    res.send(toCsv(lines));
  });

  router.post('/money/bulk-delete', (req, res) => {
    const raw = req.body.ids;
    const ids = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(toId).filter(Boolean).slice(0, 5000);
    if (!ids.length) return back(req, res, '/money', 'error', 'Tick the transactions you want to delete first.');
    const { deleted, skipped } = ledger.deleteTransactions(ids);
    let message = `${deleted} transaction${deleted === 1 ? '' : 's'} deleted.`;
    if (skipped) {
      message += ` ${skipped} invoice payment${skipped === 1 ? ' was' : 's were'} kept: remove ${skipped === 1 ? 'it' : 'them'} on the invoice.`;
    }
    back(req, res, '/money', 'success', message);
  });

  // ================================================================ add / edit

  /** "Other Income" and "Miscellaneous": picked when nothing else is chosen. */
  const fallbackIds = () => ({
    income: (ledger.fallbackCategory('income') || {}).id || null,
    expense: (ledger.fallbackCategory('expense') || {}).id || null,
  });

  function formView(res, t, extra = {}) {
    res.render('ledger/form', {
      title: t.id ? 'Edit transaction' : t.type === 'income' ? 'New income' : 'New expense',
      narrow: true,
      scripts: ['money'],
      t,
      categories: ledger.categories(),
      fallbacks: fallbackIds(),
      vendors: ledger.vendors(),
      paymentMethods: ledger.PAYMENT_METHODS,
      frequencies: rec.FREQUENCIES,
      error: null,
      ...extra,
    });
  }

  /** The posted form as model fields (amount in cents). */
  function readForm(body) {
    return {
      type: body.type === 'income' ? 'income' : body.type === 'expense' ? 'expense' : '',
      amount: parseMoney(body.amount),
      date: body.date,
      category_id: toId(body.category_id),
      description: body.description,
      vendor: body.vendor,
      payment_method: body.payment_method,
      notes: body.notes,
    };
  }

  /** Values to show again in the form after a mistake. */
  const echo = (body, fields, extra = {}) => ({
    ...fields,
    ...extra,
    amount_input: str(body.amount, 30),
    repeat: body.repeat === '1',
    repeat_frequency: rec.isFrequency(body.repeat_frequency) ? body.repeat_frequency : 'monthly',
    repeat_end: isValidDate(body.repeat_end) ? body.repeat_end : '',
    record_missed: body.record_missed === '1',
  });

  const repeatOptions = (body) => ({
    frequency: body.repeat_frequency,
    endDate: isValidDate(body.repeat_end) ? body.repeat_end : null,
    recordMissed: body.record_missed === '1',
  });

  function saveReceiptFrom(req, transactionId) {
    if (!req.file || !req.file.size) return;
    ledger.addReceipt(transactionId, {
      name: req.file.originalname,
      mime: req.file.mimetype,
      data: req.file.buffer,
    });
  }

  router.get('/money/new', (req, res) => {
    const type = req.query.type === 'income' ? 'income' : 'expense';
    formView(res, {
      id: null,
      type,
      amount: 0,
      amount_input: '',
      date: isValidDate(req.query.date) ? req.query.date : req.today,
      category_id: toId(req.query.category) || fallbackIds()[type],
      description: '',
      vendor: '',
      payment_method: '',
      notes: '',
      receipts: [],
      repeat: false,
      repeat_frequency: 'monthly',
      repeat_end: '',
      record_missed: false,
    });
  });

  router.post('/money', upload('receipt', 10), (req, res) => {
    const fields = readForm(req.body);
    try {
      let message = fields.type === 'income' ? 'Income recorded.' : 'Expense recorded.';
      // All or nothing, so a mistake in the repeat options does not leave a half-saved copy behind.
      db.transaction(() => {
        const id = ledger.createTransaction(fields);
        saveReceiptFrom(req, id);
        if (req.body.repeat === '1') {
          ledger.makeRecurring(id, repeatOptions(req.body), req.today);
          message += ' It will now repeat automatically.';
        }
      });
      req.flash('success', message);
      if (req.body.another === '1') return res.redirect(`/money/new?type=${fields.type}&date=${fields.date}`);
      res.redirect('/money' + (isValidDate(fields.date) ? `?month=${fields.date.slice(0, 7)}` : ''));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      res.status(400);
      formView(res, echo(req.body, fields, { id: null, type: fields.type || 'expense', receipts: [] }), { error: err.message });
    }
  });

  router.get('/money/:id/edit', numeric, (req, res) => {
    const t = findTransaction(req);
    formView(res, { ...t, amount_input: toInputAmount(t.amount), repeat: false, repeat_frequency: 'monthly', repeat_end: '', record_missed: false });
  });

  router.post('/money/:id', numeric, upload('receipt', 10), (req, res) => {
    const t = findTransaction(req);
    const fields = t.payment_id
      ? { category_id: toId(req.body.category_id), notes: req.body.notes }
      : readForm(req.body);
    try {
      db.transaction(() => {
        ledger.updateTransaction(t.id, fields);
        saveReceiptFrom(req, t.id);
        if (!t.payment_id && !t.recurring_id && req.body.repeat === '1') {
          ledger.makeRecurring(t.id, repeatOptions(req.body), req.today);
        }
      });
      req.flash('success', 'Transaction saved.');
      res.redirect(safePath(req.body.back, '/money' + `?month=${(fields.date || t.date).slice(0, 7)}`));
    } catch (err) {
      if (!(err instanceof UserError) || err.status === 404) throw err;
      res.status(400);
      formView(res, echo(req.body, { ...t, ...fields }, { id: t.id, receipts: t.receipts }), { error: err.message });
    }
  });

  router.post('/money/:id/delete', numeric, (req, res) => {
    const t = findTransaction(req);
    attempt(req, res, `/money/${t.id}/edit`, () => {
      ledger.deleteTransaction(t.id);
      back(req, res, `/money?month=${t.date.slice(0, 7)}`, 'success', 'Transaction deleted.');
    });
  });

  router.post('/money/:id/duplicate', numeric, (req, res) => {
    const t = findTransaction(req);
    attempt(req, res, '/money', () => {
      const id = ledger.duplicateTransaction(t.id, req.today);
      req.flash('success', `Copied for today. Check the details and save.`);
      res.redirect(`/money/${id}/edit`);
    });
  });

  // ---- receipts

  router.post('/money/:id/receipts', numeric, upload('receipt', 10), (req, res) => {
    const t = findTransaction(req);
    attempt(req, res, `/money/${t.id}/edit`, () => {
      if (!req.file) throw new UserError('Choose a picture or PDF of the receipt.');
      saveReceiptFrom(req, t.id);
      req.flash('success', 'Receipt attached.');
      res.redirect(`/money/${t.id}/edit#receipts`);
    });
  });

  router.get('/money/:id/receipts/:receiptId', numeric, (req, res) => {
    const r = ledger.receipt(toId(req.params.id), toId(req.params.receiptId));
    if (!r) throw notFound();
    res.set({
      'Content-Type': r.mime,
      'Content-Disposition': contentDisposition(req.query.download ? 'attachment' : 'inline', r.name),
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(Buffer.from(r.data));
  });

  router.post('/money/:id/receipts/:receiptId/delete', numeric, (req, res) => {
    const t = findTransaction(req);
    ledger.deleteReceipt(t.id, toId(req.params.receiptId));
    req.flash('success', 'Receipt removed.');
    res.redirect(`/money/${t.id}/edit#receipts`);
  });

  // ================================================================ recurring

  router.get('/money/recurring', (req, res) => {
    const rules = ledger.recurringRules();
    const active = rules.filter((r) => r.active && !r.finished);
    const fixedExpense = active.filter((r) => r.type === 'expense').reduce((s, r) => s + r.monthly, 0);
    const fixedIncome = active.filter((r) => r.type === 'income').reduce((s, r) => s + r.monthly, 0);
    const upcoming = ledger.upcomingRecurring(req.today, 30);
    res.render('ledger/recurring', {
      title: 'Recurring',
      rules,
      fixedExpense,
      fixedIncome,
      upcoming,
      dueSoon: upcoming.filter((u) => u.type === 'expense').reduce((s, u) => s + u.amount, 0),
    });
  });

  function ruleFormView(res, rule, error = null) {
    res.render('ledger/recurring-form', {
      title: rule.id ? 'Edit recurring payment' : 'New recurring payment',
      narrow: true,
      scripts: ['money'],
      rule,
      categories: ledger.categories(),
      fallbacks: fallbackIds(),
      vendors: ledger.vendors(),
      paymentMethods: ledger.PAYMENT_METHODS,
      frequencies: rec.FREQUENCIES,
      error,
    });
  }

  router.get('/money/recurring/new', (req, res) => {
    ruleFormView(res, {
      id: null,
      type: req.query.type === 'income' ? 'income' : 'expense',
      amount_input: '',
      category_id: fallbackIds()[req.query.type === 'income' ? 'income' : 'expense'],
      description: '',
      vendor: '',
      payment_method: '',
      notes: '',
      frequency: 'monthly',
      start_date: req.today,
      end_date: '',
      posted: 0,
    });
  });

  const readRule = (body) => ({
    type: body.type === 'income' ? 'income' : 'expense',
    amount: parseMoney(body.amount),
    amount_input: str(body.amount, 30),
    category_id: toId(body.category_id),
    description: body.description,
    vendor: body.vendor,
    payment_method: body.payment_method,
    notes: body.notes,
    frequency: body.frequency,
    start_date: body.start_date,
    end_date: body.ends === 'date' && isValidDate(body.end_date) ? body.end_date : null,
  });

  function checkEnds(body) {
    if (body.ends === 'date' && !isValidDate(body.end_date)) throw new UserError('Choose the date of the last payment, or choose “Never”.');
  }

  router.post('/money/recurring', (req, res) => {
    const fields = readRule(req.body);
    try {
      checkEnds(req.body);
      const id = ledger.saveRecurring(fields, req.today);
      const rule = ledger.recurringRule(id);
      let message = `“${rule.title}” will be recorded automatically (${rule.describe.toLowerCase()}).`;
      if (rule.posted) message += ` ${rule.posted} past payment${rule.posted === 1 ? ' was' : 's were'} recorded.`;
      req.flash('success', message);
      res.redirect('/money/recurring');
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      res.status(400);
      ruleFormView(res, { ...fields, id: null, posted: 0, end_date: fields.end_date || '' }, err.message);
    }
  });

  const findRule = (req) => {
    const r = ledger.recurringRule(toId(req.params.id));
    if (!r) throw notFound();
    return r;
  };

  router.get('/money/recurring/:id/edit', numeric, (req, res) => {
    const r = findRule(req);
    ruleFormView(res, { ...r, amount_input: toInputAmount(r.amount), end_date: r.end_date || '' });
  });

  router.post('/money/recurring/:id', numeric, (req, res) => {
    const r = findRule(req);
    const fields = readRule(req.body);
    try {
      checkEnds(req.body);
      ledger.saveRecurring({ ...fields, id: r.id }, req.today);
      req.flash('success', 'Recurring payment saved. Changes apply to future payments.');
      res.redirect('/money/recurring');
    } catch (err) {
      if (!(err instanceof UserError) || err.status === 404) throw err;
      res.status(400);
      ruleFormView(res, { ...r, ...fields, id: r.id, end_date: fields.end_date || '' }, err.message);
    }
  });

  router.post('/money/recurring/:id/pause', numeric, (req, res) => {
    const r = findRule(req);
    ledger.setRecurringActive(r.id, false, req.today);
    back(req, res, '/money/recurring', 'success', `“${r.title}” is paused. Nothing is recorded until you resume it.`);
  });

  router.post('/money/recurring/:id/resume', numeric, (req, res) => {
    const r = findRule(req);
    ledger.setRecurringActive(r.id, true, req.today);
    back(req, res, '/money/recurring', 'success', `“${r.title}” is running again.`);
  });

  router.post('/money/recurring/:id/delete', numeric, (req, res) => {
    const r = findRule(req);
    ledger.deleteRecurring(r.id);
    back(
      req,
      res,
      '/money/recurring',
      'success',
      `“${r.title}” was deleted.${r.posted ? ` The ${r.posted} payment${r.posted === 1 ? '' : 's'} already recorded ${r.posted === 1 ? 'is' : 'are'} kept.` : ''}`
    );
  });

  // ================================================================ categories

  router.get('/money/categories', (req, res) => {
    const all = ledger.categoriesWithUsage();
    const { start, end } = monthRange(req.today);
    const spent = new Map(ledger.topExpenseCategories(start, end, 1000).map((c) => [c.id, c.total]));
    res.render('ledger/categories', {
      title: 'Categories',
      income: all.filter((c) => c.type === 'income'),
      expense: all.filter((c) => c.type === 'expense').map((c) => ({ ...c, spent: spent.get(c.id) || 0 })),
      monthLabel: `${rec.MONTHS[Number(req.today.slice(5, 7)) - 1]}`,
    });
  });

  function categoryFormView(res, c, error = null) {
    res.render('ledger/category-form', {
      title: c.id ? 'Edit category' : 'New category',
      narrow: true,
      c,
      icons: ledger.ICON_CHOICES,
      error,
    });
  }

  const readCategory = (body) => ({
    name: body.name,
    type: body.type === 'income' ? 'income' : 'expense',
    icon: body.icon,
    budget: parseMoney(body.budget),
    budget_input: str(body.budget, 30),
  });

  router.get('/money/categories/new', (req, res) => {
    categoryFormView(res, { id: null, name: '', type: req.query.type === 'income' ? 'income' : 'expense', icon: '🏷', budget_input: '' });
  });

  router.post('/money/categories', (req, res) => {
    const c = readCategory(req.body);
    try {
      ledger.saveCategory(c);
      req.flash('success', `Category “${str(c.name, 60)}” added.`);
      res.redirect('/money/categories');
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      res.status(400);
      categoryFormView(res, { ...c, id: null }, err.message);
    }
  });

  const findCategory = (req) => {
    const c = ledger.category(toId(req.params.id));
    if (!c) throw notFound();
    return c;
  };

  router.get('/money/categories/:id/edit', numeric, (req, res) => {
    const c = findCategory(req);
    categoryFormView(res, { ...c, budget_input: c.budget ? toInputAmount(c.budget) : '' });
  });

  router.post('/money/categories/:id', numeric, (req, res) => {
    const old = findCategory(req);
    const c = readCategory(req.body);
    try {
      ledger.saveCategory({ ...c, id: old.id });
      req.flash('success', 'Category saved.');
      res.redirect('/money/categories');
    } catch (err) {
      if (!(err instanceof UserError) || err.status === 404) throw err;
      res.status(400);
      categoryFormView(res, { ...c, id: old.id }, err.message);
    }
  });

  router.get('/money/categories/:id/delete', numeric, (req, res) => {
    const c = findCategory(req);
    const usage = ledger.categoriesWithUsage().find((x) => x.id === c.id);
    res.render('ledger/category-delete', {
      title: `Delete ${c.name}`,
      narrow: true,
      c: usage,
      others: ledger.categories(c.type).filter((x) => x.id !== c.id),
    });
  });

  router.post('/money/categories/:id/delete', numeric, (req, res) => {
    const c = findCategory(req);
    attempt(req, res, `/money/categories/${c.id}/delete`, () => {
      const moveTo = req.body.mode === 'move' ? toId(req.body.move_to) : null;
      if (req.body.mode === 'move' && !moveTo) throw new UserError('Choose the category to move the transactions to.');
      ledger.deleteCategory(c.id, moveTo);
      const target = moveTo ? ledger.category(moveTo) : null;
      req.flash('success', `Category “${c.name}” deleted.${target ? ` Its transactions are now in “${target.name}”.` : ''}`);
      res.redirect('/money/categories');
    });
  });

  router.post('/money/categories/restore-defaults', (req, res) => {
    const added = ledger.restoreDefaultCategories();
    req.flash(
      'success',
      added ? `${added} standard categor${added === 1 ? 'y was' : 'ies were'} added back.` : 'All the standard categories are already there.'
    );
    res.redirect('/money/categories');
  });

  // ================================================================ reports

  function readReport(query, today) {
    const kind = ['monthly', 'annual', 'yoy'].includes(query.kind) ? query.kind : 'monthly';
    const year = /^\d{4}$/.test(query.year || '') ? Number(query.year) : Number(today.slice(0, 4));
    let month = Number(query.month);
    if (!Number.isInteger(month) || month < 1 || month > 12) month = Number(today.slice(5, 7));
    const businessName = settings.get('business_name');
    let report;
    if (kind === 'annual') report = reports.annual(db, { year, businessName });
    else if (kind === 'yoy') report = reports.yearOverYear(db, { businessName });
    else report = reports.monthly(db, { year, month, today, businessName });
    return { kind, year, month, businessName, report };
  }

  const reportQuery = (r) =>
    r.kind === 'yoy' ? '?kind=yoy' : r.kind === 'annual' ? `?kind=annual&year=${r.year}` : `?kind=monthly&year=${r.year}&month=${r.month}`;

  function reportFileName(r, ext) {
    const name = r.kind === 'yoy' ? 'Year-over-year' : r.kind === 'annual' ? `Annual-report-${r.year}` : `Monthly-report-${r.year}-${String(r.month).padStart(2, '0')}`;
    return `${name}.${ext}`;
  }

  router.get('/money/reports', (req, res) => {
    const r = readReport(req.query, req.today);
    const report = r.report;
    let links = null;
    if (r.kind === 'annual') links = report.chart.labels.map((_, i) => `/money/reports?kind=monthly&year=${r.year}&month=${i + 1}`);
    if (r.kind === 'yoy') links = report.chart.labels.map((y) => `/money/reports?kind=annual&year=${y}`);
    const currentYear = Number(req.today.slice(0, 4));
    res.render('ledger/reports', {
      title: report.title,
      scripts: ['money'],
      r,
      report,
      query: reportQuery(r),
      chart: reports.chartSvg(report.chart, { symbol: symbol(), links }),
      show: (v) => reports.display(v, symbol()),
      isNegative: reports.isNegative,
      years: ledger.years(currentYear),
      months: rec.MONTHS,
      generated: formatDate(req.today),
    });
  });

  router.get('/money/reports/export.xlsx', (req, res) => {
    const r = readReport(req.query, req.today);
    const report = r.report;
    const file = writeXlsx(reports.toSheets(report, r.businessName), { currencySymbol: symbol() });
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': contentDisposition('attachment', reportFileName(r, 'xlsx')),
      'Cache-Control': 'no-store',
    });
    res.send(file);
  });

  router.get('/money/reports/export.csv', (req, res) => {
    const r = readReport(req.query, req.today);
    const report = r.report;
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': contentDisposition('attachment', reportFileName(r, 'csv')),
      'Cache-Control': 'no-store',
    });
    res.send(toCsv(report.csv));
  });

  // ================================================================ bank & cards

  router.get('/money/bank', (req, res) => {
    res.render('ledger/bank', {
      title: 'Bank & cards',
      accounts: ledger.accounts(),
      rules: ledger.rules(),
      categories: ledger.categories(),
      selectedAccount: toId(req.query.account),
    });
  });

  router.post('/money/bank/accounts', (req, res) => {
    attempt(req, res, '/money/bank', () => {
      const id = ledger.saveAccount({ name: req.body.name, kind: req.body.kind, flip_signs: req.body.flip_signs === '1' });
      req.flash('success', `Account “${str(req.body.name, 80)}” added. You can import its statements now.`);
      res.redirect(`/money/bank?account=${id}#import`);
    });
  });

  const findAccount = (req) => {
    const a = ledger.account(toId(req.params.id));
    if (!a) throw notFound();
    return a;
  };

  router.get('/money/bank/accounts/:id/edit', numeric, (req, res) => {
    const a = findAccount(req);
    res.render('ledger/account-form', { title: 'Edit account', narrow: true, a, error: null });
  });

  router.post('/money/bank/accounts/:id', numeric, (req, res) => {
    const a = findAccount(req);
    attempt(req, res, `/money/bank/accounts/${a.id}/edit`, () => {
      ledger.saveAccount({ id: a.id, name: req.body.name, kind: req.body.kind, flip_signs: req.body.flip_signs === '1' });
      req.flash('success', 'Account saved.');
      res.redirect('/money/bank');
    });
  });

  router.post('/money/bank/accounts/:id/delete', numeric, (req, res) => {
    const a = findAccount(req);
    ledger.deleteAccount(a.id);
    req.flash('success', `Account “${a.name}” deleted. Transactions imported from it are kept.`);
    res.redirect('/money/bank');
  });

  router.post('/money/bank/rules', (req, res) => {
    attempt(req, res, '/money/bank#rules', () => {
      const ignore = req.body.category_id === 'ignore';
      ledger.saveRule({ pattern: req.body.pattern, category_id: ignore ? null : req.body.category_id, ignore });
      req.flash('success', 'Rule added. It is used the next time you import a statement.');
      res.redirect('/money/bank#rules');
    });
  });

  router.post('/money/bank/rules/:id/delete', numeric, (req, res) => {
    ledger.deleteRule(toId(req.params.id));
    req.flash('success', 'Rule deleted.');
    res.redirect('/money/bank#rules');
  });

  // ---- statement import (upload -> columns, for CSV -> review -> import)

  // Parsed statements wait here between the steps. They are small and short-lived.
  const pending = new Map();
  function sweep() {
    const now = Date.now();
    for (const [key, value] of pending) if (now - value.created > IMPORT_TTL_MS) pending.delete(key);
    while (pending.size > 30) pending.delete(pending.keys().next().value);
  }

  const findImport = (req) => {
    sweep();
    const job = pending.get(String(req.params.token || ''));
    if (!job) {
      const err = new UserError('That import has expired. Please upload the statement again.', 410);
      throw err;
    }
    const acc = ledger.account(job.accountId);
    if (!acc) throw notFound();
    return { job, acc };
  };

  /** Reads the file (again) with the job's column choices and prepares the review list. */
  function runParse(job, acc) {
    const parsed = bank.parseStatement(job.data, job.fileName, job.mapping);
    job.format = parsed.format;
    job.csvRows = parsed.csvRows ? parsed.csvRows.slice(0, 12) : null;
    job.columns = parsed.csvRows ? Math.max(0, ...parsed.csvRows.slice(0, 30).map((r) => r.length)) : 0;
    job.header = parsed.csvRows && parsed.csvHeaderRow >= 0 ? parsed.csvRows[parsed.csvHeaderRow] : null;
    job.mapping = parsed.csvMapping || job.mapping;
    job.error = parsed.error;
    job.lines = parsed.lines.slice(0, MAX_REVIEW_LINES);
    job.tooMany = parsed.lines.length > MAX_REVIEW_LINES;
    job.looksLikeCard = parsed.looksLikeCard;
    if (job.flip === null) {
      const ofx = parsed.format === 'OFX';
      job.flip = !ofx && (acc.flip_signs ? true : bank.chargesLookPositive(acc, job.lines));
      job.autoFlipped = !ofx && !acc.flip_signs && job.flip;
    }
    job.proposals = parsed.error ? [] : ledger.prepareImport(acc, job.lines, job.flip);
  }

  router.post('/money/bank/import', upload('statement', 20), (req, res) => {
    const acc = ledger.account(toId(req.body.account_id));
    if (!acc) return back(req, res, '/money/bank#import', 'error', 'Choose the account this statement is from, or add it first.');
    if (!req.file || !req.file.size) {
      return back(req, res, `/money/bank?account=${acc.id}#import`, 'error', 'Choose the statement file to import.');
    }
    sweep();
    const token = crypto.randomBytes(16).toString('hex');
    const job = {
      created: Date.now(),
      accountId: acc.id,
      fileName: str(req.file.originalname, 150) || 'statement',
      data: req.file.buffer,
      mapping: ledger.accountMapping(acc),
      flip: null,
    };
    runParse(job, acc);
    // A remembered column layout that no longer fits this file: start over with a fresh guess.
    if (job.format === 'CSV' && job.error && job.mapping && ledger.accountMapping(acc)) {
      job.mapping = null;
      runParse(job, acc);
    }
    if (!job.lines.length && job.format !== 'CSV') {
      return back(req, res, `/money/bank?account=${acc.id}#import`, 'error', job.error || 'No transactions were found in that file.');
    }
    pending.set(token, job);
    res.redirect(job.format === 'CSV' && (job.error || req.body.check_columns === '1') ? `/money/bank/import/${token}/columns` : `/money/bank/import/${token}`);
  });

  router.get('/money/bank/import/:token/columns', (req, res) => {
    const { job, acc } = findImport(req);
    if (job.format !== 'CSV') return res.redirect(`/money/bank/import/${req.params.token}`);
    res.render('ledger/import-columns', {
      title: 'Match the columns',
      scripts: ['money'],
      token: req.params.token,
      job,
      acc,
      dateFormats: bank.DATE_FORMATS,
    });
  });

  router.post('/money/bank/import/:token/columns', (req, res) => {
    const { job, acc } = findImport(req);
    const b = req.body;
    const mapping = bank.cleanMapping(
      {
        date: b.date,
        description: b.description,
        amount: b.amount_mode === 'single' ? b.amount : -1,
        debit: b.amount_mode === 'split' ? b.debit : -1,
        credit: b.amount_mode === 'split' ? b.credit : -1,
        memo: b.memo,
        reference: b.reference,
        dateFormat: b.dateFormat,
        delimiter: job.mapping ? job.mapping.delimiter : ',',
        hasHeader: b.hasHeader === '1',
      },
      job.mapping ? job.mapping.delimiter : ','
    );
    job.mapping = mapping;
    job.flip = null;
    runParse(job, acc);
    if (job.error) {
      req.flash('error', job.error);
      return res.redirect(`/money/bank/import/${req.params.token}/columns`);
    }
    ledger.saveAccountMapping(acc.id, mapping);
    res.redirect(`/money/bank/import/${req.params.token}`);
  });

  router.get('/money/bank/import/:token', (req, res) => {
    const { job, acc } = findImport(req);
    if (!job.proposals.length) return res.redirect(`/money/bank/import/${req.params.token}/columns`);
    const counts = { new: 0, duplicate: 0, possible: 0, ignored: 0 };
    for (const p of job.proposals) counts[p.status] += 1;
    res.render('ledger/import-review', {
      title: 'Review the import',
      scripts: ['money'],
      token: req.params.token,
      job,
      acc,
      counts,
      categories: ledger.categories(),
    });
  });

  router.post('/money/bank/import/:token/flip', (req, res) => {
    const { job, acc } = findImport(req);
    job.flip = !job.flip;
    job.autoFlipped = false;
    job.proposals = ledger.prepareImport(acc, job.lines, job.flip);
    res.redirect(`/money/bank/import/${req.params.token}`);
  });

  router.post('/money/bank/import/:token', (req, res) => {
    const { job, acc } = findImport(req);
    // Flat field names (inc_7, cat_7): bracketed names turn into arrays or objects unpredictably.
    const chosen = job.proposals
      .filter((p) => req.body['inc_' + p.index] === '1')
      .map((p) => {
        const c = ledger.category(req.body['cat_' + p.index]);
        return { ...p, category_id: c && c.type === p.type ? c.id : p.category_id };
      });
    const count = ledger.commitImport(acc, chosen);
    if (job.format === 'CSV' && job.mapping) ledger.saveAccountMapping(acc.id, job.mapping);
    pending.delete(req.params.token);
    req.flash(
      'success',
      count
        ? `${count} transaction${count === 1 ? '' : 's'} imported from ${job.fileName}.`
        : 'Nothing was imported: no lines were ticked.'
    );
    res.redirect(count ? '/money?period=all' : '/money/bank');
  });

  return router;
};
