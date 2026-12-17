'use strict';

// Income and expense reports (ported from Ledgerly's Reports.cpp): monthly,
// annual and year over year. Each builder returns a display-independent model
// that the page renders as tables and a chart, and that is also exported to
// Excel and CSV, so all three always show the same numbers.

const { MONTHS, daysInMonth } = require('./recurrence');
const { formatMoney } = require('../money');
const { formatDate } = require('../dates');

// ---------------------------------------------------------------- values

const V = {
  text: (v) => ({ t: 'text', v: String(v ?? '') }),
  money: (v) => ({ t: 'money', v }),
  moneyDash: (v) => ({ t: 'moneyDash', v }), // zero is shown as "–"
  percent: (v) => ({ t: 'percent', v }), // percentage points: 47.3 = 47.3%
  change: (v) => ({ t: 'change', v }),
  count: (v) => ({ t: 'count', v }),
  date: (v) => ({ t: 'date', v }),
  dash: () => ({ t: 'text', v: '—' }),
  empty: () => ({ t: 'empty', v: null }),
};

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const pctText = (part, whole) => `${pct(part, whole).toFixed(1)}%`;

/** A value as text on the page. */
function display(value, symbol = '$') {
  switch (value.t) {
    case 'money':
      return formatMoney(value.v, symbol);
    case 'moneyDash':
      return value.v ? formatMoney(value.v, symbol) : '–';
    case 'percent':
      return `${value.v.toFixed(1)}%`;
    case 'change':
      return `${value.v >= 0 ? '▲' : '▼'} ${Math.abs(value.v).toFixed(1)}%`;
    case 'count':
      return String(value.v);
    case 'date':
      return formatDate(value.v);
    case 'empty':
      return '';
    default:
      return value.v;
  }
}

const isNegative = (value) => (value.t === 'money' || value.t === 'moneyDash') && value.v < 0;

// ---------------------------------------------------------------- data

function loadTransactions(db, from, to) {
  return db.all(
    `SELECT t.type, t.amount, t.date, t.category_id,
            c.name AS category_name, c.icon AS category_icon, c.budget AS category_budget
     FROM ledger_transactions t
     LEFT JOIN ledger_categories c ON c.id = t.category_id
     WHERE t.date BETWEEN ? AND ?
     ORDER BY t.date, t.id`,
    from,
    to
  );
}

function totalsOf(rows) {
  const t = { income: 0, expense: 0, count: rows.length };
  for (const r of rows) t[r.type === 'income' ? 'income' : 'expense'] += r.amount;
  t.net = t.income - t.expense;
  return t;
}

const catLabel = (row) => (row.icon ? `${row.icon}  ${row.name}` : row.name);

/** Totals per category for one type, largest first. */
function categoryRows(rows, type) {
  const map = new Map();
  for (const r of rows) {
    if (r.type !== type) continue;
    const key = r.category_id ?? 0;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        id: r.category_id,
        name: r.category_name || 'Uncategorized',
        icon: r.category_icon || '',
        budget: r.category_budget || 0,
        total: 0,
        count: 0,
      };
      map.set(key, entry);
    }
    entry.total += r.amount;
    entry.count += 1;
  }
  return [...map.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

function table(title, headers, numeric, emptyText, subtitle = '') {
  return { title, subtitle, headers, numeric, emptyText, rows: [] };
}
const addRow = (t, cells, kind = 'normal') => t.rows.push({ kind, cells });

function categoryTable(title, rows, grand, withBudget) {
  const t = table(title, ['Category', 'Count', 'Amount', '% of total'], [1, 2, 3], 'None recorded.');
  t.subtitle = `${rows.length} categor${rows.length === 1 ? 'y' : 'ies'}`;
  const showBudget = withBudget && rows.some((r) => r.budget > 0);
  if (showBudget) {
    t.headers.push('Budget', 'Remaining');
    t.numeric.push(4, 5);
  }
  if (!rows.length) return t;
  let count = 0;
  for (const r of rows) {
    const cells = [V.text(catLabel(r)), V.count(r.count), V.money(r.total), V.percent(pct(r.total, grand))];
    if (showBudget) cells.push(r.budget ? V.money(r.budget) : V.dash(), r.budget ? V.money(r.budget - r.total) : V.dash());
    addRow(t, cells);
    count += r.count;
  }
  const total = [V.text('Total'), V.count(count), V.money(grand), V.percent(100)];
  if (showBudget) total.push(V.empty(), V.empty());
  addRow(t, total, 'total');
  return t;
}

const marginText = (t) => (t.income ? `${pctText(t.net, t.income)} profit margin` : '—');

function summaryStats(t) {
  return [
    { label: 'Total income', value: V.money(t.income), meta: '', swatch: 'income' },
    { label: 'Total expenses', value: V.money(t.expense), meta: '', swatch: 'expense' },
    { label: 'Net profit', value: V.money(t.net), meta: marginText(t) },
  ];
}

// ---------------------------------------------------------------- reports

function monthly(db, { year, month, today, businessName = '' }) {
  const mm = String(month).padStart(2, '0');
  const last = daysInMonth(year, month);
  const from = `${year}-${mm}-01`;
  const to = `${year}-${mm}-${String(last).padStart(2, '0')}`;
  const rows = loadTransactions(db, from, to);
  const t = totalsOf(rows);

  // Days of the month so far, for the average daily spending.
  let elapsed = 0;
  if (today >= from && today <= to) elapsed = Number(today.slice(8, 10));
  else if (to < today) elapsed = last;

  const report = {
    kind: 'monthly',
    title: 'Monthly report',
    period: `${MONTHS[month - 1]} ${year}`,
    stats: summaryStats(t),
    chart: null,
    tables: [],
    csv: [],
  };
  report.stats.push({
    label: 'Avg. daily spending',
    value: V.money(elapsed ? Math.round(t.expense / elapsed) : 0),
    meta: `${t.count} transaction${t.count === 1 ? '' : 's'}`,
  });

  const inc = categoryRows(rows, 'income');
  const exp = categoryRows(rows, 'expense');
  report.tables.push(categoryTable('Income by category', inc, t.income, false));
  report.tables.push(categoryTable('Expenses by category', exp, t.expense, true));

  // Daily breakdown, and a chart of every day of the month.
  const days = new Map();
  for (const r of rows) {
    let d = days.get(r.date);
    if (!d) days.set(r.date, (d = { income: 0, expense: 0, count: 0 }));
    d[r.type === 'income' ? 'income' : 'expense'] += r.amount;
    d.count += 1;
  }
  const daily = table(
    'Daily breakdown',
    ['Date', 'Transactions', 'Income', 'Expenses', 'Net'],
    [1, 2, 3, 4],
    'No transactions this month.',
    `${days.size} day${days.size === 1 ? '' : 's'} with activity`
  );
  for (const [date, d] of days) {
    addRow(daily, [V.date(date), V.count(d.count), V.money(d.income), V.money(d.expense), V.money(d.income - d.expense)]);
  }
  if (days.size) {
    addRow(daily, [V.text('Total'), V.count(t.count), V.money(t.income), V.money(t.expense), V.money(t.net)], 'total');
  }
  report.tables.push(daily);

  report.chart = { title: `Day by day · ${report.period}`, labels: [], fullLabels: [], income: [], expense: [] };
  for (let day = 1; day <= last; day++) {
    const date = `${year}-${mm}-${String(day).padStart(2, '0')}`;
    const d = days.get(date) || { income: 0, expense: 0 };
    report.chart.labels.push(day === 1 || day % 5 === 0 ? String(day) : '');
    report.chart.fullLabels.push(formatDate(date));
    report.chart.income.push(d.income);
    report.chart.expense.push(d.expense);
  }

  const amount = (c) => (c / 100).toFixed(2);
  report.csv.push(
    [`${businessName} — Monthly report`, report.period],
    [],
    ['Summary'],
    ['Total income', amount(t.income)],
    ['Total expenses', amount(t.expense)],
    ['Net profit', amount(t.net)],
    [],
    ['Type', 'Category', 'Transactions', 'Amount', '% of type total']
  );
  for (const x of inc) report.csv.push(['Income', x.name, x.count, amount(x.total), pct(x.total, t.income)]);
  for (const x of exp) report.csv.push(['Expense', x.name, x.count, amount(x.total), pct(x.total, t.expense)]);
  report.csv.push([], ['Date', 'Transactions', 'Income', 'Expenses', 'Net']);
  for (const [date, d] of days) report.csv.push([date, d.count, amount(d.income), amount(d.expense), amount(d.income - d.expense)]);
  return report;
}

/** Income and expense per month of a year: [{ income, expense, net }] x 12. */
function monthTotals(rows) {
  const out = Array.from({ length: 12 }, () => ({ income: 0, expense: 0, net: 0 }));
  for (const r of rows) {
    const m = out[Number(r.date.slice(5, 7)) - 1];
    m[r.type === 'income' ? 'income' : 'expense'] += r.amount;
  }
  for (const m of out) m.net = m.income - m.expense;
  return out;
}

function annual(db, { year, businessName = '' }) {
  const rows = loadTransactions(db, `${year}-01-01`, `${year}-12-31`);
  const t = totalsOf(rows);
  const series = monthTotals(rows);
  const active = series.filter((m) => m.income || m.expense).length;

  const report = {
    kind: 'annual',
    title: 'Annual report',
    period: String(year),
    stats: summaryStats(t),
    chart: {
      title: `Monthly totals · ${year}`,
      labels: MONTHS.map((m) => m.slice(0, 3)),
      fullLabels: MONTHS.map((m) => `${m} ${year}`),
      income: series.map((m) => m.income),
      expense: series.map((m) => m.expense),
    },
    tables: [],
    csv: [],
  };
  report.stats.push({
    label: 'Avg. monthly expenses',
    value: V.money(active ? Math.round(t.expense / active) : 0),
    meta: `over ${active} active month${active === 1 ? '' : 's'}`,
  });

  const matrix = (type) => {
    const map = new Map();
    for (const r of rows) {
      if (r.type !== type) continue;
      const key = r.category_id ?? 0;
      let row = map.get(key);
      if (!row) {
        row = { name: r.category_name || 'Uncategorized', icon: r.category_icon || '', m: new Array(12).fill(0), total: 0 };
        map.set(key, row);
      }
      row.m[Number(r.date.slice(5, 7)) - 1] += r.amount;
      row.total += r.amount;
    }
    return [...map.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  };
  const inc = matrix('income');
  const exp = matrix('expense');

  const m = table(
    `Category by month · ${year}`,
    ['Category', ...MONTHS.map((x) => x.slice(0, 3)), 'Total'],
    Array.from({ length: 13 }, (_, i) => i + 1),
    'No transactions this year.'
  );
  if (rows.length) {
    const section = (title, list, key) => {
      addRow(m, [V.text(title), ...new Array(13).fill(0).map(V.empty)], 'section');
      for (const row of list) addRow(m, [V.text(catLabel(row)), ...row.m.map(V.moneyDash), V.money(row.total)]);
      addRow(m, [V.text(`Total ${title.toLowerCase()}`), ...series.map((x) => V.moneyDash(x[key])), V.money(t[key])], 'total');
    };
    section('Income', inc, 'income');
    section('Expenses', exp, 'expense');
    addRow(m, [V.text('Net profit'), ...series.map((x) => V.moneyDash(x.net)), V.money(t.net)], 'net');
  }
  report.tables.push(m);

  const amount = (c) => (c / 100).toFixed(2);
  const head = ['Category', ...MONTHS, 'Total'];
  report.csv.push([`${businessName} — Annual report`, report.period], [], ['Income'], head);
  for (const row of inc) report.csv.push([row.name, ...row.m.map(amount), amount(row.total)]);
  report.csv.push(['Total income', ...series.map((x) => amount(x.income)), amount(t.income)], [], ['Expenses'], head);
  for (const row of exp) report.csv.push([row.name, ...row.m.map(amount), amount(row.total)]);
  report.csv.push(['Total expenses', ...series.map((x) => amount(x.expense)), amount(t.expense)], []);
  report.csv.push(['Net profit', ...series.map((x) => amount(x.net)), amount(t.net)]);
  return report;
}

function yearsWithData(db) {
  return db
    .all("SELECT DISTINCT CAST(substr(date, 1, 4) AS INTEGER) AS y FROM ledger_transactions ORDER BY y")
    .map((r) => r.y)
    .filter((y) => y > 1900);
}

function yearOverYear(db, { businessName = '' } = {}) {
  const data = yearsWithData(db).map((y) => {
    const rows = loadTransactions(db, `${y}-01-01`, `${y}-12-31`);
    const exp = categoryRows(rows, 'expense');
    return { y, t: totalsOf(rows), top: exp.length ? exp[0].name : '—' };
  });
  const report = {
    kind: 'yoy',
    title: 'Year-over-year report',
    period: 'All years',
    stats: [],
    chart: {
      title: 'Totals by year',
      labels: data.map((d) => String(d.y)),
      fullLabels: data.map((d) => String(d.y)),
      income: data.map((d) => d.t.income),
      expense: data.map((d) => d.t.expense),
    },
    tables: [],
    csv: [],
  };
  const change = (cur, prev) => (prev ? V.change(Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10) : V.dash());
  const t = table(
    'Year over year',
    ['Year', 'Income', 'Change', 'Expenses', 'Change', 'Net profit', 'Margin', 'Transactions', 'Largest expense'],
    [1, 2, 3, 4, 5, 6, 7],
    'Nothing recorded yet.'
  );
  for (let i = data.length - 1; i >= 0; i--) {
    const d = data[i];
    const prev = i > 0 && data[i - 1].y === d.y - 1 ? data[i - 1] : null;
    addRow(t, [
      V.text(d.y),
      V.money(d.t.income),
      prev ? change(d.t.income, prev.t.income) : V.dash(),
      V.money(d.t.expense),
      prev ? change(d.t.expense, prev.t.expense) : V.dash(),
      V.money(d.t.net),
      d.t.income ? V.percent(pct(d.t.net, d.t.income)) : V.dash(),
      V.count(d.t.count),
      V.text(d.top),
    ]);
  }
  report.tables.push(t);
  if (data.length) {
    const all = data.reduce(
      (s, d) => ({ income: s.income + d.t.income, expense: s.expense + d.t.expense, count: s.count + d.t.count }),
      { income: 0, expense: 0, count: 0 }
    );
    all.net = all.income - all.expense;
    report.stats = summaryStats(all);
    report.stats[0].meta = `${data.length} year${data.length === 1 ? '' : 's'}`;
  }

  const amount = (c) => (c / 100).toFixed(2);
  report.csv.push(
    [`${businessName} — Year over year`],
    [],
    ['Year', 'Income', 'Expenses', 'Net profit', 'Margin %', 'Transactions', 'Largest expense category']
  );
  for (const d of data) {
    report.csv.push([
      d.y,
      amount(d.t.income),
      amount(d.t.expense),
      amount(d.t.net),
      d.t.income ? pct(d.t.net, d.t.income) : '',
      d.t.count,
      d.top,
    ]);
  }
  return report;
}

// ---------------------------------------------------------------- Excel

function xlsxCell(value, kind) {
  const total = kind === 'total' || kind === 'net';
  switch (value.t) {
    case 'money':
    case 'moneyDash':
      return { value: value.v / 100, style: total ? 'totalMoney' : 'money' };
    case 'percent':
    case 'change':
      return { value: value.v / 100, style: 'percent' };
    case 'count':
      return { value: value.v, style: total ? 'total' : undefined };
    case 'empty':
      return { value: null };
    default:
      // "—" means "not applicable": leave the cell empty so sums and filters work.
      if (value.v === '—' || value.v === '–') return { value: null };
      return { value: value.v, style: kind === 'section' ? 'header' : total ? 'total' : undefined };
  }
}

/** The report as workbook sheets for writeXlsx: a summary, chart data and one sheet per table. */
function toSheets(report, businessName = '') {
  const sheets = [];
  sheets.push({
    name: 'Summary',
    title: `${businessName ? businessName + ' — ' : ''}${report.title}`,
    subtitle: report.period,
    columns: [
      { header: 'Measure', width: 28 },
      { header: 'Value', width: 18 },
      { header: 'Note', width: 30 },
    ],
    rows: report.stats.map((s) => [s.label, xlsxCell(s.value, 'normal'), s.meta || '']),
  });
  if (report.chart && report.chart.labels.length) {
    sheets.push({
      name: report.kind === 'yoy' ? 'Yearly totals' : report.kind === 'monthly' ? 'Daily totals' : 'Monthly totals',
      columns: [
        { header: report.kind === 'yoy' ? 'Year' : report.kind === 'monthly' ? 'Date' : 'Month', width: 18 },
        { header: 'Income', width: 16, type: 'money' },
        { header: 'Expenses', width: 16, type: 'money' },
        { header: 'Net', width: 16, type: 'money' },
      ],
      rows: report.chart.fullLabels.map((label, i) => [
        label,
        report.chart.income[i] / 100,
        report.chart.expense[i] / 100,
        (report.chart.income[i] - report.chart.expense[i]) / 100,
      ]),
    });
  }
  for (const t of report.tables) {
    sheets.push({
      name: t.title.split(' · ')[0],
      columns: t.headers.map((h, i) => ({ header: h, width: i === 0 ? 30 : t.headers.length > 10 ? 12 : 16 })),
      rows: t.rows.map((row) => row.cells.map((cell) => xlsxCell(cell, row.kind))),
    });
  }
  return sheets;
}

// ---------------------------------------------------------------- chart

const escapeXml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A tidy gridline step (1, 2, 2.5 or 5 x 10^n) so about four lines cover value. */
function niceStep(value) {
  const raw = Math.max(value, 100) / 4;
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * exp >= raw) return step * exp;
  return 10 * exp;
}

function shortMoney(cents, symbol) {
  const v = cents / 100;
  const trim = (n, d) => n.toFixed(d).replace(/\.0$/, '');
  if (v >= 1e6) return `${symbol}${trim(v / 1e6, v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e3) return `${symbol}${trim(v / 1e3, v >= 1e4 ? 0 : 1)}k`;
  return `${symbol}${Math.round(v)}`;
}

/**
 * Income-vs-expense bar chart as inline SVG (no chart library). links, when
 * given, makes each group of bars a link (e.g. a month opens its monthly report).
 */
function chartSvg(chart, { symbol = '$', links = null } = {}) {
  if (!chart || !chart.labels.length) return '';
  const width = 760;
  const height = 240;
  const left = 56;
  const right = 10;
  const top = 12;
  const bottom = 26;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const n = chart.labels.length;
  const highest = Math.max(...chart.income, ...chart.expense, 0);
  const step = niceStep(highest);
  const lines = Math.max(1, Math.ceil(highest / step));
  const max = step * lines;
  const group = plotW / n;
  const barW = Math.max(1.5, Math.min(22, (group * 0.72) / 2));
  const y = (v) => top + plotH - (v / max) * plotH;
  let out = `<svg class="report-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(chart.title)}">`;
  for (let i = 0; i <= lines; i++) {
    const v = step * i;
    const yy = y(v).toFixed(1);
    out += `<line class="grid" x1="${left}" x2="${width - right}" y1="${yy}" y2="${yy}"/>`;
    out += `<text class="axis" x="${left - 8}" y="${(Number(yy) + 4).toFixed(1)}" text-anchor="end">${escapeXml(shortMoney(v, symbol))}</text>`;
  }
  for (let i = 0; i < n; i++) {
    const cx = left + group * i + group / 2;
    const inc = chart.income[i];
    const exp = chart.expense[i];
    const tip = `${chart.fullLabels[i]}: income ${formatMoney(inc, symbol)}, expenses ${formatMoney(exp, symbol)}`;
    let g = `<g><title>${escapeXml(tip)}</title>`;
    g += `<rect class="hit" x="${(cx - group / 2).toFixed(1)}" y="${top}" width="${group.toFixed(1)}" height="${plotH}"/>`;
    if (inc > 0) g += `<rect class="bar-income" x="${(cx - barW - 1).toFixed(1)}" y="${y(inc).toFixed(1)}" width="${barW.toFixed(1)}" height="${(top + plotH - y(inc)).toFixed(1)}" rx="2"/>`;
    if (exp > 0) g += `<rect class="bar-expense" x="${(cx + 1).toFixed(1)}" y="${y(exp).toFixed(1)}" width="${barW.toFixed(1)}" height="${(top + plotH - y(exp)).toFixed(1)}" rx="2"/>`;
    if (chart.labels[i]) g += `<text class="axis" x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle">${escapeXml(chart.labels[i])}</text>`;
    g += '</g>';
    out += links && links[i] ? `<a href="${escapeXml(links[i])}">${g}</a>` : g;
  }
  out += `<line class="baseline" x1="${left}" x2="${width - right}" y1="${top + plotH}" y2="${top + plotH}"/>`;
  return out + '</svg>';
}

module.exports = { monthly, annual, yearOverYear, yearsWithData, display, isNegative, toSheets, chartSvg, V };
