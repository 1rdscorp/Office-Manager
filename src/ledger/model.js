'use strict';

// Income and expenses (ported from Ledgerly): transactions, receipts,
// categories, recurring bills and income, bank accounts, import rules and
// statement imports. Amounts are positive whole cents; the type says which
// way the money went.

const { DEFAULT_LEDGER_CATEGORIES } = require('../db');
const { isValidDate, nowIso, addDays } = require('../dates');
const { str, like, UserError } = require('../util');
const rec = require('./recurrence');
const bank = require('./bank-import');

const PAYMENT_METHODS = ['Cash', 'Debit card', 'Credit card', 'Bank transfer', 'Check', 'Mobile payment', 'Other'];

const ICON_CHOICES = [
  '🛒', '🧰', '💼', '🏦', '↩', '🎗', '➕', '📣', '💳', '📦',
  '🤝', '🔨', '🛡', '⚖', '🍽', '📎', '👥', '🏢', '🔧', '🚚',
  '💻', '🧾', '📞', '🎓', '✈', '💡', '⛽', '🗂', '🏷', '🎁',
  '🧹', '🖨', '📚', '🏥', '🅿', '🌐', '🎨', '📷', '🧪', '🌱',
];

const TYPES = ['income', 'expense'];
const MAX_AMOUNT = 1e12; // ten billion in cents
const RECEIPT_TYPES = /^(image\/(png|jpeg|gif|webp|heic|heif)|application\/pdf)$/;

const isType = (t) => TYPES.includes(t);
const toInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// eslint-disable-next-line no-unused-vars
function createLedgerModel({ db, settings }) {
  // ------------------------------------------------------------ categories

  function categories(type) {
    return type && isType(type)
      ? db.all('SELECT * FROM ledger_categories WHERE type = ? ORDER BY name COLLATE NOCASE', type)
      : db.all("SELECT * FROM ledger_categories ORDER BY type = 'expense', name COLLATE NOCASE");
  }

  /** Categories with how often they are used, for the Categories page. */
  function categoriesWithUsage() {
    return db.all(
      `SELECT c.*,
              (SELECT COUNT(*) FROM ledger_transactions t WHERE t.category_id = c.id) AS tx_count,
              (SELECT COUNT(*) FROM ledger_recurring r WHERE r.category_id = c.id) AS rule_count,
              (SELECT COUNT(*) FROM ledger_transactions t WHERE t.category_id = c.id AND t.payment_id IS NOT NULL) AS payment_count
       FROM ledger_categories c
       ORDER BY c.type = 'expense', c.name COLLATE NOCASE`
    );
  }

  const category = (id) => (toInt(id) ? db.get('SELECT * FROM ledger_categories WHERE id = ?', toInt(id)) || null : null);

  const categoryByName = (type, name) =>
    db.get('SELECT * FROM ledger_categories WHERE type = ? AND name = ? COLLATE NOCASE', type, String(name || '')) || null;

  /** The category used when none is given: "Other Income" / "Miscellaneous", or any of that type. */
  function fallbackCategory(type) {
    return (
      categoryByName(type, type === 'income' ? 'Other Income' : 'Miscellaneous') ||
      db.get('SELECT * FROM ledger_categories WHERE type = ? ORDER BY id LIMIT 1', type) ||
      null
    );
  }

  function saveCategory(input) {
    const id = toInt(input.id);
    const old = id ? category(id) : null;
    if (id && !old) throw new UserError('That category no longer exists.', 404);
    const name = str(input.name, 60).replace(/\s+/g, ' ');
    const type = isType(input.type) ? input.type : old ? old.type : 'expense';
    if (!name) throw new UserError('Enter a category name.');
    const taken = db.get(
      'SELECT id FROM ledger_categories WHERE type = ? AND name = ? COLLATE NOCASE AND id IS NOT ?',
      type,
      name,
      id
    );
    if (taken) throw new UserError(`There is already ${type === 'income' ? 'an income' : 'an expense'} category named “${name}”.`);
    const icon = str(input.icon, 16) || '🏷';
    const budget = type === 'income' ? 0 : Math.max(0, Math.min(MAX_AMOUNT, Math.round(Number(input.budget) || 0)));
    const now = nowIso();
    return db.transaction(() => {
      if (!old) {
        const r = db.run(
          'INSERT INTO ledger_categories (name, type, icon, budget, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          name,
          type,
          icon,
          budget,
          now,
          now
        );
        return Number(r.lastInsertRowid);
      }
      if (old.type !== type) {
        const payments = db.get(
          'SELECT COUNT(*) AS n FROM ledger_transactions WHERE category_id = ? AND payment_id IS NOT NULL',
          id
        ).n;
        if (payments) {
          throw new UserError('This category holds invoice payments, which are always income, so it can not become an expense category.');
        }
        // Everything in the category changes side with it.
        db.run('UPDATE ledger_transactions SET type = ?, updated_at = ? WHERE category_id = ?', type, now, id);
        db.run('UPDATE ledger_recurring SET type = ?, updated_at = ? WHERE category_id = ?', type, now, id);
      }
      db.run(
        'UPDATE ledger_categories SET name = ?, type = ?, icon = ?, budget = ?, updated_at = ? WHERE id = ?',
        name,
        type,
        icon,
        budget,
        now,
        id
      );
      return id;
    });
  }

  /**
   * Deletes a category. Its transactions and recurring rules move to `moveTo`
   * (a category of the same type), or are deleted with it when moveTo is empty.
   */
  function deleteCategory(id, moveTo) {
    const c = category(id);
    if (!c) throw new UserError('That category no longer exists.', 404);
    const target = moveTo ? category(moveTo) : null;
    if (moveTo && (!target || target.id === c.id)) throw new UserError('Choose a category to move the transactions to.');
    if (target && target.type !== c.type) throw new UserError(`Choose another ${c.type} category to move the transactions to.`);
    return db.transaction(() => {
      if (target) {
        const now = nowIso();
        db.run('UPDATE ledger_transactions SET category_id = ?, updated_at = ? WHERE category_id = ?', target.id, now, c.id);
        db.run('UPDATE ledger_recurring SET category_id = ?, updated_at = ? WHERE category_id = ?', target.id, now, c.id);
      } else {
        const payments = db.get(
          'SELECT COUNT(*) AS n FROM ledger_transactions WHERE category_id = ? AND payment_id IS NOT NULL',
          c.id
        ).n;
        if (payments) {
          throw new UserError(
            `This category holds ${payments} invoice payment${payments === 1 ? '' : 's'}. Move its transactions to another income category instead.`
          );
        }
        db.run('DELETE FROM ledger_transactions WHERE category_id = ?', c.id);
        db.run('DELETE FROM ledger_recurring WHERE category_id = ?', c.id);
      }
      db.run('DELETE FROM ledger_categories WHERE id = ?', c.id);
      return c;
    });
  }

  /** Adds any of the standard categories that are missing. Returns how many were added. */
  function restoreDefaultCategories() {
    const now = nowIso();
    let added = 0;
    db.transaction(() => {
      for (const [name, type, icon] of DEFAULT_LEDGER_CATEGORIES) {
        if (categoryByName(type, name)) continue;
        db.run(
          'INSERT INTO ledger_categories (name, type, icon, budget, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
          name,
          type,
          icon,
          now,
          now
        );
        added += 1;
      }
    });
    return added;
  }

  // ------------------------------------------------------------ transactions

  /** Checks and tidies transaction fields. Throws UserError with a friendly message. */
  function cleanTransaction(input, existing = null) {
    const base = existing || {};
    const pick = (key) => (input[key] !== undefined ? input[key] : base[key]);
    const type = pick('type');
    if (!isType(type)) throw new UserError('Choose whether this is income or an expense.');
    const amount = Math.round(Number(pick('amount')));
    if (!Number.isFinite(amount) || amount <= 0) throw new UserError('Enter an amount greater than zero.');
    if (amount > MAX_AMOUNT) throw new UserError('That amount is too large.');
    const date = pick('date');
    if (!isValidDate(date)) throw new UserError('Choose a valid date.');

    let categoryId = pick('category_id');
    let cat = null;
    if (categoryId !== undefined && categoryId !== null && categoryId !== '') {
      cat = category(categoryId);
      if (!cat) throw new UserError('Choose a category.');
      if (cat.type !== type) throw new UserError(`Choose an ${type === 'income' ? 'income' : 'expense'} category.`);
    } else {
      cat = fallbackCategory(type);
    }
    categoryId = cat ? cat.id : null;

    const optionalId = (key) => {
      const v = pick(key);
      return v === undefined || v === null || v === '' ? null : toInt(v);
    };
    return {
      type,
      category_id: categoryId,
      amount,
      date,
      description: str(pick('description'), 200),
      vendor: str(pick('vendor'), 120),
      payment_method: str(pick('payment_method'), 60),
      notes: str(pick('notes'), 2000),
      customer_id: optionalId('customer_id'),
      payment_id: optionalId('payment_id'),
      movement_id: optionalId('movement_id'),
      recurring_id: optionalId('recurring_id'),
      account_id: optionalId('account_id'),
      external_id: str(pick('external_id'), 200),
    };
  }

  function insertTransaction(t, now = nowIso()) {
    const r = db.run(
      `INSERT INTO ledger_transactions
         (type, category_id, amount, date, description, vendor, payment_method, notes,
          recurring_id, account_id, external_id, customer_id, payment_id, movement_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.type,
      t.category_id,
      t.amount,
      t.date,
      t.description,
      t.vendor,
      t.payment_method,
      t.notes,
      t.recurring_id,
      t.account_id,
      t.external_id,
      t.customer_id,
      t.payment_id,
      t.movement_id,
      now,
      now
    );
    return Number(r.lastInsertRowid);
  }

  /** Records a transaction. fields: { type, amount (cents), date, category_id, description, ... }. */
  function createTransaction(fields) {
    return insertTransaction(cleanTransaction(fields || {}));
  }

  const getRow = (id) => (toInt(id) ? db.get('SELECT * FROM ledger_transactions WHERE id = ?', toInt(id)) || null : null);

  /** One transaction with its category, receipts and the invoice it came from. */
  function getTransaction(id) {
    const t = db.get(
      `SELECT t.*, c.name AS category_name, c.icon AS category_icon, cu.name AS customer_name,
              p.invoice_id, i.number AS invoice_number, a.name AS account_name,
              r.id AS rule_id, r.frequency AS rule_frequency, r.active AS rule_active
       FROM ledger_transactions t
       LEFT JOIN ledger_categories c ON c.id = t.category_id
       LEFT JOIN customers cu ON cu.id = t.customer_id
       LEFT JOIN payments p ON p.id = t.payment_id
       LEFT JOIN invoices i ON i.id = p.invoice_id
       LEFT JOIN ledger_accounts a ON a.id = t.account_id
       LEFT JOIN ledger_recurring r ON r.id = t.recurring_id
       WHERE t.id = ?`,
      toInt(id)
    );
    if (!t) return null;
    t.receipts = db.all(
      'SELECT id, name, mime, size, created_at FROM ledger_receipts WHERE transaction_id = ? ORDER BY id',
      t.id
    );
    return t;
  }

  /**
   * Changes a transaction. One recorded from an invoice payment belongs to the
   * invoice: only its category and notes can change here.
   */
  function updateTransaction(id, fields) {
    const existing = getRow(id);
    if (!existing) throw new UserError('That transaction no longer exists.', 404);
    let input = { ...fields };
    if (existing.payment_id) {
      input = { category_id: fields.category_id, notes: fields.notes };
      if (input.category_id === undefined) delete input.category_id;
      if (input.notes === undefined) delete input.notes;
    }
    // Links to other records are kept unless the caller sets them on purpose.
    for (const key of ['customer_id', 'payment_id', 'movement_id', 'recurring_id', 'account_id', 'external_id']) {
      if (!(key in (fields || {})) || existing.payment_id) delete input[key];
    }
    const t = cleanTransaction(input, existing);
    db.run(
      `UPDATE ledger_transactions SET
         type = ?, category_id = ?, amount = ?, date = ?, description = ?, vendor = ?,
         payment_method = ?, notes = ?, recurring_id = ?, account_id = ?, external_id = ?,
         customer_id = ?, payment_id = ?, movement_id = ?, updated_at = ?
       WHERE id = ?`,
      t.type,
      t.category_id,
      t.amount,
      t.date,
      t.description,
      t.vendor,
      t.payment_method,
      t.notes,
      t.recurring_id,
      t.account_id,
      t.external_id,
      t.customer_id,
      t.payment_id,
      t.movement_id,
      nowIso(),
      existing.id
    );
    return existing.id;
  }

  /** Deletes a transaction and its receipts. Invoice payments are removed from the invoice instead. */
  function deleteTransaction(id, { force = false } = {}) {
    const existing = getRow(id);
    if (!existing) return false;
    if (existing.payment_id && !force) {
      throw new UserError('This income was recorded from an invoice payment. Remove the payment on the invoice instead.');
    }
    db.run('DELETE FROM ledger_transactions WHERE id = ?', existing.id);
    return true;
  }

  /** Deletes several; invoice payments are skipped. Returns { deleted, skipped }. */
  function deleteTransactions(ids) {
    let deleted = 0;
    let skipped = 0;
    db.transaction(() => {
      for (const id of ids) {
        const row = getRow(id);
        if (!row) continue;
        if (row.payment_id) {
          skipped += 1;
          continue;
        }
        db.run('DELETE FROM ledger_transactions WHERE id = ?', row.id);
        deleted += 1;
      }
    });
    return { deleted, skipped };
  }

  /** A copy of a transaction dated `date` (receipts and links are not copied). */
  function duplicateTransaction(id, date) {
    const t = getRow(id);
    if (!t) throw new UserError('That transaction no longer exists.', 404);
    return createTransaction({
      type: t.type,
      category_id: t.category_id,
      amount: t.amount,
      date,
      description: t.description,
      vendor: t.vendor,
      payment_method: t.payment_method,
      notes: t.notes,
      customer_id: t.customer_id,
    });
  }

  function filterSql({ from, to, type, categoryId, q, accountId } = {}) {
    const where = [];
    const params = [];
    if (from) {
      where.push('t.date >= ?');
      params.push(from);
    }
    if (to) {
      where.push('t.date <= ?');
      params.push(to);
    }
    if (isType(type)) {
      where.push('t.type = ?');
      params.push(type);
    }
    if (toInt(categoryId)) {
      where.push('t.category_id = ?');
      params.push(toInt(categoryId));
    }
    if (toInt(accountId)) {
      where.push('t.account_id = ?');
      params.push(toInt(accountId));
    }
    if (q) {
      const words = String(q).split(/\s+/).filter(Boolean).slice(0, 8);
      for (const word of words) {
        where.push(
          `(t.description LIKE ? ESCAPE '\\' OR t.vendor LIKE ? ESCAPE '\\' OR t.notes LIKE ? ESCAPE '\\'
            OR t.payment_method LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR cu.name LIKE ? ESCAPE '\\'
            OR i.number LIKE ? ESCAPE '\\' OR printf('%.2f', t.amount / 100.0) LIKE ? ESCAPE '\\')`
        );
        for (let i = 0; i < 8; i++) params.push(like(word));
      }
    }
    return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
  }

  const LIST_FROM = `
    FROM ledger_transactions t
    LEFT JOIN ledger_categories c ON c.id = t.category_id
    LEFT JOIN customers cu ON cu.id = t.customer_id
    LEFT JOIN payments p ON p.id = t.payment_id
    LEFT JOIN invoices i ON i.id = p.invoice_id`;

  /** Transactions matching the filters, newest first. */
  function listTransactions(filters = {}, limit = 2000) {
    const { where, params } = filterSql(filters);
    return db.all(
      `SELECT t.*, c.name AS category_name, c.icon AS category_icon, cu.name AS customer_name,
              p.invoice_id, i.number AS invoice_number,
              (SELECT COUNT(*) FROM ledger_receipts r WHERE r.transaction_id = t.id) AS receipt_count
       ${LIST_FROM} ${where}
       ORDER BY t.date DESC, t.id DESC
       LIMIT ${Math.max(1, Math.min(Number(limit) || 2000, 100000))}`,
      ...params
    );
  }

  function filteredTotals(filters = {}) {
    const { where, params } = filterSql(filters);
    const row = db.get(
      `SELECT COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount END), 0) AS income,
              COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount END), 0) AS expense,
              COUNT(*) AS count
       ${LIST_FROM} ${where}`,
      ...params
    );
    return { income: row.income, expense: row.expense, net: row.income - row.expense, count: row.count };
  }

  /** Income, expenses and profit between two dates (inclusive). */
  const totals = (from, to) => filteredTotals({ from, to });

  /** Vendors and customers typed before, for autocomplete. */
  function vendors() {
    return db
      .all(
        `SELECT vendor AS name, MAX(date) AS last FROM ledger_transactions WHERE vendor != '' GROUP BY vendor COLLATE NOCASE
         ORDER BY last DESC LIMIT 400`
      )
      .map((r) => r.name);
  }

  /** Years that have transactions, newest first (always includes `currentYear`). */
  function years(currentYear) {
    const ys = db
      .all("SELECT DISTINCT CAST(substr(date, 1, 4) AS INTEGER) AS y FROM ledger_transactions ORDER BY y DESC")
      .map((r) => r.y)
      .filter((y) => y > 1900);
    if (currentYear && !ys.includes(currentYear)) ys.push(currentYear);
    return ys.sort((a, b) => b - a);
  }

  /** Income and expenses for each of the `months` months ending with endMonth ('YYYY-MM'). */
  function monthlySeries(endMonth, months = 12) {
    const [ey, em] = String(endMonth).split('-').map(Number);
    const out = [];
    for (let i = months - 1; i >= 0; i--) {
      const index = ey * 12 + (em - 1) - i;
      const y = Math.floor(index / 12);
      const m = (index % 12) + 1;
      const month = `${y}-${String(m).padStart(2, '0')}`;
      out.push({ month, label: rec.MONTHS[m - 1].slice(0, 3), income: 0, expense: 0 });
    }
    if (!out.length) return out;
    const rows = db.all(
      `SELECT substr(date, 1, 7) AS month, type, SUM(amount) AS total
       FROM ledger_transactions WHERE date >= ? AND date <= ? GROUP BY month, type`,
      out[0].month + '-01',
      out[out.length - 1].month + '-31'
    );
    const byMonth = new Map(out.map((o) => [o.month, o]));
    for (const r of rows) {
      const o = byMonth.get(r.month);
      if (o) o[r.type] = r.total;
    }
    return out;
  }

  /** The biggest expense categories between two dates, with their monthly budget. */
  function topExpenseCategories(from, to, limit = 5) {
    return db.all(
      `SELECT c.id, c.name, c.icon, c.budget, SUM(t.amount) AS total
       FROM ledger_transactions t JOIN ledger_categories c ON c.id = t.category_id
       WHERE t.type = 'expense' AND t.date BETWEEN ? AND ?
       GROUP BY c.id ORDER BY total DESC LIMIT ?`,
      from,
      to,
      Math.max(1, Number(limit) || 5)
    );
  }

  // ------------------------------------------------------------ receipts

  function addReceipt(transactionId, { name, mime, data }) {
    const t = getRow(transactionId);
    if (!t) throw new UserError('That transaction no longer exists.', 404);
    if (!data || !data.length) throw new UserError('That file is empty.');
    const type = String(mime || '').toLowerCase();
    if (!RECEIPT_TYPES.test(type)) throw new UserError('Receipts can be pictures (JPG, PNG, HEIC…) or PDF files.');
    const count = db.get('SELECT COUNT(*) AS n FROM ledger_receipts WHERE transaction_id = ?', t.id).n;
    if (count >= 20) throw new UserError('A transaction can have up to 20 receipts.');
    const r = db.run(
      'INSERT INTO ledger_receipts (transaction_id, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      t.id,
      str(name, 150) || 'receipt',
      type,
      data.length,
      data,
      nowIso()
    );
    return Number(r.lastInsertRowid);
  }

  const receipt = (transactionId, receiptId) =>
    db.get('SELECT * FROM ledger_receipts WHERE id = ? AND transaction_id = ?', toInt(receiptId), toInt(transactionId)) ||
    null;

  const deleteReceipt = (transactionId, receiptId) =>
    db.run('DELETE FROM ledger_receipts WHERE id = ? AND transaction_id = ?', toInt(receiptId), toInt(transactionId))
      .changes > 0;

  // ------------------------------------------------------------ recurring

  function decorateRule(r) {
    if (!r) return r;
    r.describe = rec.describe(r);
    r.frequency_label = rec.frequencyLabel(r.frequency);
    r.monthly = rec.monthlyEquivalent(r);
    r.finished = rec.isFinished(r);
    r.title = r.description || r.vendor || r.category_name || 'Recurring payment';
    return r;
  }

  const RULE_SQL = `
    SELECT r.*, c.name AS category_name, c.icon AS category_icon,
           (SELECT COUNT(*) FROM ledger_transactions t WHERE t.recurring_id = r.id) AS posted
    FROM ledger_recurring r LEFT JOIN ledger_categories c ON c.id = r.category_id`;

  const recurringRules = () =>
    db.all(RULE_SQL + ' ORDER BY r.active DESC, r.next_date IS NULL, r.next_date, r.id').map(decorateRule);

  const recurringRule = (id) => (toInt(id) ? decorateRule(db.get(RULE_SQL + ' WHERE r.id = ?', toInt(id))) || null : null);

  function cleanRule(input) {
    const amount = Math.round(Number(input.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new UserError('Enter an amount greater than zero.');
    if (amount > MAX_AMOUNT) throw new UserError('That amount is too large.');
    const cat = category(input.category_id);
    if (!cat) throw new UserError('Choose a category.');
    if (!isValidDate(input.start_date)) throw new UserError('Choose the date of the first payment.');
    const endDate = input.end_date ? input.end_date : null;
    if (endDate && !isValidDate(endDate)) throw new UserError('Choose a valid end date.');
    if (endDate && endDate < input.start_date) throw new UserError('The end date is before the first payment.');
    const frequency = rec.isFrequency(input.frequency) ? input.frequency : 'monthly';
    return {
      type: cat.type,
      category_id: cat.id,
      amount,
      description: str(input.description, 200),
      vendor: str(input.vendor, 120),
      payment_method: str(input.payment_method, 60),
      notes: str(input.notes, 2000),
      frequency,
      // Weekly rules follow the weekday of the first payment; the others its day of the month.
      day: Number(input.start_date.slice(8, 10)),
      start_date: input.start_date,
      end_date: endDate,
    };
  }

  /**
   * Creates or edits a recurring rule, then records any payments now due.
   * Editing changes future payments only: past ones stay as they were recorded.
   */
  function saveRecurring(input, today) {
    const r = cleanRule(input);
    const id = toInt(input.id);
    const old = id ? db.get('SELECT * FROM ledger_recurring WHERE id = ?', id) : null;
    if (id && !old) throw new UserError('That recurring rule no longer exists.', 404);
    const now = nowIso();
    const saved = db.transaction(() => {
      if (!old) {
        const nextDate = input.next_date && isValidDate(input.next_date) ? input.next_date : r.start_date;
        const res = db.run(
          `INSERT INTO ledger_recurring
             (type, category_id, amount, description, vendor, payment_method, notes, frequency, day,
              start_date, end_date, next_date, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          r.type,
          r.category_id,
          r.amount,
          r.description,
          r.vendor,
          r.payment_method,
          r.notes,
          r.frequency,
          r.day,
          r.start_date,
          r.end_date,
          nextDate,
          now,
          now
        );
        return Number(res.lastInsertRowid);
      }
      let nextDate = old.next_date;
      const scheduleChanged = old.frequency !== r.frequency || old.start_date !== r.start_date;
      if (scheduleChanged) {
        const posted = db.get('SELECT COUNT(*) AS n FROM ledger_transactions WHERE recurring_id = ?', id).n;
        // Past payments are already recorded: continue the new schedule from today.
        nextDate = posted > 0 ? rec.firstOnOrAfter(r, today > r.start_date ? today : r.start_date) : r.start_date;
      }
      db.run(
        `UPDATE ledger_recurring SET type = ?, category_id = ?, amount = ?, description = ?, vendor = ?,
           payment_method = ?, notes = ?, frequency = ?, day = ?, start_date = ?, end_date = ?, next_date = ?, updated_at = ?
         WHERE id = ?`,
        r.type,
        r.category_id,
        r.amount,
        r.description,
        r.vendor,
        r.payment_method,
        r.notes,
        r.frequency,
        r.day,
        r.start_date,
        r.end_date,
        nextDate,
        now,
        id
      );
      return id;
    });
    postDueRecurring(today);
    return saved;
  }

  /**
   * Turns a transaction into the first payment of a recurring series.
   * recordMissed: also record the payments that fell due between its date and today.
   */
  function makeRecurring(transactionId, { frequency, endDate = null, recordMissed = false }, today) {
    const t = getRow(transactionId);
    if (!t) throw new UserError('That transaction no longer exists.', 404);
    if (t.payment_id) throw new UserError('Invoice payments can not repeat.');
    if (t.recurring_id) throw new UserError('This transaction is already part of a recurring series.');
    const freq = rec.isFrequency(frequency) ? frequency : 'monthly';
    const day = Number(t.date.slice(8, 10));
    let next = rec.advance(t.date, freq, day);
    if (!recordMissed) {
      let guard = 0;
      while (next <= today && guard++ < 5000) next = rec.advance(next, freq, day);
    }
    let description = t.description;
    if (!description && !t.vendor) description = (category(t.category_id) || {}).name || '';
    return db.transaction(() => {
      const ruleId = saveRecurring(
        {
          category_id: t.category_id,
          amount: t.amount,
          description,
          vendor: t.vendor,
          payment_method: t.payment_method,
          notes: t.notes,
          frequency: freq,
          start_date: t.date,
          end_date: endDate || null,
          next_date: next,
        },
        today
      );
      db.run('UPDATE ledger_transactions SET recurring_id = ?, updated_at = ? WHERE id = ?', ruleId, nowIso(), t.id);
      return ruleId;
    });
  }

  /** Pauses or resumes a rule. Resuming skips the payments that fell due while paused. */
  function setRecurringActive(id, active, today) {
    const r = db.get('SELECT * FROM ledger_recurring WHERE id = ?', toInt(id));
    if (!r) throw new UserError('That recurring rule no longer exists.', 404);
    let next = r.next_date;
    if (active && next && next < today) next = rec.firstOnOrAfter(r, today);
    db.run(
      'UPDATE ledger_recurring SET active = ?, next_date = ?, updated_at = ? WHERE id = ?',
      active ? 1 : 0,
      next,
      nowIso(),
      r.id
    );
    if (active) postDueRecurring(today);
  }

  /** Deletes a rule. Payments already recorded are kept. */
  function deleteRecurring(id) {
    // ON DELETE SET NULL unlinks the recorded payments.
    return db.run('DELETE FROM ledger_recurring WHERE id = ?', toInt(id)).changes > 0;
  }

  /**
   * Records every payment of every active rule that is due on or before today.
   * Safe to run any number of times: each rule's next_date moves past what it
   * recorded, in the same database transaction.
   */
  function postDueRecurring(today) {
    if (!isValidDate(today)) return 0;
    let posted = 0;
    db.transaction(() => {
      const rules = db.all(
        `SELECT r.*, c.type AS category_type FROM ledger_recurring r
         JOIN ledger_categories c ON c.id = r.category_id
         WHERE r.active = 1 AND r.next_date IS NOT NULL AND r.next_date <= ?`,
        today
      );
      const now = nowIso();
      for (const r of rules) {
        let next = r.next_date;
        let guard = 0;
        while (next && next <= today && !(r.end_date && next > r.end_date) && guard++ < 1000) {
          insertTransaction(
            {
              type: r.category_type,
              category_id: r.category_id,
              amount: r.amount,
              date: next,
              description: r.description,
              vendor: r.vendor,
              payment_method: r.payment_method,
              notes: r.notes,
              recurring_id: r.id,
              account_id: null,
              external_id: '',
              customer_id: null,
              payment_id: null,
              movement_id: null,
            },
            now
          );
          posted += 1;
          next = rec.advance(next, r.frequency, r.day);
        }
        if (next !== r.next_date) {
          db.run('UPDATE ledger_recurring SET next_date = ?, updated_at = ? WHERE id = ?', next, now, r.id);
        }
      }
    });
    return posted;
  }

  /** Payments due in the next `days` days (from today, inclusive), soonest first. */
  function upcomingRecurring(today, days = 30) {
    const to = addDays(today, days);
    const out = [];
    for (const rule of recurringRules()) {
      if (!rule.active) continue;
      for (const date of rec.occurrences(rule, today, to, 60)) {
        out.push({ rule, date, amount: rule.amount, type: rule.type, title: rule.title });
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date) || a.rule.id - b.rule.id);
  }

  // ------------------------------------------------------------ bank accounts and rules

  const accounts = () =>
    db.all(
      `SELECT a.*, (SELECT COUNT(*) FROM ledger_transactions t WHERE t.account_id = a.id) AS tx_count,
              (SELECT MAX(date) FROM ledger_transactions t WHERE t.account_id = a.id) AS last_date
       FROM ledger_accounts a ORDER BY a.name COLLATE NOCASE`
    );
  const account = (id) => (toInt(id) ? db.get('SELECT * FROM ledger_accounts WHERE id = ?', toInt(id)) || null : null);

  function saveAccount(input) {
    const id = toInt(input.id);
    if (id && !account(id)) throw new UserError('That account no longer exists.', 404);
    const name = str(input.name, 80);
    if (!name) throw new UserError('Enter a name for the account, for example “Business checking”.');
    const kind = input.kind === 'card' ? 'card' : 'bank';
    const flip = input.flip_signs ? 1 : 0;
    const now = nowIso();
    if (id) {
      db.run(
        'UPDATE ledger_accounts SET name = ?, kind = ?, flip_signs = ?, updated_at = ? WHERE id = ?',
        name,
        kind,
        flip,
        now,
        id
      );
      return id;
    }
    return Number(
      db.run(
        'INSERT INTO ledger_accounts (name, kind, flip_signs, csv_mapping, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        name,
        kind,
        flip,
        '',
        now,
        now
      ).lastInsertRowid
    );
  }

  /** Deletes an account. Its imported transactions are kept. */
  const deleteAccount = (id) => db.run('DELETE FROM ledger_accounts WHERE id = ?', toInt(id)).changes > 0;

  function saveAccountMapping(id, mapping) {
    db.run('UPDATE ledger_accounts SET csv_mapping = ?, updated_at = ? WHERE id = ?', JSON.stringify(mapping), nowIso(), toInt(id));
  }

  function accountMapping(acc) {
    try {
      const m = acc && acc.csv_mapping ? JSON.parse(acc.csv_mapping) : null;
      return m ? bank.cleanMapping(m, m.delimiter || ',') : null;
    } catch {
      return null;
    }
  }

  const rules = () =>
    db.all(
      `SELECT r.*, c.name AS category_name, c.icon AS category_icon, c.type AS category_type
       FROM ledger_rules r LEFT JOIN ledger_categories c ON c.id = r.category_id
       ORDER BY r.pattern COLLATE NOCASE`
    );

  function saveRule(input) {
    const id = toInt(input.id);
    const pattern = str(input.pattern, 100);
    if (pattern.length < 2) throw new UserError('Enter at least two characters of the bank’s description to match.');
    const ignore = input.ignore ? 1 : 0;
    let categoryId = null;
    if (!ignore) {
      const c = category(input.category_id);
      if (!c) throw new UserError('Choose the category to use, or choose “Skip these lines”.');
      categoryId = c.id;
    }
    const dup = db.get('SELECT id FROM ledger_rules WHERE pattern = ? COLLATE NOCASE AND id IS NOT ?', pattern, id);
    if (dup) throw new UserError(`There is already a rule for “${pattern}”.`);
    const now = nowIso();
    if (id) {
      db.run(
        'UPDATE ledger_rules SET pattern = ?, category_id = ?, ignore = ?, updated_at = ? WHERE id = ?',
        pattern,
        categoryId,
        ignore,
        now,
        id
      );
      return id;
    }
    return Number(
      db.run(
        'INSERT INTO ledger_rules (pattern, category_id, ignore, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        pattern,
        categoryId,
        ignore,
        now,
        now
      ).lastInsertRowid
    );
  }

  const deleteRule = (id) => db.run('DELETE FROM ledger_rules WHERE id = ?', toInt(id)).changes > 0;

  // ------------------------------------------------------------ statement import

  /** Everything suggestCategory needs, read once per import. */
  function suggestionLookup() {
    const history = new Map();
    // Newest first, so your latest choice for a payee wins.
    const rows = db.all(
      `SELECT type, description, vendor, category_id FROM ledger_transactions
       WHERE category_id IS NOT NULL ORDER BY date DESC, id DESC LIMIT 20000`
    );
    for (const r of rows) {
      for (const text of [r.description, r.vendor]) {
        const key = text ? bank.payeeKey(text) : '';
        if (key && !history.has(r.type + '|' + key)) history.set(r.type + '|' + key, r.category_id);
      }
    }
    return {
      rules: db.all('SELECT pattern, category_id, ignore FROM ledger_rules'),
      categories: db.all('SELECT id, name, type FROM ledger_categories'),
      history,
    };
  }

  /**
   * Turns statement lines into proposed transactions for review.
   * flip: the statement shows money going out as positive numbers.
   */
  function prepareImport(acc, lines, flip = false) {
    const lookup = suggestionLookup();
    const claimed = new Set();
    return lines.map((line, index) => {
      const amount = flip ? -line.amount : line.amount;
      const type = amount >= 0 ? 'income' : 'expense';
      const description = bank.cleanDescription(line.description);
      let notes = line.memo ? `${line.description} — ${line.memo}` : line.description;
      if (notes === description) notes = '';
      const sg = bank.suggestCategory(lookup, `${line.description} ${line.memo || ''}`, type);
      const p = {
        index,
        date: line.date,
        type,
        amount: Math.abs(amount),
        description,
        raw: line.description,
        notes,
        external_id: line.externalId,
        category_id: sg.categoryId,
        status: 'new',
        note: '',
        include: true,
      };
      const seen = db.get(
        'SELECT 1 AS x FROM ledger_transactions WHERE account_id = ? AND external_id = ? LIMIT 1',
        acc.id,
        line.externalId
      );
      if (seen) {
        p.status = 'duplicate';
        p.note = 'Already imported';
        p.include = false;
      } else if (sg.ignore) {
        p.status = 'ignored';
        p.note = 'Skipped by one of your rules';
        p.include = false;
      } else if (sg.transfer) {
        p.status = 'ignored';
        p.note = 'Looks like a card payment or a transfer between your own accounts, so it is left out to avoid counting it twice';
        p.include = false;
      } else {
        // Same amount and type within 3 days: probably entered by hand or by a recurring rule.
        const candidates = db.all(
          `SELECT t.id, t.description, t.date, c.name AS category_name FROM ledger_transactions t
           LEFT JOIN ledger_categories c ON c.id = t.category_id
           WHERE t.type = ? AND t.amount = ? AND t.external_id = '' AND t.date BETWEEN ? AND ?
           ORDER BY t.date`,
          type,
          p.amount,
          addDays(line.date, -3),
          addDays(line.date, 3)
        );
        const match = candidates.find((x) => !claimed.has(x.id));
        if (match) {
          claimed.add(match.id);
          p.status = 'possible';
          p.note = `Possible duplicate of “${match.description || match.category_name || 'a transaction'}” on ${match.date}`;
          p.include = false;
        } else {
          p.note =
            sg.source === 'rule'
              ? 'Category from your rule'
              : sg.source === 'history'
                ? 'Category from your past choices'
                : sg.source === 'keyword'
                  ? 'Category suggested'
                  : 'Please check the category';
        }
      }
      return p;
    });
  }

  /** Imports the chosen proposals for an account. Lines already imported are skipped. Returns the count. */
  function commitImport(acc, proposals) {
    let count = 0;
    db.transaction(() => {
      const now = nowIso();
      for (const p of proposals) {
        const cat = category(p.category_id);
        if (!cat || !(p.amount > 0) || !isValidDate(p.date)) continue;
        if (
          p.external_id &&
          db.get('SELECT 1 AS x FROM ledger_transactions WHERE account_id = ? AND external_id = ?', acc.id, p.external_id)
        ) {
          continue;
        }
        insertTransaction(
          {
            type: cat.type,
            category_id: cat.id,
            amount: p.amount,
            date: p.date,
            description: str(p.description, 200),
            vendor: '',
            payment_method: acc.name,
            notes: str(p.notes, 2000),
            recurring_id: null,
            account_id: acc.id,
            external_id: str(p.external_id, 200),
            customer_id: null,
            payment_id: null,
            movement_id: null,
          },
          now
        );
        count += 1;
      }
    });
    return count;
  }

  return {
    PAYMENT_METHODS,
    ICON_CHOICES,
    // categories
    categories,
    categoriesWithUsage,
    category,
    categoryByName,
    fallbackCategory,
    saveCategory,
    deleteCategory,
    restoreDefaultCategories,
    // transactions
    createTransaction,
    updateTransaction,
    deleteTransaction,
    deleteTransactions,
    duplicateTransaction,
    getTransaction,
    listTransactions,
    filteredTotals,
    totals,
    vendors,
    years,
    monthlySeries,
    topExpenseCategories,
    // receipts
    addReceipt,
    receipt,
    deleteReceipt,
    // recurring
    recurringRules,
    recurringRule,
    saveRecurring,
    makeRecurring,
    setRecurringActive,
    deleteRecurring,
    postDueRecurring,
    upcomingRecurring,
    // bank
    accounts,
    account,
    saveAccount,
    deleteAccount,
    saveAccountMapping,
    accountMapping,
    rules,
    saveRule,
    deleteRule,
    prepareImport,
    commitImport,
  };
}

module.exports = { createLedgerModel, PAYMENT_METHODS, ICON_CHOICES };
