'use strict';

// How the three parts of Office Manager work together:
//
//  * Invoice lines picked from inventory take those parts out of stock once
//    the invoice is sent (emailed, marked sent, or paid). Moving it back to
//    draft, editing the lines or deleting the invoice puts the right amounts
//    back, so the stock count always matches the invoices.
//  * Every payment recorded on an invoice becomes an income entry in the
//    ledger. Deleting the payment removes it again (the database does that:
//    ledger_transactions.payment_id is ON DELETE CASCADE).
//  * Receiving stock can record its cost as an expense.

const { paymentMethodLabel } = require('./constants');

const DEFAULT_PAYMENT_CATEGORY = 'Service Income';
const DEFAULT_STOCK_CATEGORY = 'Cost of Goods / Inventory';

function createLinks({ db, settings, invoices, inventory, ledger }) {
  /** The category chosen in Settings, or the standard one, or any of that type. */
  function categoryFor(type, settingKey, fallbackName) {
    const chosen = Number(settings.get(settingKey));
    if (chosen) {
      const row = db.get('SELECT id FROM ledger_categories WHERE id = ? AND type = ?', chosen, type);
      if (row) return row.id;
    }
    const byName = db.get(
      'SELECT id FROM ledger_categories WHERE type = ? AND name = ? COLLATE NOCASE',
      type,
      fallbackName
    );
    if (byName) return byName.id;
    const any = db.get('SELECT id FROM ledger_categories WHERE type = ? ORDER BY id LIMIT 1', type);
    return any ? any.id : null;
  }

  // ---- Stock follows invoices --------------------------------------------

  /**
   * Makes the stock taken by an invoice match its lines: nothing for a draft
   * (or a deleted invoice), each linked part's quantity otherwise. Works from
   * what has already been taken (the invoice's stock movements), so it can be
   * run after any change and never counts anything twice.
   */
  function syncInvoiceStock(invoiceId, { removing = false } = {}) {
    if (typeof inventory.changeStock !== 'function') return;
    const invoice = db.get('SELECT id, number, status FROM invoices WHERE id = ?', invoiceId);
    if (!invoice) return;

    const wanted = new Map(); // item id -> units the invoice should have taken
    if (!removing && invoice.status !== 'draft') {
      for (const row of db.all(
        `SELECT item_id, SUM(quantity) AS qty FROM invoice_items
         WHERE invoice_id = ? AND item_id IS NOT NULL GROUP BY item_id`,
        invoiceId
      )) {
        wanted.set(row.item_id, row.qty);
      }
    }
    const taken = new Map(); // item id -> units already taken (positive)
    for (const row of db.all(
      `SELECT item_id, -SUM(change) AS qty FROM stock_movements
       WHERE invoice_id = ? AND item_id IS NOT NULL GROUP BY item_id`,
      invoiceId
    )) {
      taken.set(row.item_id, row.qty);
    }

    for (const itemId of new Set([...wanted.keys(), ...taken.keys()])) {
      const delta = (taken.get(itemId) || 0) - (wanted.get(itemId) || 0); // + puts back, - takes out
      if (Math.abs(delta) < 1e-9) continue;
      if (!db.get('SELECT id FROM inventory_items WHERE id = ?', itemId)) continue; // item was deleted
      const note =
        delta < 0
          ? `Sold on invoice ${invoice.number}`
          : removing
            ? `Invoice ${invoice.number} deleted`
            : `Back from invoice ${invoice.number}`;
      inventory.changeStock(itemId, Math.round(delta * 10000) / 10000, {
        kind: delta < 0 ? 'sold' : 'returned',
        note,
        invoiceId,
      });
    }
    db.run('UPDATE invoices SET stock_applied = ? WHERE id = ?', wanted.size ? 1 : 0, invoiceId);
  }

  // ---- Payments become income ---------------------------------------------

  const postingPayments = () => settings.get('ledger_post_payments') !== '0';

  function recordPayment(paymentId) {
    if (!postingPayments() || typeof ledger.createTransaction !== 'function') return null;
    if (db.get('SELECT id FROM ledger_transactions WHERE payment_id = ?', paymentId)) return null;
    const p = db.get(
      `SELECT p.*, i.number, i.customer_id, i.device, c.name AS customer_name
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN customers c ON c.id = i.customer_id
       WHERE p.id = ?`,
      paymentId
    );
    if (!p || p.amount <= 0) return null;
    return ledger.createTransaction({
      type: 'income',
      category_id: categoryFor('income', 'ledger_payment_category', DEFAULT_PAYMENT_CATEGORY),
      amount: p.amount,
      date: p.paid_on,
      description: `Invoice ${p.number}` + (p.device ? ` · ${p.device.split(' · ')[0]}` : ''),
      vendor: p.customer_name,
      payment_method: paymentMethodLabel(p.method),
      notes: p.note || '',
      customer_id: p.customer_id,
      payment_id: p.id,
    });
  }

  /** Adds income entries for payments recorded before this was switched on. */
  function backfillPayments() {
    if (!postingPayments() || typeof ledger.createTransaction !== 'function') return 0;
    const missing = db.all(
      `SELECT p.id FROM payments p
       WHERE NOT EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.payment_id = p.id)
       ORDER BY p.paid_on, p.id`
    );
    db.transaction(() => missing.forEach((row) => recordPayment(row.id)));
    return missing.length;
  }

  // ---- Stock purchases become expenses -------------------------------------

  /** Called by the inventory "Receive" form when "record as an expense" is ticked. */
  function recordStockPurchase({ item, quantity, unitCost, movementId = null, date, note = '' }) {
    if (typeof ledger.createTransaction !== 'function') return null;
    const cost = unitCost != null ? unitCost : item.unit_cost;
    const amount = Math.round((Number(quantity) || 0) * (Number(cost) || 0));
    if (amount <= 0) return null;
    const qty = Number(quantity);
    return ledger.createTransaction({
      type: 'expense',
      category_id: categoryFor('expense', 'ledger_stock_category', DEFAULT_STOCK_CATEGORY),
      amount,
      date,
      description: `Stock: ${qty} × ${item.name} (${item.sku})`,
      vendor: item.supplier || '',
      payment_method: '',
      notes: note || '',
      movement_id: movementId,
    });
  }

  invoices.hooks.changed = (id) => syncInvoiceStock(id);
  invoices.hooks.removing = (id) => syncInvoiceStock(id, { removing: true });
  invoices.hooks.paymentAdded = (invoiceId, paymentId) => recordPayment(paymentId);

  return {
    syncInvoiceStock,
    recordPayment,
    backfillPayments,
    recordStockPurchase,
    categoryFor,
    paymentCategoryId: () => categoryFor('income', 'ledger_payment_category', DEFAULT_PAYMENT_CATEGORY),
    stockCategoryId: () => categoryFor('expense', 'ledger_stock_category', DEFAULT_STOCK_CATEGORY),
  };
}

module.exports = { createLinks };
