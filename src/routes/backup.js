'use strict';

// Settings → Backup: download, automatic daily copies, restore, and bringing
// in data from Inventory Manager and Ledgerly.
const express = require('express');
const { upload, contentDisposition } = require('../uploads');
const { UserError } = require('../util');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

module.exports = function backupRoutes({ backups, settings, links, desktop }) {
  const router = express.Router();

  const back = (req, res, type, message) => {
    req.flash(type, message);
    res.redirect('/settings#backup');
  };

  // Everything in one file, safe to take while the app is running.
  router.get('/settings/backup', (req, res) => {
    const bytes = backups.backupBytes();
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': contentDisposition('attachment', `office-manager-backup-${req.today}.db`),
      'Cache-Control': 'no-store',
    });
    res.send(bytes);
  });

  router.get('/settings/backups/:name', (req, res) => {
    res.set('Content-Disposition', contentDisposition('attachment', req.params.name));
    res.sendFile(backups.backupFile(req.params.name), { dotfiles: 'deny', headers: { 'Cache-Control': 'no-store' } });
  });

  router.post('/settings/auto-backup', (req, res) => {
    const keep = Math.floor(Number(req.body.backup_keep));
    settings.set({
      auto_backup: req.body.auto_backup === '1' ? '1' : '0',
      backup_keep: keep >= 1 && keep <= 100 ? keep : 10,
    });
    if (req.body.auto_backup === '1') backups.autoBackupIfDue();
    back(req, res, 'success', 'Automatic backup settings saved.');
  });

  const restored = (req, res, counts) => {
    links.backfillPayments();
    back(
      req,
      res,
      'success',
      `Backup restored: ${plural(counts.customers, 'customer')}, ${plural(counts.invoices, 'invoice')}, ` +
        `${plural(counts.items, 'inventory item')} and ${plural(counts.transactions, 'income/expense entry')}.` +
        (backups.backupsDir() ? ' What you had before was saved in the Backups folder.' : '')
    );
  };

  router.post('/settings/restore', upload('file', 1024), (req, res) => {
    if (!req.file) throw new UserError('Choose the backup file to restore.');
    restored(req, res, backups.restoreFromBytes(req.file.buffer));
  });

  router.post('/settings/restore/:name', (req, res) => {
    const fs = require('node:fs');
    restored(req, res, backups.restoreFromBytes(fs.readFileSync(backups.backupFile(req.params.name))));
  });

  router.post('/settings/import/inventory-manager', upload('file', 1024), (req, res) => {
    if (!req.file) throw new UserError('Choose your Inventory Manager data file (inventory.db).');
    const r = backups.importInventoryManager(req.file.buffer);
    back(
      req,
      res,
      'success',
      `Added ${plural(r.added, 'inventory item')} with ${plural(r.movements, 'history entry')}` +
        (r.datasheets ? ` and ${plural(r.datasheets, 'datasheet')}` : '') +
        '.' +
        (r.skipped ? ` ${plural(r.skipped, 'item')} with a SKU you already have ${r.skipped === 1 ? 'was' : 'were'} left alone.` : '')
    );
  });

  router.post('/settings/import/ledgerly', upload('file', 1024), (req, res) => {
    if (!req.file) throw new UserError('Choose your Ledgerly backup file (.json).');
    const r = backups.importLedgerly(req.file.buffer);
    back(
      req,
      res,
      'success',
      `Added ${plural(r.transactions, 'transaction')}, ${plural(r.categories, 'new category')}, ` +
        `${plural(r.recurring, 'recurring rule')} and ${plural(r.receipts, 'receipt')}.` +
        (r.duplicates ? ` ${plural(r.duplicates, 'transaction')} you already had ${r.duplicates === 1 ? 'was' : 'were'} skipped.` : '')
    );
  });

  // Windows app only: show the data folder in File Explorer.
  if (desktop && typeof desktop.openPath === 'function') {
    router.post('/settings/open-folder', (req, res) => {
      const dir = backups.backupsDir();
      if (dir) desktop.openPath(require('node:path').dirname(dir));
      res.redirect('/settings#backup');
    });
  }

  return router;
};
