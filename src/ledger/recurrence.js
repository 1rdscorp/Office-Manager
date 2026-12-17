'use strict';

// Date maths for recurring bills and income (from Ledgerly's Recurrence.cpp).
// Dates are 'YYYY-MM-DD' strings. Monthly, quarterly and yearly payments keep
// their day of the month, moved earlier in short months (the 31st becomes the
// 30th in April and the 28th or 29th in February) and back again afterwards.

const FREQUENCIES = [
  { key: 'weekly', label: 'Weekly' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Every 3 months' },
  { key: 'yearly', label: 'Yearly' },
];
const frequencyLabel = (key) => FREQUENCIES.find((f) => f.key === key)?.label || 'Monthly';
const isFrequency = (key) => FREQUENCIES.some((f) => f.key === key);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n) => String(n).padStart(2, '0');
const parts = (d) => d.split('-').map(Number);
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function addDays(d, n) {
  const date = new Date(d + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

/** Same day of the month (clamped), `months` later. */
function addMonthsClamped(d, months, day) {
  const [y, m] = parts(d);
  const index = y * 12 + (m - 1) + months;
  const ny = Math.floor(index / 12);
  const nm = (index % 12) + 1;
  const dd = Math.min(Math.max(1, day), daysInMonth(ny, nm));
  return `${ny}-${pad(nm)}-${pad(dd)}`;
}

/** The payment after `d`. */
function advance(d, frequency, day) {
  if (!d) return null;
  switch (frequency) {
    case 'weekly':
      return addDays(d, 7);
    case 'quarterly':
      return addMonthsClamped(d, 3, day);
    case 'yearly':
      return addMonthsClamped(d, 12, day);
    default:
      return addMonthsClamped(d, 1, day);
  }
}

/** First payment of the rule's schedule on or after `from`. */
function firstOnOrAfter(rule, from) {
  let d = rule.start_date;
  let guard = 0;
  while (d && d < from && guard++ < 5000) d = advance(d, rule.frequency, rule.day);
  return d;
}

/** Payments still to be recorded that fall between from and to (inclusive). */
function occurrences(rule, from, to, limit = 60) {
  const out = [];
  let d = rule.next_date || rule.start_date;
  let guard = 0;
  while (d && d <= to && out.length < limit && guard++ < 5000) {
    if (rule.end_date && d > rule.end_date) break;
    if (d >= from) out.push(d);
    d = advance(d, rule.frequency, rule.day);
  }
  return out;
}

function ordinal(n) {
  const mod100 = n % 100;
  let suffix = 'th';
  if (mod100 < 11 || mod100 > 13) {
    if (n % 10 === 1) suffix = 'st';
    else if (n % 10 === 2) suffix = 'nd';
    else if (n % 10 === 3) suffix = 'rd';
  }
  return n + suffix;
}

/** "Monthly on the 1st", "Weekly on Monday", "Yearly on 5 Mar". */
function describe(rule) {
  const start = rule.start_date || '2000-01-01';
  const [, month] = parts(start);
  switch (rule.frequency) {
    case 'weekly':
      return `Weekly on ${DAYS[new Date(start + 'T00:00:00Z').getUTCDay()]}`;
    case 'quarterly':
      return `Every 3 months on the ${ordinal(rule.day)}`;
    case 'yearly':
      return `Yearly on ${rule.day} ${MONTHS[month - 1].slice(0, 3)}`;
    default:
      return `Monthly on the ${ordinal(rule.day)}`;
  }
}

/** What the rule costs (or brings in) per month on average, in cents. */
function monthlyEquivalent(rule) {
  switch (rule.frequency) {
    case 'weekly':
      return Math.round((rule.amount * 52) / 12);
    case 'quarterly':
      return Math.round(rule.amount / 3);
    case 'yearly':
      return Math.round(rule.amount / 12);
    default:
      return rule.amount;
  }
}

const isFinished = (rule) => Boolean(rule.end_date && rule.next_date && rule.next_date > rule.end_date);

module.exports = {
  FREQUENCIES,
  MONTHS,
  frequencyLabel,
  isFrequency,
  addDays,
  addMonthsClamped,
  advance,
  firstOnOrAfter,
  occurrences,
  describe,
  ordinal,
  monthlyEquivalent,
  isFinished,
  daysInMonth,
};
