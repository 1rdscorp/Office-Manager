'use strict';

// Importing items from an Excel or CSV file, and exporting the inventory.
// Columns are matched by their headings, with the same aliases Inventory
// Manager used, so a sheet saved from that app (or most supplier lists) can
// be loaded as it is.

const { readXlsx, writeXlsx } = require('../xlsx');
const { parseCsv, decodeText, toCsv } = require('../csv');
const { UserError } = require('../util');
const { isBlank, numberText } = require('./fields');

const NO_HEADER =
  'Couldn\'t find a header row with "SKU" and "Item Name" columns. Make sure the sheet has those column headings.';

const ALIASES = {
  sku: ['sku', 'sku #', 'sku no', 'item code', 'item #', 'item no', 'item number', 'product code', 'part number',
    'part no', 'part #', 'code'],
  name: ['item name', 'name', 'item', 'product', 'product name', 'item description', 'description'],
  category: ['category', 'item category', 'type', 'group'],
  location: ['location', 'bin', 'bin location', 'storage location', 'aisle', 'shelf'],
  supplier: ['supplier', 'vendor', 'supplier name', 'vendor name'],
  quantity: ['quantity', 'qty', 'quantity on hand', 'qty on hand', 'on hand', 'in stock', 'stock', 'units'],
  reorder_level: ['reorder level', 'reorder point', 'reorder at', 'min qty', 'minimum qty', 'min stock',
    'minimum stock', 'min'],
  unit_cost: ['unit cost', 'cost', 'cost price', 'purchase price'],
  unit_price: ['unit price', 'price', 'sale price', 'selling price', 'retail price'],
  notes: ['notes', 'note', 'comments', 'comment', 'remarks'],
  supplier_url: ['supplier website', 'supplier url', 'supplier site', 'supplier link', 'vendor website', 'vendor url',
    'vendor site', 'website', 'web site'],
  datasheet_url: ['datasheet url', 'datasheet', 'datasheet link', 'data sheet', 'data sheet url', 'data sheet link',
    'spec sheet', 'specification sheet', 'product page', 'product url'],
};

const LOOKUP = new Map();
for (const [field, list] of Object.entries(ALIASES)) for (const alias of list) LOOKUP.set(alias, field);

/** "Qty_On-Hand " -> "qty on hand" */
function normHeader(v) {
  const s = typeof v === 'string' ? v : typeof v === 'number' ? numberText(v) : '';
  return s
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/[^a-z0-9#]+/g, ' ')
    .trim();
}

function mapHeader(cells) {
  const mapping = new Map(); // column index -> field
  const used = new Set();
  cells.forEach((cell, i) => {
    const field = LOOKUP.get(normHeader(cell));
    if (field && !used.has(field)) {
      mapping.set(i, field);
      used.add(field);
    }
  });
  return used.has('sku') && used.has('name') ? mapping : null;
}

/** rows: [{ number, cells }] -> [{ row, values }] or null when there is no header row. */
function recordsFromRows(rows) {
  for (let pos = 0; pos < rows.length && pos < 100; pos++) {
    const mapping = mapHeader(rows[pos].cells);
    if (!mapping) continue;
    const records = [];
    for (const { number, cells } of rows.slice(pos + 1)) {
      const values = {};
      let any = false;
      for (const [index, field] of mapping) {
        const v = index < cells.length ? cells[index] : null;
        if (!isBlank(v)) any = true;
        values[field] = v === undefined ? null : v;
      }
      if (any) records.push({ row: number, values });
    }
    return records;
  }
  return null;
}

/** Undo the apostrophe our own CSV export puts before text that looks like a formula. */
function unprotect(cell) {
  return cell.length >= 2 && cell[0] === "'" && /[=+\-@\t\r]/.test(cell[1]) ? cell.slice(1) : cell;
}

/**
 * Reads an uploaded .xlsx or .csv file.
 * Returns { sheet, records: [{ row, values: { field: value } }] }.
 */
function readSpreadsheet(buffer, filename = '') {
  const isZip = buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (isZip) {
    let sheets;
    try {
      sheets = readXlsx(buffer);
    } catch (err) {
      throw new UserError(err.message);
    }
    // A sheet called "Inventory" is tried first.
    sheets.sort((a, b) => (b.name.trim().toLowerCase() === 'inventory') - (a.name.trim().toLowerCase() === 'inventory'));
    for (const sheet of sheets) {
      const records = recordsFromRows(sheet.rows);
      if (records) return { sheet: sheet.name, records };
    }
    throw new UserError(NO_HEADER);
  }
  if (/\.(xlsx|xlsm|xls)$/i.test(filename)) {
    throw new UserError('That file is not an Excel workbook (.xlsx), or it is damaged. Old .xls files: save as .xlsx first.');
  }
  const text = decodeText(buffer);
  if (text.includes('\u0000')) throw new UserError('Choose an Excel (.xlsx) or CSV file.');
  const rows = parseCsv(text).map((cells, i) => ({ number: i + 1, cells: cells.map(unprotect) }));
  const records = recordsFromRows(rows);
  if (!records) throw new UserError(NO_HEADER);
  return { sheet: '', records };
}

// ---------------------------------------------------------------- export

const ITEM_COLUMNS = [
  { header: 'SKU', width: 14 },
  { header: 'Item Name', width: 30 },
  { header: 'Category', width: 16 },
  { header: 'Location', width: 14 },
  { header: 'Supplier', width: 24 },
  { header: 'Quantity', width: 11, type: 'number' },
  { header: 'Reorder Level', width: 14, type: 'number' },
  { header: 'Unit Cost', width: 12, type: 'money' },
  { header: 'Unit Price', width: 12, type: 'money' },
  { header: 'Total Value', width: 14, type: 'money' },
  { header: 'Status', width: 11 },
  { header: 'Notes', width: 40 },
  { header: 'Supplier Website', width: 34 },
  { header: 'Datasheet URL', width: 40 },
  { header: 'Datasheet File', width: 24 },
];

const MOVEMENT_COLUMNS = [
  { header: 'When', width: 22 },
  { header: 'SKU', width: 14 },
  { header: 'Item Name', width: 30 },
  { header: 'Type', width: 12 },
  { header: 'Change', width: 10, type: 'number' },
  { header: 'On Hand After', width: 14, type: 'number' },
  { header: 'Note', width: 40 },
];

const linkCell = (url) => (url ? { value: url, link: url } : '');

/** Excel workbook: Inventory sheet (live Total Value / Status formulas) and Activity sheet. */
function exportXlsx(items, movements, { currencySymbol = '$', formatWhen = (iso) => iso } = {}) {
  const itemRows = items.map((it, i) => {
    const r = i + 2; // row 1 is the header
    return [
      it.sku,
      it.name,
      it.category,
      it.location,
      it.supplier,
      Number(it.quantity),
      Number(it.reorder_level),
      it.unit_cost / 100,
      it.unit_price / 100,
      { formula: `F${r}*H${r}`, value: Math.round(it.quantity * it.unit_cost) / 100 },
      { formula: `IF(F${r}<=G${r},"Reorder","OK")`, value: it.quantity <= it.reorder_level ? 'Reorder' : 'OK' },
      it.notes,
      linkCell(it.supplier_url),
      linkCell(it.datasheet_url),
      it.datasheet_file || '',
    ];
  });
  const moveRows = movements.map((m) => [
    formatWhen(m.created_at),
    m.sku,
    m.item_name,
    m.kind,
    Number(m.change),
    Number(m.quantity_after),
    m.note,
  ]);
  return writeXlsx(
    [
      { name: 'Inventory', columns: ITEM_COLUMNS, rows: itemRows, autoFilter: true },
      { name: 'Activity', columns: MOVEMENT_COLUMNS, rows: moveRows, autoFilter: true },
    ],
    { currencySymbol }
  );
}

/** CSV of the items only. Money as plain numbers so it imports back cleanly. */
function exportCsv(items) {
  const rows = [ITEM_COLUMNS.map((c) => c.header)];
  for (const it of items) {
    rows.push([
      it.sku,
      it.name,
      it.category,
      it.location,
      it.supplier,
      numberText(Number(it.quantity)),
      numberText(Number(it.reorder_level)),
      (it.unit_cost / 100).toFixed(2),
      (it.unit_price / 100).toFixed(2),
      (Math.round(it.quantity * it.unit_cost) / 100).toFixed(2),
      it.quantity <= it.reorder_level ? 'Reorder' : 'OK',
      it.notes,
      it.supplier_url,
      it.datasheet_url,
      it.datasheet_file || '',
    ]);
  }
  return toCsv(rows);
}

module.exports = { readSpreadsheet, exportXlsx, exportCsv, ALIASES, NO_HEADER };
