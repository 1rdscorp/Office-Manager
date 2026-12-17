'use strict';

const express = require('express');
const { OPEN_JOB_STATUSES, CLOSED_JOB_STATUS } = require('../constants');
const { monthRange, formatMonth, addDays } = require('../dates');

module.exports = function dashboardRoutes({ db, settings, invoices, inventory, ledger }) {
  const has = (obj, name) => obj && typeof obj[name] === 'function';

  const router = express.Router();

  router.get('/', (req, res) => {
    const today = req.today;

    const counts = Object.fromEntries(
      db
        .all('SELECT status, COUNT(*) AS n FROM jobs WHERE status != ? GROUP BY status', CLOSED_JOB_STATUS)
        .map((row) => [row.status, row.n])
    );
    const jobsByStatus = OPEN_JOB_STATUSES.map((s) => ({ ...s, count: counts[s.key] || 0 }));
    const openJobs = jobsByStatus.reduce((sum, s) => sum + s.count, 0);

    const readyJobs = db.all(
      `SELECT j.*, c.name AS customer_name, c.phone AS customer_phone
       FROM jobs j JOIN customers c ON c.id = j.customer_id
       WHERE j.status = 'ready'
       ORDER BY j.status_changed_at, j.id`
    );

    const unpaid = invoices
      .list({ today, status: 'unpaid' })
      .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
    const unpaidTotal = unpaid.reduce((sum, inv) => sum + inv.balance, 0);
    const overdueCount = unpaid.filter((inv) => inv.display_status === 'overdue').length;
    const draftCount = db.get("SELECT COUNT(*) AS n FROM invoices WHERE status = 'draft'").n;

    const { start, end } = monthRange(today);
    const collected = db.get(
      'SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n FROM payments WHERE paid_on BETWEEN ? AND ?',
      start,
      end
    );

    // Money: this month against last month, and the last six months.
    const lastMonth = monthRange(addDays(start, -1));
    const thisMonthTotals = has(ledger, 'totals') ? ledger.totals(start, end) : null;
    const lastMonthTotals = has(ledger, 'totals') ? ledger.totals(lastMonth.start, lastMonth.end) : null;
    const series = has(ledger, 'monthlySeries') ? ledger.monthlySeries(today.slice(0, 7), 6) : [];
    const yearStart = today.slice(0, 4) + '-01-01';
    const yearTotals = has(ledger, 'totals') ? ledger.totals(yearStart, today) : null;
    const upcoming = has(ledger, 'upcomingRecurring') ? ledger.upcomingRecurring(today, 14).slice(0, 6) : [];

    // Stock: value on hand and what needs ordering.
    const stock = has(inventory, 'summary') ? inventory.summary() : null;
    const reorder = has(inventory, 'reorderItems') ? inventory.reorderItems(8) : [];

    res.render('dashboard', {
      thisMonthTotals,
      lastMonthTotals,
      yearTotals,
      series,
      upcoming,
      stock,
      reorder,
      scripts: [],
      title: 'Dashboard',
      jobsByStatus,
      openJobs,
      readyJobs,
      unpaid,
      unpaidTotal,
      overdueCount,
      draftCount,
      collected,
      monthLabel: formatMonth(today),
      // Nudge a new shop to add the details that appear on its invoices.
      needsDetails: !settings.get('business_phone') && !settings.get('business_address') && !settings.get('logo'),
    });
  });

  // Every page in one list, for phones (the sidebar is hidden on small screens).
  router.get('/more', (req, res) => {
    res.render('more', { title: 'All pages' });
  });

  return router;
};
