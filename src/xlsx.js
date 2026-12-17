'use strict';

// Reading and writing Excel (.xlsx) files without a big dependency: an .xlsx
// file is a zip of a few small XML files, so fflate (zip) plus some careful
// text handling is all that is needed.

const { unzipSync, zipSync, strToU8, strFromU8 } = require('fflate');

const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;

// ---------------------------------------------------------------- reading

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code] ?? whole;
  });
}

function attr(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]) : null;
}

/** All the text of <t> elements inside a string item / inline string (rich text has several). */
function textOf(xml) {
  let out = '';
  const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?t(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(xml))) out += m[1] ? decodeXml(m[1]) : '';
  // Phonetic hints (<rPh>) repeat the text in another script; leave them out.
  return out;
}

function stripPhonetic(xml) {
  return xml.replace(/<(?:\w+:)?rPh[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
}

/** "BC12" -> 54 (zero-based column index). */
function columnIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref || '');
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters[0]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function columnLetter(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function unzip(buffer) {
  let total = 0;
  try {
    return unzipSync(new Uint8Array(buffer), {
      filter(file) {
        total += file.originalSize || 0;
        if (total > MAX_UNZIPPED_BYTES) throw new Error('too large');
        return /\.(xml|rels)$/i.test(file.name);
      },
    });
  } catch {
    throw new Error('That file is not an Excel workbook, or it is damaged.');
  }
}

function resolvePath(target) {
  let p = String(target || '').replace(/\\/g, '/');
  if (p.startsWith('/')) p = p.slice(1);
  else if (!p.startsWith('xl/')) p = 'xl/' + p;
  const parts = [];
  for (const part of p.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

/**
 * Reads every worksheet of an .xlsx file.
 * Returns [{ name, rows: [{ number, cells: [value, ...] }] }]. A value is a
 * number, a string, a boolean or null. Dates come back as Excel serial numbers.
 */
function readXlsx(buffer) {
  const files = unzip(buffer);
  const read = (name) => (files[name] ? strFromU8(files[name]) : null);

  const workbook = read('xl/workbook.xml');
  if (!workbook) throw new Error('That file is not an Excel workbook, or it is damaged.');

  const rels = {};
  for (const m of (read('xl/_rels/workbook.xml.rels') || '').matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)) {
    rels[attr(m[0], 'Id')] = resolvePath(attr(m[0], 'Target'));
  }

  const shared = [];
  const sst = read('xl/sharedStrings.xml');
  if (sst) {
    for (const m of sst.matchAll(/<(?:\w+:)?si>([\s\S]*?)<\/(?:\w+:)?si>|<(?:\w+:)?si\/>/g)) {
      shared.push(m[1] ? textOf(stripPhonetic(m[1])) : '');
    }
  }

  const sheets = [];
  for (const m of workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name') || `Sheet${sheets.length + 1}`;
    const rid = attr(m[0], 'r:id') || attr(m[0], 'id');
    const path = rels[rid] || `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const xml = read(path);
    sheets.push({ name, rows: xml ? readSheetRows(xml, shared) : [] });
  }
  return sheets;
}

function readSheetRows(xml, shared) {
  const rows = [];
  let lastRow = 0;
  const rowRe = /<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const number = Number(attr(rm[1], 'r')) || lastRow + 1;
    lastRow = number;
    const cells = [];
    let lastCol = -1;
    const cellRe = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2] || ''))) {
      let col = columnIndex(attr(cm[1], 'r'));
      if (col < 0) col = lastCol + 1;
      lastCol = col;
      const type = attr(cm[1], 't') || 'n';
      const inner = cm[2] || '';
      const v = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
      const raw = v ? decodeXml(v[1]) : null;
      let value = null;
      if (type === 's') value = raw == null ? null : (shared[Number(raw)] ?? null);
      else if (type === 'inlineStr') value = textOf(stripPhonetic(inner));
      else if (type === 'str') value = raw;
      else if (type === 'b') value = raw === '1';
      else if (type === 'e') value = null;
      else if (raw != null && raw !== '') {
        const n = Number(raw);
        value = Number.isFinite(n) ? n : raw;
      }
      while (cells.length < col) cells.push(null);
      cells[col] = value;
    }
    rows.push({ number, cells });
  }
  return rows;
}

/** Excel serial date (1900 system) -> 'YYYY-MM-DD'. */
function serialToDate(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial)) return null;
  const ms = Math.round((serial - 25569) * 86400000);
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- writing

function escapeXml(text) {
  return String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Cell styles (index into cellXfs below).
const STYLE = { text: 0, header: 1, money: 2, number: 3, link: 4, percent: 5, total: 6, totalMoney: 7, title: 8 };

function stylesXml(currencySymbol) {
  const sym = escapeXml(String(currencySymbol || '$').replace(/"/g, ''));
  const moneyFmt = `&quot;${sym}&quot;#,##0.00;-&quot;${sym}&quot;#,##0.00`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="${moneyFmt}"/><numFmt numFmtId="165" formatCode="0.####"/><numFmt numFmtId="166" formatCode="0.0%"/></numFmts>
<fonts count="4"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><u/><sz val="11"/><color rgb="FF1A56DB"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="14"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE9EEF6"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"><color rgb="FF9AA5B5"/></top><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="9">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>
<xf numFmtId="164" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

/** Excel limits sheet names to 31 characters and forbids a few symbols. */
function sheetName(name, used) {
  let base = String(name || 'Sheet').replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let candidate = base;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${n++})`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Builds an .xlsx file.
 *
 * sheets: [{
 *   name,
 *   columns: [{ header, width, type: 'text'|'number'|'money'|'percent' }],
 *   rows: [[value, ...]],   // value: string | number | null |
 *                           //   { value, formula, link, style: 'total'|'totalMoney'|'header'|'title' }
 *   title?: 'Text shown above the table',
 *   freeze?: true            // keep the header row visible (default true)
 * }]
 * options: { currencySymbol }
 */
function writeXlsx(sheets, options = {}) {
  const files = {};
  const used = new Set();
  const sheetEntries = [];

  sheets.forEach((sheet, index) => {
    const name = sheetName(sheet.name, used);
    const columns = sheet.columns || [];
    const links = [];
    const rowsXml = [];
    let rowNumber = 0;

    const cellXml = (ref, raw, column) => {
      const cell = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
      const type = (column && column.type) || 'text';
      let style = STYLE.text;
      if (type === 'money') style = STYLE.money;
      else if (type === 'number') style = STYLE.number;
      else if (type === 'percent') style = STYLE.percent;
      if (cell.style && STYLE[cell.style] !== undefined) style = STYLE[cell.style];
      if (cell.link) {
        style = STYLE.link;
        links.push({ ref, url: cell.link });
      }
      const value = cell.value;
      if (cell.formula) {
        const cached =
          typeof value === 'number' && Number.isFinite(value)
            ? `<v>${value}</v>`
            : value != null && value !== ''
              ? `<v>${escapeXml(value)}</v>`
              : '';
        const t = typeof value === 'string' ? ' t="str"' : '';
        return `<c r="${ref}" s="${style}"${t}><f>${escapeXml(cell.formula)}</f>${cached}</c>`;
      }
      if (value == null || value === '') return style === STYLE.text ? '' : `<c r="${ref}" s="${style}"/>`;
      if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
      if (typeof value === 'boolean') return `<c r="${ref}" s="${style}" t="b"><v>${value ? 1 : 0}</v></c>`;
      return `<c r="${ref}" s="${style === STYLE.money || style === STYLE.number ? STYLE.text : style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
    };

    const addRow = (values, rowStyle) => {
      rowNumber += 1;
      const cells = values
        .map((v, c) => {
          const ref = columnLetter(c) + rowNumber;
          if (rowStyle && (v === null || typeof v !== 'object')) return cellXml(ref, { value: v, style: rowStyle }, null);
          return cellXml(ref, v, columns[c]);
        })
        .join('');
      rowsXml.push(`<row r="${rowNumber}">${cells}</row>`);
    };

    if (sheet.title) {
      addRow([{ value: sheet.title, style: 'title' }]);
      if (sheet.subtitle) addRow([sheet.subtitle]);
      addRow([]);
    }
    const headerRow = rowNumber + 1;
    if (columns.length) addRow(columns.map((c) => c.header), 'header');
    for (const row of sheet.rows || []) addRow(row);

    const cols = columns.length
      ? `<cols>${columns
          .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${Number(c.width) || 14}" customWidth="1"/>`)
          .join('')}</cols>`
      : '';
    const freeze =
      sheet.freeze !== false && columns.length
        ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
        : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
    const lastCol = columnLetter(Math.max(0, columns.length - 1));
    const filter =
      sheet.autoFilter && columns.length && rowNumber > headerRow
        ? `<autoFilter ref="A${headerRow}:${lastCol}${rowNumber}"/>`
        : '';
    const hyperlinks = links.length
      ? `<hyperlinks>${links.map((l, i) => `<hyperlink ref="${l.ref}" r:id="rIdLink${i + 1}"/>`).join('')}</hyperlinks>`
      : '';

    const sheetFile = `xl/worksheets/sheet${index + 1}.xml`;
    files[sheetFile] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${freeze}<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rowsXml.join('')}</sheetData>${filter}${hyperlinks}</worksheet>`
    );
    if (links.length) {
      files[`xl/worksheets/_rels/sheet${index + 1}.xml.rels`] = strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links
          .map(
            (l, i) =>
              `<Relationship Id="rIdLink${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(l.url)}" TargetMode="External"/>`
          )
          .join('')}</Relationships>`
      );
    }
    sheetEntries.push({ name, id: index + 1 });
  });

  files['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheetEntries
      .map(
        (s) =>
          `<Override PartName="/xl/worksheets/sheet${s.id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join('')}</Types>`
  );
  files['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  );
  files['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetEntries
      .map((s) => `<sheet name="${escapeXml(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`)
      .join('')}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`
  );
  files['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetEntries
      .map(
        (s) =>
          `<Relationship Id="rId${s.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.id}.xml"/>`
      )
      .join(
        ''
      )}<Relationship Id="rId${sheetEntries.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`
  );
  files['xl/styles.xml'] = strToU8(stylesXml(options.currencySymbol));

  return Buffer.from(zipSync(files, { level: 6 }));
}

module.exports = { readXlsx, writeXlsx, serialToDate, columnLetter, columnIndex };
