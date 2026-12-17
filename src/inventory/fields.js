'use strict';

// Checking and cleaning item fields, the same way Inventory Manager did
// (util.cpp). Values can come from a web form (text), or from a spreadsheet
// cell (a number, text, true/false or nothing), so each helper accepts any of
// those and throws a UserError with a plain-English message when it can't
// make sense of it.

const { UserError } = require('../util');

const FIELDS = [
  'sku',
  'name',
  'category',
  'location',
  'supplier',
  'quantity',
  'reorder_level',
  'unit_cost',
  'unit_price',
  'notes',
  'supplier_url',
  'datasheet_url',
];

const DEFAULT_CATEGORIES = ['Electronics', 'Office Supplies', 'Furniture', 'Tools', 'Packaging', 'Other'];

const TEXT_LIMITS = {
  sku: 64,
  name: 200,
  category: 80,
  location: 80,
  supplier: 120,
  notes: 2000,
  supplier_url: 500,
  datasheet_url: 500,
};

const LABELS = {
  sku: 'SKU',
  name: 'Item name',
  category: 'Category',
  location: 'Location',
  supplier: 'Supplier',
  notes: 'Notes',
  quantity: 'Quantity',
  reorder_level: 'Reorder level',
  unit_cost: 'Unit cost',
  unit_price: 'Unit price',
  supplier_url: 'Supplier website',
  datasheet_url: 'Datasheet link',
};

const isEmpty = (v) => v === undefined || v === null;
const isOther = (v) => !isEmpty(v) && typeof v !== 'number' && typeof v !== 'string';

/** True for nothing, or text that is only spaces. */
function isBlank(v) {
  if (isEmpty(v)) return true;
  return typeof v === 'string' && v.trim() === '';
}

/** Rounds to 4 decimal places, and never gives "-0". */
function round4(n) {
  if (!Number.isFinite(n)) return n;
  const r = Math.round(n * 10000) / 10000;
  return r === 0 ? 0 : r;
}

/** Shortest text for a number: 42 -> "42", 8.5 -> "8.5". */
function numberText(n) {
  return Number.isFinite(n) ? String(round4(n)) : '';
}

function cut(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/** A count or price: blank is 0; "1,250", "$3.50" are fine; negative is not. */
function parseNumber(v, label) {
  if (isEmpty(v)) return 0;
  if (isOther(v)) throw new UserError(`${label} must be a number`);
  let n;
  if (typeof v === 'number') {
    n = v;
  } else {
    const s = v.trim().replace(/[,$ ]/g, '');
    if (s === '' || s === '-') return 0;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) {
      throw new UserError(`${label} must be a number (got "${cut(v.trim(), 30)}")`);
    }
    n = Number(s);
  }
  if (!Number.isFinite(n)) throw new UserError(`${label} must be a number`);
  if (n < 0) throw new UserError(`${label} can't be negative`);
  if (n > 1e12) throw new UserError(`${label} is too large`);
  return round4(n);
}

/** Text field: control characters removed, spaces tidied, length checked. */
function cleanText(v, key) {
  if (isEmpty(v)) return '';
  if (isOther(v)) throw new UserError(`${LABELS[key] || key} must be text`);
  let s = typeof v === 'number' ? numberText(v) : v;
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (c) => (c === '\r' ? '\n' : ''));
  if (key === 'notes') s = s.replace(/\r\n?/g, '\n').trim();
  else s = s.replace(/\s+/g, ' ').trim();
  const limit = TEXT_LIMITS[key];
  if (limit && Array.from(s).length > limit) {
    throw new UserError(`${LABELS[key] || key} is too long (max ${limit} characters)`);
  }
  return s;
}

/**
 * A web address: blank, or http(s)://... "www.example.com" becomes
 * "https://www.example.com". Anything else (javascript:, file:, mailto:...)
 * is refused, so a link in the app can only ever open a web page.
 */
function cleanUrl(v, key) {
  const label = LABELS[key] || key;
  if (isOther(v)) throw new UserError(`${label} must be text`);
  if (isEmpty(v)) return '';
  if (typeof v !== 'string') throw new UserError(`${label} must be a web address`);
  // eslint-disable-next-line no-control-regex
  let s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s) return '';
  const bad = `${label} must be a web address, like https://www.example.com`;
  if (/[\s<>"`\\{}|^]/.test(s)) throw new UserError(bad);
  const lower = s.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    const colon = s.indexOf(':');
    if (colon !== -1) {
      const scheme = lower.slice(0, colon);
      const port = /[0-9]/.test(s.charAt(colon + 1));
      if (colon > 0 && /^[a-z+.-]+$/.test(scheme) && !port) throw new UserError(bad);
    }
    if (!s.includes('.') || s[0] === '/' || s[0] === '.') throw new UserError(bad);
    s = 'https://' + s;
  }
  const host = s.charAt(s.indexOf('://') + 3);
  if (!host || host === '/' || host === '.' || host === ':') throw new UserError(bad);
  if (Array.from(s).length > 500) throw new UserError(`${label} is too long (max 500 characters)`);
  return s;
}

/** Money in the person's units (12.50) -> whole cents. */
const toCents = (n) => Math.round(n * 100);

/**
 * record: { field: value } (only the fields present). Returns a clean item
 * with unit_cost / unit_price in cents, or throws a UserError.
 */
function validateItem(record) {
  const get = (k) => record[k];
  const item = {
    sku: cleanText(get('sku'), 'sku'),
    name: cleanText(get('name'), 'name'),
    category: cleanText(get('category'), 'category'),
    location: cleanText(get('location'), 'location'),
    supplier: cleanText(get('supplier'), 'supplier'),
    notes: cleanText(get('notes'), 'notes'),
    supplier_url: cleanUrl(get('supplier_url'), 'supplier_url'),
    datasheet_url: cleanUrl(get('datasheet_url'), 'datasheet_url'),
    quantity: parseNumber(get('quantity'), 'Quantity'),
    reorder_level: parseNumber(get('reorder_level'), 'Reorder level'),
    unit_cost: toCents(parseNumber(get('unit_cost'), 'Unit cost')),
    unit_price: toCents(parseNumber(get('unit_price'), 'Unit price')),
  };
  if (!item.sku) throw new UserError('SKU is required');
  if (!item.name) throw new UserError('Item name is required');
  return item;
}

/** A stored item -> a record that validateItem() turns back into the same item. */
function itemToRecord(item) {
  return {
    sku: item.sku,
    name: item.name,
    category: item.category,
    location: item.location,
    supplier: item.supplier,
    notes: item.notes,
    supplier_url: item.supplier_url,
    datasheet_url: item.datasheet_url,
    quantity: Number(item.quantity),
    reorder_level: Number(item.reorder_level),
    unit_cost: Number(item.unit_cost) / 100,
    unit_price: Number(item.unit_price) / 100,
  };
}

module.exports = {
  FIELDS,
  DEFAULT_CATEGORIES,
  LABELS,
  isBlank,
  round4,
  numberText,
  parseNumber,
  cleanText,
  cleanUrl,
  validateItem,
  itemToRecord,
};
