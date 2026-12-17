'use strict';

// Reading bank and credit-card statements (OFX/QFX/QBO, QIF and CSV) and
// guessing categories for their lines. Ported from Ledgerly's BankImport.cpp.
//
// A statement line has a signed amount in cents: + money in, - money out.

const crypto = require('node:crypto');
const { parseCsv, detectDelimiter, decodeText } = require('../csv');

const simplified = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- dates

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The date layouts a statement may use (Qt-style patterns, as in Ledgerly). */
const DATE_FORMATS = [
  'yyyy-MM-dd',
  'dd/MM/yyyy',
  'MM/dd/yyyy',
  'd/M/yyyy',
  'M/d/yyyy',
  'dd.MM.yyyy',
  'd.M.yyyy',
  'dd-MM-yyyy',
  'MM-dd-yyyy',
  'yyyy/MM/dd',
  'dd/MM/yy',
  'MM/dd/yy',
  'd/M/yy',
  'M/d/yy',
  'd MMM yyyy',
  'dd MMM yyyy',
  'dd-MMM-yyyy',
  'dd-MMM-yy',
  'd-MMM-yy',
  'MMM d, yyyy',
  'MMM dd, yyyy',
  'yyyyMMdd',
  'yyyy-MM-ddTHH:mm:ss',
  'yyyy-MM-dd HH:mm:ss',
];

const formatCache = new Map();

function formatRegex(format) {
  let cached = formatCache.get(format);
  if (cached) return cached;
  const fields = [];
  let pattern = '';
  let i = 0;
  const tokens = [
    ['yyyy', '(\\d{4})', 'y4'],
    ['MMM', '([A-Za-z]{3,9})\\.?', 'mon'],
    ['MM', '(\\d{2})', 'm'],
    ['dd', '(\\d{2})', 'd'],
    ['yy', '(\\d{2})', 'y2'],
    ['HH', '\\d{2}', null],
    ['mm', '\\d{2}', null],
    ['ss', '\\d{2}', null],
    ['M', '(\\d{1,2})', 'm'],
    ['d', '(\\d{1,2})', 'd'],
  ];
  outer: while (i < format.length) {
    for (const [token, re, field] of tokens) {
      if (format.startsWith(token, i)) {
        pattern += re;
        if (field) fields.push(field);
        i += token.length;
        continue outer;
      }
    }
    pattern += format[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  cached = { re: new RegExp(`^${pattern}$`), fields };
  formatCache.set(format, cached);
  return cached;
}

/** Text -> 'YYYY-MM-DD' using the given layout, or null. */
function parseDate(text, format) {
  if (!format) return null;
  const { re, fields } = formatRegex(format);
  const m = re.exec(String(text ?? '').trim());
  if (!m) return null;
  let y = 0;
  let mo = 0;
  let d = 0;
  fields.forEach((field, index) => {
    const v = m[index + 1];
    if (field === 'y4') y = Number(v);
    else if (field === 'y2') {
      y = 1900 + Number(v);
      if (y < 1970) y += 100;
    } else if (field === 'm') mo = Number(v);
    else if (field === 'd') d = Number(v);
    else if (field === 'mon') mo = MONTH_NAMES.indexOf(v.slice(0, 3).toLowerCase()) + 1;
  });
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const daySpan = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

/**
 * Works out which layout the dates in a column use.
 * monthFirst: true (US, QIF) puts 03/04 = March 4 ahead of April 3 when both
 * read every value equally well. Otherwise a statement covers a short period
 * that isn't in the future, so the reading with no future dates and the
 * smallest spread wins.
 */
function detectDateFormat(samples, { monthFirst = true, today = new Date().toISOString().slice(0, 10) } = {}) {
  const values = samples.map((s) => String(s ?? '').trim()).filter(Boolean);
  if (!values.length) return '';
  let formats = DATE_FORMATS.slice();
  if (monthFirst) {
    // Put each month-first layout ahead of its day-first twin (they sit side by side).
    for (let i = 0; i < formats.length - 1; i++) {
      const a = formats[i];
      const b = formats[i + 1];
      if (a.length === b.length && a.startsWith('d') && b.startsWith('M') && !b.startsWith('MMM')) {
        formats[i] = b;
        formats[i + 1] = a;
        i += 1;
      }
    }
  }
  const soon = new Date(Date.parse(today + 'T00:00:00Z') + 3 * 86400000).toISOString().slice(0, 10);
  let best = '';
  let bestScore = Infinity;
  let bestPartial = '';
  let bestPartialCount = 0;
  for (const f of formats) {
    let ok = 0;
    let lo = null;
    let hi = null;
    let future = 0;
    for (const v of values) {
      const d = parseDate(v, f);
      if (!d) continue;
      ok += 1;
      if (!lo || d < lo) lo = d;
      if (!hi || d > hi) hi = d;
      if (d > soon) future += 1;
    }
    if (ok === values.length) {
      const score = future * 100000 + daySpan(lo, hi);
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    } else if (ok > bestPartialCount) {
      bestPartial = f;
      bestPartialCount = ok;
    }
  }
  if (best) return best;
  return bestPartialCount * 10 >= values.length * 8 ? bestPartial : '';
}

// ---------------------------------------------------------------- amounts

/** "1.234,56" / "1,234.56" / "$12" -> cents (not negative), or -1 if unreadable. */
function parseAmount(text) {
  let s = String(text ?? '')
    .trim()
    .replace(/[^0-9.,-]/g, '');
  if (!s) return -1;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastComma > lastDot) {
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else {
    s = s.replace(/,/g, '');
  }
  if (!/^-?\d*\.?\d*$/.test(s) || !/\d/.test(s)) return -1;
  const v = Number(s);
  if (!Number.isFinite(v) || v < 0 || v > 1e13) return -1;
  return Math.round(v * 100);
}

/** "(12.50)", "-12.50", "12.50 DR" -> -1250. Returns { ok, cents }. */
function parseSignedAmount(text) {
  let s = String(text ?? '').trim();
  if (!s) return { ok: false, cents: 0 };
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1);
  }
  const up = s.toUpperCase();
  if (up.endsWith('DR') || up.endsWith(' D')) negative = true;
  if (s.includes('-') || s.includes('\u2212')) negative = true;
  s = s.replace(/[-\u2212]/g, '');
  const v = parseAmount(s);
  if (v < 0) return { ok: false, cents: 0 };
  return { ok: true, cents: negative ? -v : v };
}

// ---------------------------------------------------------------- shared

function fingerprint(line, occurrence) {
  const key = `${line.date}|${line.amount}|${simplified(line.description).toLowerCase()}|${occurrence}`;
  return 'fp:' + crypto.createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 20);
}

/** Lines without a bank id get a stable fingerprint (identical lines numbered in order). */
function assignFingerprints(lines) {
  const seen = new Map();
  for (const l of lines) {
    if (l.externalId) continue;
    const base = `${l.date}|${l.amount}|${simplified(l.description).toLowerCase()}`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    l.externalId = fingerprint(l, n);
  }
  return lines;
}

function emptyResult(format) {
  return { format, lines: [], looksLikeCard: false, accountHint: '', csvRows: null, csvHeaderRow: -1, csvMapping: null, error: '' };
}

// ---------------------------------------------------------------- OFX / QFX / QBO

function unescapeSgml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function ofxTag(block, tag) {
  const m = new RegExp(`<${tag}>\\s*([^<\\r\\n]*)`, 'i').exec(block);
  return m ? m[1].trim() : '';
}

function parseOfx(buffer) {
  const res = emptyResult('OFX');
  const text = decodeText(buffer);
  res.looksLikeCard = /CREDITCARDMSGSRSV1|<CCSTMTRS>/i.test(text);
  res.accountHint = ofxTag(text, 'ACCTID');
  const starts = [];
  const re = /<STMTTRN>/gi;
  let m;
  while ((m = re.exec(text))) starts.push(m.index + m[0].length);
  starts.forEach((start, i) => {
    let end = i + 1 < starts.length ? starts[i + 1] : text.length;
    const close = text.toUpperCase().indexOf('</STMTTRN>', start);
    if (close >= 0 && close < end) end = close;
    const block = text.slice(start, end);
    const dt = ofxTag(block, 'DTPOSTED');
    const date = parseDate(dt.slice(0, 8), 'yyyyMMdd');
    const v = Number(ofxTag(block, 'TRNAMT').replace(',', '.'));
    if (!date || !Number.isFinite(v) || v === 0) return;
    let name = unescapeSgml(ofxTag(block, 'NAME'));
    if (!name) name = unescapeSgml(ofxTag(block, 'PAYEE'));
    const memo = unescapeSgml(ofxTag(block, 'MEMO'));
    const line = {
      date,
      amount: Math.round(v * 100),
      description: simplified(name || memo),
      memo: name && memo !== name ? simplified(memo) : '',
      externalId: '',
    };
    const fitid = ofxTag(block, 'FITID');
    if (fitid) line.externalId = 'ofx:' + fitid;
    res.lines.push(line);
  });
  if (!res.lines.length) res.error = 'No transactions were found in this OFX/QFX file.';
  assignFingerprints(res.lines);
  return res;
}

// ---------------------------------------------------------------- QIF

function parseQif(buffer) {
  const res = emptyResult('QIF');
  const text = decodeText(buffer);
  res.looksLikeCard = /!Type:CCard/i.test(text);
  const raws = [];
  let cur = {};
  let any = false;
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('!')) continue;
    const code = line[0];
    const val = line.slice(1).trim();
    if (code === '^') {
      if (any) raws.push(cur);
      cur = {};
      any = false;
      continue;
    }
    any = true;
    if (code === 'D') cur.date = val;
    else if (code === 'T' || code === 'U') cur.amount = val;
    else if (code === 'P') cur.payee = val;
    else if (code === 'M') cur.memo = val;
    else if (code === 'N') cur.number = val;
  }
  if (any) raws.push(cur);
  for (const r of raws) {
    r.date = String(r.date || '')
      .replace(/'/g, '/') // 1/31'26
      .replace(/ /g, '');
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2})$/.exec(r.date);
    if (m) r.date = `${m[1]}/${m[2]}/20${m[3]}`;
  }
  const format = detectDateFormat(
    raws.map((r) => r.date),
    { monthFirst: true } // QIF dates are month-first
  );
  for (const r of raws) {
    const date = parseDate(r.date, format);
    const amt = parseSignedAmount(r.amount);
    if (!date || !amt.ok || amt.cents === 0) continue;
    const payee = r.payee || '';
    const memo = r.memo || '';
    res.lines.push({
      date,
      amount: amt.cents,
      description: simplified(payee || memo),
      memo: payee && memo !== payee ? simplified(memo) : '',
      externalId: '',
    });
  }
  if (!res.lines.length) res.error = 'No transactions were found in this QIF file.';
  assignFingerprints(res.lines);
  return res;
}

// ---------------------------------------------------------------- CSV

const normHeader = (h) => String(h ?? '').toLowerCase().replace(/[^a-z]/g, '');
const headerIs = (h, names) => names.includes(normHeader(h));
const headerHas = (h, parts) => {
  const n = normHeader(h);
  return parts.some((p) => n.includes(p));
};

function readCsvRows(buffer, delimiter) {
  const text = decodeText(buffer);
  const d = delimiter || detectDelimiter(text);
  return { rows: parseCsv(text, d).map((row) => row.map((c) => c.trim())), delimiter: d };
}

/** First row (of the top 10) naming a "date" column: banks often add info lines above. */
function findHeaderRow(rows) {
  for (let r = 0; r < Math.min(10, rows.length); r++) {
    if (rows[r].length < 2) continue;
    for (const h of rows[r]) {
      if (headerHas(h, ['date', 'posted']) && h.length < 40 && !detectDateFormat([h])) return r;
    }
  }
  return -1;
}

function isValidMapping(m) {
  return Boolean(
    m && m.date >= 0 && m.description >= 0 && (m.amount >= 0 || m.debit >= 0 || m.credit >= 0) && m.dateFormat
  );
}

function blankMapping(delimiter) {
  return { delimiter, hasHeader: true, date: -1, description: -1, amount: -1, debit: -1, credit: -1, memo: -1, reference: -1, dateFormat: '' };
}

/** Normalises a mapping read from a form or from the saved JSON. */
function cleanMapping(input, delimiter) {
  const m = blankMapping(delimiter);
  if (!input || typeof input !== 'object') return m;
  for (const key of ['date', 'description', 'amount', 'debit', 'credit', 'memo', 'reference']) {
    const n = Number(input[key]);
    m[key] = Number.isInteger(n) && n >= 0 && n < 200 ? n : -1;
  }
  if (DATE_FORMATS.includes(input.dateFormat)) m.dateFormat = input.dateFormat;
  if ([',', ';', '\t', '|'].includes(input.delimiter)) m.delimiter = input.delimiter;
  m.hasHeader = input.hasHeader !== false && input.hasHeader !== 'false';
  if (m.amount >= 0) {
    m.debit = -1;
    m.credit = -1;
  }
  return m;
}

function guessCsvMapping(rows, delimiter) {
  const m = blankMapping(delimiter);
  if (!rows.length) return m;
  const headerRow = findHeaderRow(rows);
  const header = headerRow >= 0 ? rows[headerRow] : [];
  m.hasHeader = headerRow >= 0;
  header.forEach((h, c) => {
    if (m.date < 0 && headerHas(h, ['date', 'posted'])) m.date = c;
    else if (m.debit < 0 && headerHas(h, ['debit', 'withdrawal', 'moneyout', 'paidout', 'spent', 'outflow'])) m.debit = c;
    else if (m.credit < 0 && headerHas(h, ['credit', 'deposit', 'moneyin', 'paidin', 'received', 'inflow'])) m.credit = c;
    else if (m.amount < 0 && headerHas(h, ['amount', 'value', 'sum', 'betrag', 'importe', 'montant'])) m.amount = c;
    else if (
      m.description < 0 &&
      headerHas(h, ['description', 'details', 'narrative', 'payee', 'merchant', 'name', 'particulars', 'transaction', 'reference'])
    )
      m.description = c;
    else if (m.reference < 0 && headerIs(h, ['reference', 'referencenumber', 'refno', 'transactionid', 'transactionreference', 'fitid']))
      m.reference = c;
    else if (m.memo < 0 && headerHas(h, ['memo', 'note', 'extendeddetails'])) m.memo = c;
  });
  if (m.amount >= 0 && headerIs(header[m.amount], ['balance'])) m.amount = -1;
  // A single signed amount column wins over half-found debit/credit columns.
  if (m.amount >= 0 && (m.debit >= 0 || m.credit >= 0) && (m.debit < 0 || m.credit < 0)) {
    m.debit = -1;
    m.credit = -1;
  }
  if (m.amount >= 0 && m.debit >= 0 && m.credit >= 0) m.amount = -1;

  // Without a header, look at what the first rows contain.
  const start = headerRow >= 0 ? headerRow + 1 : 0;
  const cols = (rows[start] || []).length;
  if (m.date < 0 || m.description < 0 || (m.amount < 0 && m.debit < 0 && m.credit < 0)) {
    const dateHits = new Array(cols).fill(0);
    const numHits = new Array(cols).fill(0);
    const textLen = new Array(cols).fill(0);
    for (let r = start; r < Math.min(rows.length, start + 20); r++) {
      for (let c = 0; c < Math.min(cols, rows[r].length); c++) {
        const v = rows[r][c];
        if (v.length >= 6 && detectDateFormat([v])) dateHits[c] += 1;
        if (parseSignedAmount(v).ok && /\d/.test(v)) numHits[c] += 1;
        textLen[c] += v.length;
      }
    }
    if (m.date < 0) for (let c = 0; c < cols; c++) if (dateHits[c] > 0 && (m.date < 0 || dateHits[c] > dateHits[m.date])) m.date = c;
    if (m.amount < 0 && m.debit < 0 && m.credit < 0)
      for (let c = 0; c < cols; c++)
        if (c !== m.date && numHits[c] > 0 && (m.amount < 0 || numHits[c] > numHits[m.amount])) m.amount = c;
    if (m.description < 0)
      for (let c = 0; c < cols; c++)
        if (c !== m.date && c !== m.amount && (m.description < 0 || textLen[c] > textLen[m.description])) m.description = c;
  }
  // Column names we do not know (another language, say): a first row whose
  // "date" is not a date while the rows below are dates is a header row.
  let dataStart = start;
  if (headerRow < 0 && m.date >= 0 && rows.length > 1) {
    const first = String(rows[0][m.date] ?? '');
    const second = String(rows[1][m.date] ?? '');
    if (!detectDateFormat([first]) && detectDateFormat([second])) {
      m.hasHeader = true;
      dataStart = 1;
    }
  }
  if (m.date >= 0) {
    const samples = [];
    for (let r = dataStart; r < Math.min(rows.length, dataStart + 60); r++) samples.push(rows[r][m.date] ?? '');
    m.dateFormat = detectDateFormat(samples, { monthFirst: true });
  }
  return m;
}

function parseCsvStatement(buffer, mapping) {
  const res = emptyResult('CSV');
  const valid = isValidMapping(mapping);
  const { rows, delimiter } = readCsvRows(buffer, valid ? mapping.delimiter : null);
  res.csvRows = rows;
  if (!rows.length) {
    res.error = 'The file is empty.';
    return res;
  }
  res.csvHeaderRow = findHeaderRow(rows);
  const m = valid ? { ...mapping, delimiter } : guessCsvMapping(rows, delimiter);
  res.csvMapping = m;
  if (!isValidMapping(m)) {
    res.error = 'Office Manager could not recognise the columns in this file. Choose which column holds the date, description and amount.';
    return res;
  }
  // Skip info lines above the header.
  let start = 0;
  if (m.hasHeader) {
    for (let r = 0; r < Math.min(10, rows.length); r++) {
      if (!parseDate(rows[r][m.date], m.dateFormat)) start = r + 1;
      else break;
    }
  }
  for (let r = start; r < rows.length; r++) {
    const row = rows[r];
    const date = parseDate(row[m.date], m.dateFormat);
    if (!date) continue; // totals, blank or balance lines
    let amount = 0;
    let ok = false;
    if (m.amount >= 0) {
      const a = parseSignedAmount(row[m.amount]);
      ok = a.ok;
      amount = a.cents;
    } else {
      const debit = m.debit >= 0 ? parseSignedAmount(row[m.debit]) : { ok: false, cents: 0 };
      const credit = m.credit >= 0 ? parseSignedAmount(row[m.credit]) : { ok: false, cents: 0 };
      ok = debit.ok || credit.ok;
      amount = (credit.ok ? Math.abs(credit.cents) : 0) - (debit.ok ? Math.abs(debit.cents) : 0);
    }
    if (!ok || amount === 0) continue;
    const line = { date, amount, description: simplified(row[m.description]), memo: '', externalId: '' };
    if (m.memo >= 0) line.memo = simplified(row[m.memo]);
    if (m.reference >= 0) {
      const ref = String(row[m.reference] ?? '').replace(/'/g, '').trim();
      if (ref) line.externalId = 'csv:' + ref;
    }
    res.lines.push(line);
  }
  if (!res.lines.length) res.error = 'No transactions were found with the selected columns and date format.';
  assignFingerprints(res.lines);
  return res;
}

/** Reads a statement file of any supported kind. */
function parseStatement(buffer, fileName = '', csvMapping = null) {
  const ext = String(fileName).toLowerCase().split('.').pop();
  const head = Buffer.from(buffer).subarray(0, 2000).toString('latin1').toUpperCase();
  if (['ofx', 'qfx', 'qbo'].includes(ext) || head.includes('OFXHEADER') || head.includes('<OFX>')) return parseOfx(buffer);
  if (ext === 'qif' || head.replace(/^\uFEFF|^\xEF\xBB\xBF/, '').trimStart().startsWith('!TYPE')) return parseQif(buffer);
  return parseCsvStatement(buffer, csvMapping);
}

// ---------------------------------------------------------------- categories

const PREFIXES = new RegExp(
  '^(PURCHASE AUTHORIZED ON \\d{1,2}/\\d{1,2}|PURCHASE INTL AUTHORIZED ON \\d{1,2}/\\d{1,2}|' +
    'RECURRING PAYMENT AUTHORIZED ON \\d{1,2}/\\d{1,2}|AUTHORIZED ON \\d{1,2}/\\d{1,2}|' +
    'DEBIT CARD PURCHASE|CARD PURCHASE|VISA PURCHASE|VISA DEBIT|DEBIT CARD|CHECKCARD|CHECK CARD|PURCHASE|POS|' +
    'CONTACTLESS|DIRECT DEBIT|DD|ACH DEBIT|ACH CREDIT|ACH|ONLINE PAYMENT|PAYMENT TO|EFTPOS|EFT|RECURRING PAYMENT)\\b[\\s:-]*',
  'i'
);
const NOISE =
  /(\b(X{2,}|\*{2,})\d{2,}\b|\bCARD\s*\d{2,}\b|\b\d{5,}\b|\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b|\b\d{3}-\d{3}-\d{4}\b|#\s?\d+)/gi;
const REFS = /\b[A-Z]{1,2}\d{8,}\b|\b\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM)?\b/gi;

/** "POS 4421 NETFLIX.COM 866-579-7172 CA" -> "Netflix.com" */
function cleanDescription(raw) {
  let s = simplified(raw);
  for (let i = 0; i < 3; i++) {
    s = s.replace(PREFIXES, '');
    s = s.replace(/^\d{2,4}\s+/, ''); // terminal / store numbers after "POS"
  }
  s = s.replace(NOISE, '');
  s = s.replace(REFS, ''); // bank reference codes and times
  if (s.length > 8) s = s.replace(/\s+[A-Z]{2}$/, ''); // trailing state / country code
  s = simplified(s).replace(/^[\s*:/,.-]+|[\s*:/,-]+$/g, '');
  if (!s) s = simplified(raw);
  // Title-case SHOUTY bank text.
  if (s === s.toUpperCase()) {
    let out = '';
    let startWord = true;
    for (const c of s.toLowerCase()) {
      out += startWord ? c.toUpperCase() : c;
      startWord = !/[\p{L}\p{N}]/u.test(c) && c !== "'" && c !== '.';
    }
    s = out;
  }
  return s.slice(0, 200);
}

/** The first two words of the cleaned description, used to recognise a payee. */
function payeeKey(description) {
  const s = cleanDescription(description)
    .toLowerCase()
    .replace(/[^a-z ]/g, '');
  return s.split(' ').filter(Boolean).slice(0, 2).join(' ');
}

const TRANSFER =
  /(payment\s*-?\s*thank\s*you|autopay\s*payment|(mobile|online|internet)\s*payment\s*-?\s*thank|(american\s*express|amex|chase|citi\s*card|citibank|capital\s*one|discover|barclaycard|synchrony|wells\s*fargo\s*card|wf\s*credit\s*card|u\.?s\.?\s*bank\s*card|usbank\s*card)\s*(ach\s*pmt|e-?payment|epay|payment|pmt|crd\s*pmt|autopay|online\s*pmt)|(credit\s*)?card\s*payment|payment\s*to\s*(credit\s*)?card|online\s*transfer\s*(to|from)|transfer\s*(to|from)\s*(sav|chk|checking|savings|acct|account)|internal\s*transfer)/i;

/** True for "AUTOPAY PAYMENT - THANK YOU", "CREDIT CARD ACH PMT" and the like. */
const looksLikeTransfer = (description) => TRANSFER.test(String(description || ''));

// Built-in hints, matched against the default category names.
const KEYWORDS = [
  ['fuel', 'Vehicle & Fuel'], ['petrol', 'Vehicle & Fuel'], ['gas station', 'Vehicle & Fuel'], ['shell', 'Vehicle & Fuel'],
  ['chevron', 'Vehicle & Fuel'], ['exxon', 'Vehicle & Fuel'], ['bp ', 'Vehicle & Fuel'], ['parking', 'Vehicle & Fuel'],
  ['uber', 'Travel'], ['lyft', 'Travel'], ['airline', 'Travel'], ['airways', 'Travel'],
  ['hotel', 'Travel'], ['airbnb', 'Travel'], ['booking.com', 'Travel'], ['expedia', 'Travel'],
  ['air lines', 'Travel'], ['airlines', 'Travel'], ['delta air', 'Travel'], ['southwest', 'Travel'],
  ['jetblue', 'Travel'], ['alaska air', 'Travel'], ['spirit air', 'Travel'], ['frontier air', 'Travel'],
  ['amtrak', 'Travel'], ['marriott', 'Travel'], ['hilton', 'Travel'], ['hyatt', 'Travel'],
  ['hertz', 'Vehicle & Fuel'], ['avis', 'Vehicle & Fuel'], ['enterprise rent', 'Vehicle & Fuel'],
  ['exxonmobil', 'Vehicle & Fuel'], ['valero', 'Vehicle & Fuel'], ['speedway', 'Vehicle & Fuel'], ['circle k', 'Vehicle & Fuel'],
  ['restaurant', 'Meals & Entertainment'], ['cafe', 'Meals & Entertainment'], ['coffee', 'Meals & Entertainment'],
  ['starbucks', 'Meals & Entertainment'], ['mcdonald', 'Meals & Entertainment'], ['doordash', 'Meals & Entertainment'],
  ['ubereats', 'Meals & Entertainment'], ['grubhub', 'Meals & Entertainment'],
  ['google', 'Software & Subscriptions'], ['microsoft', 'Software & Subscriptions'], ['adobe', 'Software & Subscriptions'],
  ['dropbox', 'Software & Subscriptions'], ['zoom', 'Software & Subscriptions'], ['slack', 'Software & Subscriptions'],
  ['intuit', 'Software & Subscriptions'], ['xero', 'Software & Subscriptions'], ['github', 'Software & Subscriptions'],
  ['netflix', 'Software & Subscriptions'], ['spotify', 'Software & Subscriptions'], ['apple.com', 'Software & Subscriptions'],
  ['shopify', 'Software & Subscriptions'], ['canva', 'Software & Subscriptions'],
  ['facebook', 'Advertising & Marketing'], ['meta ads', 'Advertising & Marketing'], ['google ads', 'Advertising & Marketing'],
  ['mailchimp', 'Advertising & Marketing'],
  ['insurance', 'Insurance'], ['rent', 'Rent & Lease'], ['lease', 'Rent & Lease'],
  ['electric', 'Utilities'], ['water', 'Utilities'], ['power', 'Utilities'], ['energy', 'Utilities'],
  ['internet', 'Telephone & Internet'], ['telecom', 'Telephone & Internet'], ['mobile', 'Telephone & Internet'],
  ['verizon', 'Telephone & Internet'], ['at&t', 'Telephone & Internet'], ['vodafone', 'Telephone & Internet'],
  ['comcast', 'Telephone & Internet'], ['broadband', 'Telephone & Internet'],
  ['fedex', 'Shipping & Postage'], ['ups ', 'Shipping & Postage'], ['usps', 'Shipping & Postage'], ['dhl', 'Shipping & Postage'],
  ['post office', 'Shipping & Postage'], ['courier', 'Shipping & Postage'],
  ['staples', 'Office Supplies'], ['office depot', 'Office Supplies'], ['officeworks', 'Office Supplies'],
  ['fee', 'Bank & Merchant Fees'], ['charge', 'Bank & Merchant Fees'], ['stripe', 'Bank & Merchant Fees'],
  ['square', 'Bank & Merchant Fees'], ['paypal fee', 'Bank & Merchant Fees'],
  ['payroll', 'Payroll & Wages'], ['salary', 'Payroll & Wages'], ['wages', 'Payroll & Wages'],
  ['tax', 'Taxes & Licenses'], ['irs', 'Taxes & Licenses'], ['hmrc', 'Taxes & Licenses'], ['licen', 'Taxes & Licenses'],
  ['attorney', 'Legal & Professional Fees'], ['legal', 'Legal & Professional Fees'], ['accountant', 'Legal & Professional Fees'],
  ['cpa', 'Legal & Professional Fees'],
  ['repair', 'Repairs & Maintenance'], ['maintenance', 'Repairs & Maintenance'],
  ['course', 'Training & Education'], ['udemy', 'Training & Education'], ['training', 'Training & Education'],
  ['interest', 'Interest Income'], ['refund', 'Refunds & Rebates'], ['rebate', 'Refunds & Rebates'], ['cashback', 'Refunds & Rebates'],
  ['grant', 'Grants & Subsidies'],
];

/**
 * Picks a category for a statement line.
 * lookup: { rules: [{ pattern, category_id, ignore }], categories: [{ id, name, type }],
 *           history: Map(type + '|' + payeeKey -> category_id) }
 * Returns { categoryId, source: 'rule'|'history'|'keyword'|'default', ignore, transfer }.
 */
function suggestCategory(lookup, description, type) {
  const result = { categoryId: null, source: 'default', ignore: false, transfer: false };
  const text = String(description || '').toLowerCase();
  const byId = new Map(lookup.categories.map((c) => [c.id, c]));
  const byName = (name) =>
    lookup.categories.find((c) => c.type === type && c.name.toLowerCase() === name.toLowerCase()) || null;

  // 1. Your rules, longest pattern first.
  const rules = lookup.rules.slice().sort((a, b) => b.pattern.length - a.pattern.length);
  for (const r of rules) {
    if (!r.pattern || !text.includes(r.pattern.toLowerCase())) continue;
    if (r.ignore) {
      result.ignore = true;
      result.source = 'rule';
      return result;
    }
    const c = byId.get(r.category_id);
    if (c && c.type === type) {
      result.categoryId = c.id;
      result.source = 'rule';
      return result;
    }
  }
  // 1b. Card payments and transfers between your own accounts would be counted twice.
  if (looksLikeTransfer(description)) result.transfer = true;

  // 2. What you chose for this payee before.
  const key = payeeKey(description);
  if (key && lookup.history) {
    const id = lookup.history.get(type + '|' + key);
    if (id && byId.has(id)) {
      result.categoryId = id;
      result.source = 'history';
      return result;
    }
  }
  // 3. Built-in keywords.
  const padded = text + ' ';
  for (const [word, name] of KEYWORDS) {
    if (!padded.includes(word)) continue;
    const c = byName(name);
    if (c) {
      result.categoryId = c.id;
      result.source = 'keyword';
      return result;
    }
  }
  // 4. A sensible default.
  const c =
    byName(type === 'income' ? 'Sales Revenue' : 'Miscellaneous') ||
    byName(type === 'income' ? 'Other Income' : 'Other') ||
    lookup.categories.find((x) => x.type === type);
  if (c) result.categoryId = c.id;
  return result;
}

/** Card statement where most amounts are positive: charges are probably shown as positive numbers. */
function chargesLookPositive(account, lines) {
  if (account.kind !== 'card' || lines.length < 3) return false;
  const positive = lines.filter((l) => l.amount > 0).length;
  return positive * 10 >= lines.length * 7;
}

module.exports = {
  DATE_FORMATS,
  parseDate,
  detectDateFormat,
  parseAmount,
  parseSignedAmount,
  parseStatement,
  parseOfx,
  parseQif,
  parseCsvStatement,
  readCsvRows,
  findHeaderRow,
  guessCsvMapping,
  cleanMapping,
  isValidMapping,
  cleanDescription,
  payeeKey,
  looksLikeTransfer,
  suggestCategory,
  chargesLookPositive,
  assignFingerprints,
};
