'use strict';

// Everything that reads or changes inventory lives here: items, stock
// changes (each one logged in stock_movements), supplier websites, attached
// datasheets and spreadsheet imports. Ported from Inventory Manager's store.cpp.

const { nowIso } = require('../dates');
const { UserError, like } = require('../util');
const { validateItem, itemToRecord, cleanText, parseNumber, round4, numberText } = require('./fields');

const ITEM_SELECT = `
  SELECT i.*, d.filename AS datasheet_file, d.size AS datasheet_size, d.mime AS datasheet_mime
  FROM inventory_items i
  LEFT JOIN item_datasheets d ON d.item_id = i.id
`;

// Kinds of stock movement, and how they are shown.
const MOVEMENT_KINDS = {
  created: 'Added',
  edited: 'Edited',
  received: 'Received',
  removed: 'Removed',
  counted: 'Counted',
  imported: 'Imported',
  deleted: 'Deleted',
  sold: 'Sold',
  returned: 'Returned',
};

const STATUS_FILTERS = ['reorder', 'out', 'ok', 'nodatasheet'];
const SORTS = {
  sku: 'i.sku COLLATE NOCASE',
  name: 'i.name COLLATE NOCASE',
  category: 'i.category COLLATE NOCASE',
  location: 'i.location COLLATE NOCASE',
  supplier: 'i.supplier COLLATE NOCASE',
  quantity: 'i.quantity',
  reorder_level: 'i.reorder_level',
  unit_cost: 'i.unit_cost',
  unit_price: 'i.unit_price',
  value: '(i.quantity * i.unit_cost)',
  status: '(i.quantity <= i.reorder_level)',
};

/** Adds the values that are worked out rather than stored. */
function decorate(row) {
  if (!row) return null;
  row.quantity = round4(Number(row.quantity));
  row.reorder_level = round4(Number(row.reorder_level));
  // Same rules as the spreadsheet: Total Value = Quantity x Unit Cost,
  // Status = "Reorder" when Quantity <= Reorder Level.
  row.total_value = Math.round(row.quantity * row.unit_cost);
  row.needs_reorder = row.quantity <= row.reorder_level;
  row.out_of_stock = row.quantity <= 0;
  row.status = row.needs_reorder ? 'Reorder' : 'OK';
  row.datasheet_file = row.datasheet_file || '';
  row.datasheet_size = row.datasheet_size || 0;
  return row;
}

function sameItem(a, b) {
  const keys = ['sku', 'name', 'category', 'location', 'supplier', 'notes', 'supplier_url', 'datasheet_url'];
  const nums = ['quantity', 'reorder_level', 'unit_cost', 'unit_price'];
  return (
    keys.every((k) => a[k] === b[k]) && nums.every((k) => Math.abs(Number(a[k]) - Number(b[k])) < 1e-9)
  );
}

/** Fields that differ between two items, for the import preview. */
function changedFields(before, after) {
  const all = ['sku', 'name', 'category', 'location', 'supplier', 'quantity', 'reorder_level', 'unit_cost',
    'unit_price', 'notes', 'supplier_url', 'datasheet_url'];
  return all.filter((k) =>
    typeof after[k] === 'number' ? Math.abs(Number(before[k]) - after[k]) > 1e-9 : before[k] !== after[k]
  );
}

/** Thrown inside a transaction to roll back an import preview. */
class Rollback extends Error {}

function createInventoryModel({ db, settings }) {
  const fetch = (id) => decorate(db.get(ITEM_SELECT + ' WHERE i.id = ?', id));

  function mustFetch(id) {
    const item = fetch(id);
    if (!item) throw new UserError('That item no longer exists. It may have been deleted.', 404);
    return item;
  }

  function checkSkuFree(sku, excludeId = null) {
    const row = db.get('SELECT name FROM inventory_items WHERE sku = ? AND id IS NOT ?', sku, excludeId);
    if (row) throw new UserError(`SKU "${sku}" is already used by "${row.name}"`, 409);
  }

  function logMovement(item, change, after, kind, note = '', invoiceId = null) {
    const result = db.run(
      `INSERT INTO stock_movements (item_id, sku, item_name, change, quantity_after, kind, note, invoice_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.sku,
      item.name,
      round4(change),
      round4(after),
      kind,
      note,
      invoiceId,
      nowIso()
    );
    return Number(result.lastInsertRowid);
  }

  // Supplier websites are remembered: an item that names a known supplier but
  // has no website gets the saved one, and an item that has both updates it.
  function applySupplier(item) {
    if (!item.supplier) return;
    if (!item.supplier_url) {
      const row = db.get('SELECT website FROM suppliers WHERE name = ?', item.supplier);
      if (row) item.supplier_url = row.website;
    } else {
      db.run(
        `INSERT INTO suppliers (name, website, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET website = excluded.website, updated_at = excluded.updated_at`,
        item.supplier,
        item.supplier_url,
        nowIso()
      );
    }
  }

  function insertItem(it, kind = 'created', note = '') {
    const now = nowIso();
    const result = db.run(
      `INSERT INTO inventory_items (sku, name, category, location, supplier, supplier_url, datasheet_url,
         quantity, reorder_level, unit_cost, unit_price, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      it.sku,
      it.name,
      it.category,
      it.location,
      it.supplier,
      it.supplier_url,
      it.datasheet_url,
      it.quantity,
      it.reorder_level,
      it.unit_cost,
      it.unit_price,
      it.notes,
      now,
      now
    );
    const id = Number(result.lastInsertRowid);
    logMovement({ id, sku: it.sku, name: it.name }, it.quantity, it.quantity, kind, note);
    return id;
  }

  function updateRow(existing, it, kind, note) {
    db.run(
      `UPDATE inventory_items SET sku = ?, name = ?, category = ?, location = ?, supplier = ?, supplier_url = ?,
         datasheet_url = ?, quantity = ?, reorder_level = ?, unit_cost = ?, unit_price = ?, notes = ?, updated_at = ?
       WHERE id = ?`,
      it.sku,
      it.name,
      it.category,
      it.location,
      it.supplier,
      it.supplier_url,
      it.datasheet_url,
      it.quantity,
      it.reorder_level,
      it.unit_cost,
      it.unit_price,
      it.notes,
      nowIso(),
      existing.id
    );
    const change = it.quantity - existing.quantity;
    if (Math.abs(change) > 1e-9) logMovement({ ...it, id: existing.id }, change, it.quantity, kind, note);
  }

  // ---------------------------------------------------------------- reading

  /**
   * filters: { q, category, location, status: reorder|out|ok|nodatasheet, sort, dir: asc|desc }
   * Several words in q all have to match (in any of the text fields).
   */
  function list(filters = {}) {
    const where = [];
    const params = [];
    const words = String(filters.q || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 10);
    for (const word of words) {
      const cols = ['i.sku', 'i.name', 'i.category', 'i.location', 'i.supplier', 'i.notes'];
      where.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
      for (let k = 0; k < cols.length; k++) params.push(like(word));
    }
    if (filters.category) {
      where.push('i.category = ? COLLATE NOCASE');
      params.push(filters.category);
    }
    if (filters.location) {
      where.push('i.location = ? COLLATE NOCASE');
      params.push(filters.location);
    }
    if (filters.status === 'reorder') where.push('i.quantity <= i.reorder_level');
    else if (filters.status === 'out') where.push('i.quantity <= 0');
    else if (filters.status === 'ok') where.push('i.quantity > i.reorder_level');
    else if (filters.status === 'nodatasheet') where.push("d.item_id IS NULL AND i.datasheet_url = ''");
    const sort = SORTS[filters.sort] || SORTS.sku;
    const dir = filters.dir === 'desc' ? 'DESC' : 'ASC';
    return db
      .all(
        ITEM_SELECT +
          (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
          ` ORDER BY ${sort} ${dir}, i.sku COLLATE NOCASE ${dir}` +
          (filters.limit ? ` LIMIT ${Number(filters.limit)}` : ''),
        ...params
      )
      .map(decorate);
  }

  /** Quick lookup for pickers (invoice lines): best matches first, at most `limit`. */
  function search(q, limit = 20) {
    const text = String(q || '').trim();
    const n = Math.max(1, Math.min(Number(limit) || 20, 100));
    if (!text) {
      return db.all(`SELECT * FROM inventory_items ORDER BY name COLLATE NOCASE LIMIT ${n}`).map(decorate);
    }
    const words = text.split(/\s+/).slice(0, 10);
    const where = words.map(() => "(sku LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')");
    const params = words.flatMap((w) => [like(w), like(w), like(w)]);
    return db
      .all(
        `SELECT * FROM inventory_items WHERE ${where.join(' AND ')}
         ORDER BY (sku = ? COLLATE NOCASE) DESC, (sku LIKE ? ESCAPE '\\') DESC, name COLLATE NOCASE
         LIMIT ${n}`,
        ...params,
        text,
        String(text).replace(/[\\%_]/g, '\\$&') + '%'
      )
      .map(decorate);
  }

  /** Distinct values for filter menus and suggestions. */
  function distinct(column) {
    if (!['category', 'location', 'supplier'].includes(column)) return [];
    return db
      .all(
        `SELECT ${column} AS v FROM inventory_items WHERE ${column} != '' GROUP BY ${column} COLLATE NOCASE
         ORDER BY ${column} COLLATE NOCASE`
      )
      .map((r) => r.v);
  }

  /** [{ name, website }] for every supplier we know a website for, or that is used on an item. */
  function suppliers() {
    return db.all(
      `SELECT name, MAX(website) AS website FROM (
         SELECT name, website FROM suppliers
         UNION ALL
         SELECT supplier AS name, '' AS website FROM inventory_items WHERE supplier != ''
       ) GROUP BY name COLLATE NOCASE ORDER BY name COLLATE NOCASE`
    );
  }

  function summary() {
    const row = db.get(
      `SELECT COUNT(*) AS items,
              COALESCE(SUM(i.quantity), 0) AS units,
              COALESCE(SUM(ROUND(i.quantity * i.unit_cost)), 0) AS value,
              COALESCE(SUM(i.quantity <= i.reorder_level), 0) AS reorder,
              COALESCE(SUM(i.quantity <= 0), 0) AS outOfStock,
              COALESCE(SUM(d.item_id IS NULL AND i.datasheet_url = ''), 0) AS missingDatasheet
       FROM inventory_items i LEFT JOIN item_datasheets d ON d.item_id = i.id`
    );
    return {
      items: row.items,
      units: round4(row.units),
      value: Number(row.value),
      reorder: row.reorder,
      outOfStock: row.outOfStock,
      missingDatasheet: row.missingDatasheet,
    };
  }

  /** Items at or below their reorder level, grouped naturally by supplier. */
  function reorderItems(limit = 1000) {
    return db
      .all(
        ITEM_SELECT +
          ` WHERE i.quantity <= i.reorder_level
            ORDER BY (i.supplier = ''), i.supplier COLLATE NOCASE, i.name COLLATE NOCASE
            LIMIT ${Math.max(1, Number(limit) || 1000)}`
      )
      .map(decorate);
  }

  function valueByCategory() {
    return db.all(
      `SELECT CASE WHEN category = '' THEN 'Uncategorized' ELSE category END AS category,
              COUNT(*) AS items, SUM(quantity) AS units, SUM(ROUND(quantity * unit_cost)) AS value
       FROM inventory_items GROUP BY category COLLATE NOCASE ORDER BY value DESC, category COLLATE NOCASE`
    );
  }

  function missingDatasheetItems(limit = 200) {
    return db
      .all(
        ITEM_SELECT +
          ` WHERE d.item_id IS NULL AND i.datasheet_url = '' ORDER BY i.sku COLLATE NOCASE LIMIT ${Number(limit)}`
      )
      .map(decorate);
  }

  /** { itemId, q, kind, limit } -> newest first, with the invoice number when there is one. */
  function movements({ itemId = null, q = '', kind = '', limit = 500 } = {}) {
    const where = [];
    const params = [];
    if (itemId) {
      where.push('m.item_id = ?');
      params.push(itemId);
    }
    if (kind && MOVEMENT_KINDS[kind]) {
      where.push('m.kind = ?');
      params.push(kind);
    }
    for (const word of String(q || '').trim().split(/\s+/).filter(Boolean).slice(0, 10)) {
      where.push(
        "(m.sku LIKE ? ESCAPE '\\' OR m.item_name LIKE ? ESCAPE '\\' OR m.note LIKE ? ESCAPE '\\' OR m.kind LIKE ? ESCAPE '\\' OR inv.number LIKE ? ESCAPE '\\')"
      );
      params.push(like(word), like(word), like(word), like(word), like(word));
    }
    const n = Math.max(1, Math.min(Number(limit) || 500, 20000));
    return db.all(
      `SELECT m.*, inv.number AS invoice_number,
              (SELECT 1 FROM inventory_items x WHERE x.id = m.item_id) AS item_exists
       FROM stock_movements m
       LEFT JOIN invoices inv ON inv.id = m.invoice_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY m.id DESC LIMIT ${n}`,
      ...params
    );
  }

  // ---------------------------------------------------------------- changing

  /** fields: a record of form/spreadsheet values. Returns the new item's id. */
  function create(fields) {
    const it = validateItem(fields);
    return db.transaction(() => {
      checkSkuFree(it.sku);
      applySupplier(it);
      return insertItem(it);
    });
  }

  /** Only the fields given are changed. */
  function update(id, fields) {
    return db.transaction(() => {
      const existing = mustFetch(id);
      const it = validateItem({ ...itemToRecord(existing), ...fields });
      checkSkuFree(it.sku, existing.id);
      applySupplier(it);
      updateRow(existing, it, 'edited', 'Quantity changed in item details');
      return existing.id;
    });
  }

  function remove(id) {
    db.transaction(() => {
      const item = mustFetch(id);
      db.run('DELETE FROM inventory_items WHERE id = ?', item.id);
      logMovement(item, -item.quantity, 0, 'deleted', 'Item deleted');
    });
  }

  /**
   * Receive (mode "add"), remove ("remove") or count ("set") stock.
   * Returns { item, movementId, change }.
   */
  function adjust(id, { mode, amount, note } = {}) {
    if (amount === undefined || amount === null || String(amount).trim() === '') {
      throw new UserError('Enter a quantity');
    }
    const n = parseNumber(typeof amount === 'number' ? amount : String(amount), 'Quantity');
    const cleanNote = Array.from(cleanText(note == null ? '' : String(note), 'notes')).slice(0, 300).join('');
    return db.transaction(() => {
      const item = mustFetch(id);
      const current = item.quantity;
      let next;
      let kind;
      if (mode === 'add') {
        if (n <= 0) throw new UserError('Enter how many units you received');
        next = current + n;
        kind = 'received';
      } else if (mode === 'remove') {
        if (n <= 0) throw new UserError('Enter how many units to remove');
        if (n > current + 1e-9) {
          throw new UserError(
            `Only ${numberText(round4(current))} in stock, so ${numberText(round4(n))} can't be removed`
          );
        }
        next = Math.max(0, current - n);
        kind = 'removed';
      } else if (mode === 'set') {
        next = n;
        kind = 'counted';
      } else {
        throw new UserError('Unknown adjustment type');
      }
      next = round4(next);
      db.run('UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?', next, nowIso(), item.id);
      const movementId = logMovement(item, next - current, next, kind, cleanNote);
      return { item: fetch(item.id), movementId, change: round4(next - current) };
    });
  }

  /**
   * Low-level stock change used by invoices (kind "sold" / "returned").
   * There is no "not enough stock" check: a sale is recorded even if the
   * count goes below zero, so the count shows something needs checking.
   */
  function changeStock(itemId, delta, { kind = 'edited', note = '', invoiceId = null } = {}) {
    return db.transaction(() => {
      const item = mustFetch(itemId);
      const quantityAfter = round4(item.quantity + Number(delta));
      db.run('UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?', quantityAfter, nowIso(), item.id);
      const movementId = logMovement(item, Number(delta), quantityAfter, kind, String(note || '').slice(0, 300), invoiceId);
      return { movementId, quantityAfter };
    });
  }

  // ---------------------------------------------------------------- datasheets

  function saveDatasheet(id, { filename, mime, data }) {
    if (!data || !data.length) throw new UserError('That file is empty');
    // eslint-disable-next-line no-control-regex
    const name = Array.from(String(filename || '').replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 150).join('') || 'datasheet';
    db.transaction(() => {
      mustFetch(id);
      db.run(
        `INSERT INTO item_datasheets (item_id, filename, mime, size, data, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET filename = excluded.filename, mime = excluded.mime,
           size = excluded.size, data = excluded.data, uploaded_at = excluded.uploaded_at`,
        id,
        name,
        mime || 'application/octet-stream',
        data.length,
        data,
        nowIso()
      );
    });
  }

  const getDatasheet = (id) => db.get('SELECT * FROM item_datasheets WHERE item_id = ?', id) || null;

  function removeDatasheet(id) {
    db.run('DELETE FROM item_datasheets WHERE item_id = ?', id);
  }

  // ---------------------------------------------------------------- import

  /**
   * records: [{ row, values: { field: value } }] from readSpreadsheet().
   * mode "merge" updates items with the same SKU and adds new ones; "replace"
   * removes every current item first. With dryRun nothing is saved: the
   * summary says what would happen.
   */
  function importRecords(records, { mode = 'merge', dryRun = false, source = 'a spreadsheet' } = {}) {
    if (mode !== 'merge' && mode !== 'replace') throw new UserError('Unknown import mode');
    const summary = {
      rows: records.length,
      added: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      skipped: [],
      changes: [],
      dryRun,
    };
    const note = `Imported from ${source}`;
    const run = () => {
      if (mode === 'replace') {
        for (const item of db.all(ITEM_SELECT).map(decorate)) {
          logMovement(item, -item.quantity, 0, 'deleted', `Removed when replacing inventory from ${source}`);
          summary.removed += 1;
        }
        db.run('DELETE FROM inventory_items');
      }
      const seen = new Map(); // lower-case SKU -> first row
      for (const { row, values } of records) {
        let it;
        let existing;
        let key;
        try {
          const sku = cleanText(values.sku, 'sku');
          if (!sku) throw new UserError('Missing SKU');
          key = sku.toLowerCase();
          if (seen.has(key)) throw new UserError(`Duplicate SKU "${sku}" (first seen on row ${seen.get(key)})`);
          existing = decorate(db.get(ITEM_SELECT + ' WHERE i.sku = ?', sku));
          it = validateItem({ ...(existing ? itemToRecord(existing) : {}), ...values });
          applySupplier(it);
        } catch (err) {
          if (!(err instanceof UserError)) throw err;
          summary.skipped.push({ row, reason: err.message });
          continue;
        }
        seen.set(key, row);
        if (!existing) {
          insertItem(it, 'imported', note);
          summary.added += 1;
          if (summary.changes.length < 300) summary.changes.push({ row, action: 'add', sku: it.sku, name: it.name });
        } else if (!sameItem(it, existing)) {
          const fields = changedFields(existing, it);
          updateRow(existing, it, 'imported', note);
          summary.updated += 1;
          if (summary.changes.length < 300) {
            summary.changes.push({ row, action: 'update', sku: it.sku, name: it.name, fields });
          }
        } else {
          summary.unchanged += 1;
        }
      }
      if (dryRun) throw new Rollback();
    };
    try {
      db.transaction(run);
    } catch (err) {
      if (!(err instanceof Rollback)) throw err;
    }
    return summary;
  }

  /** Text values for a new item form, using the defaults from Settings. */
  function blankFields() {
    return {
      sku: '',
      name: '',
      category: settings.get('inventory_default_category') || '',
      location: '',
      supplier: '',
      supplier_url: '',
      datasheet_url: '',
      quantity: '0',
      reorder_level: numberText(Number(settings.get('inventory_default_reorder')) || 0),
      unit_cost: '',
      unit_price: '',
      notes: '',
    };
  }

  return {
    MOVEMENT_KINDS,
    STATUS_FILTERS,
    SORTS,
    get: fetch,
    list,
    search,
    distinct,
    suppliers,
    summary,
    reorderItems,
    valueByCategory,
    missingDatasheetItems,
    movements,
    create,
    update,
    remove,
    adjust,
    changeStock,
    saveDatasheet,
    getDatasheet,
    removeDatasheet,
    importRecords,
    blankFields,
  };
}

module.exports = { createInventoryModel, MOVEMENT_KINDS };
