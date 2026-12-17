'use strict';

// Inventory pages: the item list, item details, stock adjustments, datasheets,
// the stock overview, the activity log, and Excel/CSV import and export.

const crypto = require('node:crypto');
const express = require('express');
const { str, toId, notFound, UserError } = require('../util');
const { toInputAmount, parseMoney } = require('../money');
const { upload, contentDisposition } = require('../uploads');
const { numberText, FIELDS, DEFAULT_CATEGORIES } = require('./fields');
const { readSpreadsheet, exportXlsx, exportCsv } = require('./spreadsheet');

const MAX_DATASHEET_MB = 25;
const MAX_IMPORT_MB = 25;
const IMPORT_TTL_MS = 60 * 60 * 1000;
const STATUS_LABELS = {
  reorder: 'Needs reorder',
  out: 'Out of stock',
  ok: 'OK',
  nodatasheet: 'Missing datasheet',
};

/** What kind of file the bytes really are (the browser's claim is not trusted). */
function sniffMime(buf) {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return 'application/octet-stream';
}

// Files that are safe to show inside the browser. Everything else downloads.
const INLINE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The text values of an item, for filling in the edit form. */
function formValues(item) {
  return {
    sku: item.sku,
    name: item.name,
    category: item.category,
    location: item.location,
    supplier: item.supplier,
    supplier_url: item.supplier_url,
    datasheet_url: item.datasheet_url,
    quantity: numberText(item.quantity),
    reorder_level: numberText(item.reorder_level),
    unit_cost: item.unit_cost ? toInputAmount(item.unit_cost) : '',
    unit_price: item.unit_price ? toInputAmount(item.unit_price) : '',
    notes: item.notes,
  };
}

/** Only the editable fields of a posted form, as text. */
function readForm(body) {
  const out = {};
  for (const key of FIELDS) out[key] = body[key] === undefined ? '' : String(body[key]);
  return out;
}

module.exports = function inventoryRoutes(ctx) {
  const { inventory, settings } = ctx;
  const router = express.Router();

  // Spreadsheet rows waiting between the import preview and "Import now".
  const pendingImports = new Map();
  function prunePending() {
    const now = Date.now();
    for (const [key, value] of pendingImports) if (now - value.created > IMPORT_TTL_MS) pendingImports.delete(key);
  }

  const findItem = (req) => {
    const id = toId(req.params.id);
    const item = id && inventory.get(id);
    if (!item) throw notFound();
    return item;
  };

  function formLocals(extra) {
    const categories = new Set([...inventory.distinct('category'), ...DEFAULT_CATEGORIES]);
    return {
      categories: [...categories].sort((a, b) => a.localeCompare(b)),
      locations: inventory.distinct('location'),
      suppliers: inventory.suppliers(),
      scripts: ['inventory'],
      narrow: true,
      ...extra,
    };
  }

  // ---- List ----------------------------------------------------------------

  router.get('/inventory', (req, res) => {
    const filters = {
      q: str(req.query.q, 200),
      category: str(req.query.category, 80),
      location: str(req.query.location, 80),
      status: inventory.STATUS_FILTERS.includes(req.query.status) ? req.query.status : '',
      sort: inventory.SORTS[req.query.sort] ? req.query.sort : 'sku',
      dir: req.query.dir === 'desc' ? 'desc' : 'asc',
    };
    const items = inventory.list(filters);
    const summary = inventory.summary();
    const totals = items.reduce(
      (t, it) => ({ units: t.units + it.quantity, value: t.value + it.total_value }),
      { units: 0, value: 0 }
    );
    res.render('inventory/index', {
      title: 'Inventory',
      items,
      filters,
      totals,
      summary,
      categories: inventory.distinct('category'),
      locations: inventory.distinct('location'),
      statusLabels: STATUS_LABELS,
      numberText,
      scripts: ['inventory'],
    });
  });

  // Used by the item picker on invoices.
  router.get('/api/inventory/search', (req, res) => {
    const rows = inventory.search(str(req.query.q, 100), 20);
    res.json(
      rows.map(({ id, sku, name, unit_price, unit_cost, quantity }) => ({
        id,
        sku,
        name,
        unit_price,
        unit_cost,
        quantity,
      }))
    );
  });

  router.get('/api/inventory/suppliers', (req, res) => {
    res.json(inventory.suppliers());
  });

  // ---- Overview and activity -----------------------------------------------

  router.get('/inventory/overview', (req, res) => {
    const reorder = inventory.reorderItems(500);
    const groups = [];
    for (const item of reorder) {
      const name = item.supplier || '';
      let group = groups[groups.length - 1];
      if (!group || group.supplier.toLowerCase() !== name.toLowerCase()) {
        group = { supplier: name, website: '', items: [] };
        groups.push(group);
      }
      if (!group.website && item.supplier_url) group.website = item.supplier_url;
      group.items.push(item);
    }
    const byCategory = inventory.valueByCategory();
    res.render('inventory/overview', {
      title: 'Stock overview',
      summary: inventory.summary(),
      groups,
      reorderCount: reorder.length,
      missing: inventory.missingDatasheetItems(100),
      byCategory,
      maxCategoryValue: Math.max(1, ...byCategory.map((c) => Number(c.value) || 0)),
      numberText,
    });
  });

  router.get('/inventory/activity', (req, res) => {
    const q = str(req.query.q, 200);
    const kind = inventory.MOVEMENT_KINDS[req.query.kind] ? req.query.kind : '';
    const LIMIT = 500;
    const rows = inventory.movements({ q, kind, limit: LIMIT + 1 });
    res.render('inventory/activity', {
      title: 'Stock activity',
      movements: rows.slice(0, LIMIT),
      truncated: rows.length > LIMIT,
      q,
      kind,
      kinds: inventory.MOVEMENT_KINDS,
      numberText,
    });
  });

  // ---- Import / export ------------------------------------------------------

  router.get('/inventory/import', (req, res) => {
    res.render('inventory/import', { title: 'Import items', error: null, narrow: true });
  });

  router.post('/inventory/import', upload('file', MAX_IMPORT_MB), (req, res) => {
    const mode = req.body && req.body.mode === 'replace' ? 'replace' : 'merge';
    const fail = (error) => res.status(400).render('inventory/import', { title: 'Import items', error, narrow: true });
    if (!req.file || !req.file.size) return fail('Choose an Excel (.xlsx) or CSV file to import.');
    let parsed;
    try {
      parsed = readSpreadsheet(req.file.buffer, req.file.originalname);
    } catch (err) {
      if (err instanceof UserError) return fail(err.message);
      throw err;
    }
    const source = str(req.file.originalname, 150) || 'a spreadsheet';
    if (!parsed.records.length) return fail('That sheet has a header row but no items under it.');
    const summary = inventory.importRecords(parsed.records, { mode, dryRun: true, source });
    prunePending();
    const token = crypto.randomBytes(16).toString('hex');
    pendingImports.set(token, { records: parsed.records, mode, source, created: Date.now() });
    res.render('inventory/import-preview', {
      title: 'Check the import',
      summary,
      mode,
      source,
      sheet: parsed.sheet,
      token,
      currentCount: inventory.summary().items,
      narrow: true,
    });
  });

  router.post('/inventory/import/confirm', (req, res) => {
    prunePending();
    const token = String(req.body.token || '');
    const pending = pendingImports.get(token);
    if (!pending) {
      req.flash('error', 'That import preview has expired. Choose the file again.');
      return res.redirect('/inventory/import');
    }
    pendingImports.delete(token);
    const s = inventory.importRecords(pending.records, { mode: pending.mode, dryRun: false, source: pending.source });
    const parts = [`${s.added} added`, `${s.updated} updated`];
    if (s.unchanged) parts.push(`${s.unchanged} unchanged`);
    if (s.removed) parts.push(`${s.removed} removed first`);
    if (s.skipped.length) parts.push(`${s.skipped.length} rows skipped`);
    req.flash('success', `Import finished: ${parts.join(', ')}.`);
    res.redirect('/inventory');
  });

  const stamp = (today) => today;

  router.get('/inventory/export.xlsx', (req, res) => {
    const items = inventory.list({ sort: 'sku' });
    const movements = inventory.movements({ limit: 20000 });
    const fmt = res.locals.fmtDateTime;
    const file = exportXlsx(items, movements, {
      currencySymbol: settings.get('currency_symbol'),
      formatWhen: (iso) => fmt(iso),
    });
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': contentDisposition('attachment', `Inventory ${stamp(req.today)}.xlsx`),
      'Cache-Control': 'no-store',
    });
    res.send(file);
  });

  router.get('/inventory/export.csv', (req, res) => {
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': contentDisposition('attachment', `Inventory ${stamp(req.today)}.csv`),
      'Cache-Control': 'no-store',
    });
    res.send(exportCsv(inventory.list({ sort: 'sku' })));
  });

  // ---- New / edit -----------------------------------------------------------

  router.get('/inventory/new', (req, res) => {
    let values = inventory.blankFields();
    // "Duplicate" opens this form filled in from another item, with a new SKU to choose.
    const copyId = toId(req.query.copy);
    const original = copyId && inventory.get(copyId);
    if (original) values = { ...formValues(original), sku: '', quantity: '0', name: original.name };
    res.render(
      'inventory/form',
      formLocals({ title: original ? `Duplicate ${original.sku}` : 'New item', item: null, values, error: null, copyOf: original || null })
    );
  });

  router.post('/inventory', (req, res) => {
    const values = readForm(req.body);
    try {
      const id = inventory.create(values);
      req.flash('success', 'Item added.');
      res.redirect(`/inventory/${id}`);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      res
        .status(400)
        .render('inventory/form', formLocals({ title: 'New item', item: null, values, error: err.message, copyOf: null }));
    }
  });

  router.get('/inventory/:id', (req, res) => {
    const item = findItem(req);
    res.render('inventory/show', {
      title: `${item.sku} · ${item.name}`,
      item,
      movements: inventory.movements({ itemId: item.id, limit: 200 }),
      kinds: inventory.MOVEMENT_KINDS,
      numberText,
      canRecordExpense: typeof ctx.links?.recordStockPurchase === 'function',
      mode: ['add', 'remove', 'set'].includes(req.query.adjust) ? req.query.adjust : 'add',
      scripts: ['inventory'],
    });
  });

  router.get('/inventory/:id/edit', (req, res) => {
    const item = findItem(req);
    res.render('inventory/form', formLocals({ title: `Edit ${item.sku}`, item, values: formValues(item), error: null, copyOf: null }));
  });

  router.post('/inventory/:id', (req, res) => {
    const item = findItem(req);
    const values = readForm(req.body);
    try {
      inventory.update(item.id, values);
      req.flash('success', 'Item saved.');
      res.redirect(`/inventory/${item.id}`);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      res
        .status(400)
        .render('inventory/form', formLocals({ title: `Edit ${item.sku}`, item, values, error: err.message, copyOf: null }));
    }
  });

  router.post('/inventory/:id/delete', (req, res) => {
    const item = findItem(req);
    inventory.remove(item.id);
    req.flash('success', `${item.sku} (${item.name}) was deleted.`);
    res.redirect('/inventory');
  });

  // ---- Stock adjustments ----------------------------------------------------

  router.post('/inventory/:id/adjust', (req, res) => {
    const item = findItem(req);
    const mode = String(req.body.mode || '');
    const back = `/inventory/${item.id}`;
    let result;
    try {
      result = inventory.adjust(item.id, { mode, amount: req.body.amount, note: str(req.body.note, 300) });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      req.flash('error', err.message);
      return res.redirect(`${back}?adjust=${encodeURIComponent(mode)}#adjust`);
    }
    const qty = numberText(Math.abs(result.change));
    const after = numberText(result.item.quantity);
    let message =
      mode === 'add'
        ? `Received ${qty}. ${after} in stock now.`
        : mode === 'remove'
          ? `Removed ${qty}. ${after} in stock now.`
          : `Count set to ${after}.`;

    if (mode === 'add' && req.body.record_expense === '1' && typeof ctx.links?.recordStockPurchase === 'function') {
      const typedCost = str(req.body.unit_cost, 30);
      const unitCost = typedCost ? parseMoney(typedCost) : item.unit_cost;
      if (unitCost > 0) {
        ctx.links.recordStockPurchase({
          item: result.item,
          quantity: result.change,
          unitCost,
          movementId: result.movementId,
          date: req.today,
          note: str(req.body.note, 300),
        });
        message += ' The cost was recorded as an expense.';
      } else {
        message += ' No expense was recorded because the unit cost is zero.';
      }
    }
    req.flash('success', message);
    res.redirect(back);
  });

  // ---- Datasheet file -------------------------------------------------------

  router.post('/inventory/:id/datasheet', upload('file', MAX_DATASHEET_MB), (req, res) => {
    const item = findItem(req);
    if (!req.file || !req.file.size) {
      req.flash('error', 'Choose a file to attach.');
      return res.redirect(`/inventory/${item.id}`);
    }
    inventory.saveDatasheet(item.id, {
      filename: req.file.originalname,
      mime: sniffMime(req.file.buffer),
      data: req.file.buffer,
    });
    req.flash('success', 'Datasheet file attached.');
    res.redirect(`/inventory/${item.id}`);
  });

  router.get('/inventory/:id/datasheet', (req, res) => {
    const item = findItem(req);
    const file = inventory.getDatasheet(item.id);
    if (!file) throw notFound();
    const inline = INLINE_TYPES.has(file.mime) && !req.query.download;
    res.set({
      'Content-Type': INLINE_TYPES.has(file.mime) ? file.mime : 'application/octet-stream',
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.filename),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
    });
    res.send(Buffer.from(file.data));
  });

  router.post('/inventory/:id/datasheet/delete', (req, res) => {
    const item = findItem(req);
    inventory.removeDatasheet(item.id);
    req.flash('success', 'Datasheet file removed.');
    res.redirect(`/inventory/${item.id}`);
  });

  return router;
};
