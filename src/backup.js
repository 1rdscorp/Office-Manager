'use strict';

// Backups, restore, and bringing data over from the three separate apps that
// Office Manager replaces:
//
//   * an Office Manager backup (or the CRM's rds.db)   -> restore (replaces everything)
//   * Inventory Manager's inventory.db                  -> adds the items, history and datasheets
//   * a Ledgerly backup (.json)                         -> adds categories, transactions,
//                                                         receipts, recurring rules, accounts, rules

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase, MIGRATIONS } = require('./db');
const { isValidDate, nowIso } = require('./dates');
const { UserError } = require('./util');

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
// Kept as they are when restoring, so you stay signed in with your own password.
const KEEP_ON_RESTORE = ['password_hash', 'session_secret', 'session_version'];

function tempFile(prefix, ext = '.db') {
  return path.join(os.tmpdir(), `${prefix}-${crypto.randomBytes(8).toString('hex')}${ext}`);
}

function removeQuietly(file) {
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) fs.rmSync(f, { force: true });
}

/** '2026-12-17_143005' — sorts by time and is safe in file names. */
function stamp(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '');
}

function isSqlite(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 100 && buffer.subarray(0, 16).equals(SQLITE_HEADER);
}

/** Opens uploaded bytes as a read-only database in a temp file. Call done() afterwards. */
function openUploadedDb(buffer, notMine) {
  if (!isSqlite(buffer)) throw new UserError(notMine);
  const file = tempFile('om-upload');
  fs.writeFileSync(file, buffer);
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const check = db.prepare('PRAGMA quick_check').get();
    if (!check || Object.values(check)[0] !== 'ok') throw new UserError('That file is damaged and can not be used.');
  } catch (err) {
    try {
      db && db.close();
    } catch {
      /* ignore */
    }
    removeQuietly(file);
    if (err instanceof UserError) throw err;
    throw new UserError(notMine);
  }
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  const columns = (table) => new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name));
  return {
    db,
    file,
    tables,
    columns,
    done() {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      removeQuietly(file);
    },
  };
}

function createBackups({ db, settings }) {
  const dataDir = db.file && db.file !== ':memory:' ? path.dirname(path.resolve(db.file)) : null;
  const backupsDir = () => (dataDir ? path.join(dataDir, 'Backups') : null);

  /** A complete, consistent copy of the database at `dest`. */
  function backupTo(dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { force: true });
    db.run('VACUUM INTO ?', dest);
  }

  /** The whole database as bytes, for "Download backup". */
  function backupBytes() {
    const tmp = tempFile('om-backup');
    try {
      backupTo(tmp);
      return fs.readFileSync(tmp);
    } finally {
      removeQuietly(tmp);
    }
  }

  function listBackups() {
    const dir = backupsDir();
    if (!dir || !fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.db'))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        const kind = name.startsWith('auto-') ? 'auto' : name.startsWith('before-restore-') ? 'before-restore' : 'other';
        return { name, size: st.size, modified: st.mtime.toISOString(), kind };
      })
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }

  /** Once a day: save a copy in the Backups folder and keep the newest few. */
  function autoBackupIfDue() {
    const dir = backupsDir();
    if (!dir || settings.get('auto_backup') === '0') return false;
    const keep = Math.min(100, Math.max(1, Math.floor(settings.number('backup_keep')) || 10));
    fs.mkdirSync(dir, { recursive: true });
    const autos = () =>
      fs
        .readdirSync(dir)
        .filter((n) => n.startsWith('auto-') && n.endsWith('.db'))
        .sort()
        .reverse();
    let made = false;
    const newest = autos()[0];
    const age = newest ? Date.now() - fs.statSync(path.join(dir, newest)).mtimeMs : Infinity;
    if (age > 20 * 60 * 60 * 1000) {
      backupTo(path.join(dir, `auto-${stamp()}.db`));
      made = true;
    }
    for (const old of autos().slice(keep)) fs.rmSync(path.join(dir, old), { force: true });
    return made;
  }

  function backupFile(name) {
    const dir = backupsDir();
    if (!dir || !/^[\w.-]+\.db$/.test(name) || name.includes('..')) throw new UserError('Unknown backup.');
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) throw new UserError('That backup no longer exists.', 404);
    return file;
  }

  // ---- Restore an Office Manager (or CRM) backup ---------------------------

  /** Replaces everything with the backup's contents. Returns counts for the message. */
  function restoreFromBytes(buffer) {
    const notBackup = 'That file is not an Office Manager backup.';
    const upload = openUploadedDb(buffer, notBackup);
    let version;
    try {
      if (!upload.tables.has('settings') || !upload.tables.has('customers') || !upload.tables.has('invoices')) {
        throw new UserError(
          upload.tables.has('items') && upload.tables.has('movements')
            ? 'That is an Inventory Manager file. Use "Import from Inventory Manager" instead.'
            : notBackup
        );
      }
      version = upload.db.prepare('PRAGMA user_version').get().user_version;
    } finally {
      upload.done();
    }
    if (version > MIGRATIONS.length) {
      throw new UserError('That backup was made by a newer version of Office Manager. Update the app first.');
    }

    // Bring a copy of the backup up to date with this version's tables.
    const work = tempFile('om-restore');
    fs.writeFileSync(work, buffer);
    try {
      const upgraded = openDatabase(work);
      upgraded.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      upgraded.close();

      // Keep a copy of what is being replaced, so a restore can be undone.
      const dir = backupsDir();
      if (dir) backupTo(path.join(dir, `before-restore-${stamp()}.db`));

      const keep = Object.fromEntries(KEEP_ON_RESTORE.map((k) => [k, settings.get(k)]));
      const tables = db
        .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .map((r) => r.name);

      db.exec('PRAGMA foreign_keys = OFF');
      db.run('ATTACH DATABASE ? AS src', work);
      try {
        db.transaction(() => {
          for (const table of tables) {
            const cols = db.all(`PRAGMA main.table_info("${table}")`).map((r) => r.name);
            const srcCols = new Set(db.all(`PRAGMA src.table_info("${table}")`).map((r) => r.name));
            db.exec(`DELETE FROM main."${table}"`);
            const shared = cols.filter((c) => srcCols.has(c)).map((c) => `"${c}"`);
            if (shared.length) {
              db.exec(`INSERT INTO main."${table}" (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM src."${table}"`);
            }
          }
          db.exec('DELETE FROM main.sqlite_sequence');
          db.exec('INSERT INTO main.sqlite_sequence SELECT * FROM src.sqlite_sequence');
        });
      } finally {
        db.exec('DETACH DATABASE src');
        db.exec('PRAGMA foreign_keys = ON');
      }
      settings.set(keep); // also clears the settings cache
      return {
        customers: db.get('SELECT COUNT(*) AS n FROM customers').n,
        invoices: db.get('SELECT COUNT(*) AS n FROM invoices').n,
        items: db.get('SELECT COUNT(*) AS n FROM inventory_items').n,
        transactions: db.get('SELECT COUNT(*) AS n FROM ledger_transactions').n,
      };
    } finally {
      removeQuietly(work);
    }
  }

  // ---- Inventory Manager (inventory.db) -------------------------------------

  /** Adds items whose SKU is not here yet, with their history and datasheets. */
  function importInventoryManager(buffer) {
    const upload = openUploadedDb(buffer, 'That file is not an Inventory Manager inventory.db file.');
    try {
      const src = upload.db;
      const cols = upload.columns('items');
      if (!upload.tables.has('items') || !upload.tables.has('movements') || !cols.has('sku') || !cols.has('quantity')) {
        throw new UserError('That file is not an Inventory Manager inventory.db file.');
      }
      const has = (c) => cols.has(c);
      const cents = (v) => Math.max(0, Math.round((Number(v) || 0) * 100));
      const text = (v, max) => String(v ?? '').slice(0, max);
      const result = { added: 0, skipped: 0, movements: 0, datasheets: 0 };
      const now = nowIso();

      db.transaction(() => {
        const idMap = new Map();
        for (const it of src.prepare('SELECT * FROM items ORDER BY id').all()) {
          const sku = text(it.sku, 64).trim();
          if (!sku || !String(it.name || '').trim()) continue;
          if (db.get('SELECT id FROM inventory_items WHERE sku = ?', sku)) {
            result.skipped += 1;
            continue;
          }
          const r = db.run(
            `INSERT INTO inventory_items
               (sku, name, category, location, supplier, supplier_url, datasheet_url, quantity, reorder_level,
                unit_cost, unit_price, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            sku,
            text(it.name, 200),
            text(it.category, 80),
            text(it.location, 80),
            text(it.supplier, 120),
            has('supplier_url') ? text(it.supplier_url, 500) : '',
            has('datasheet_url') ? text(it.datasheet_url, 500) : '',
            Number(it.quantity) || 0,
            Number(it.reorder_level) || 0,
            cents(it.unit_cost),
            cents(it.unit_price),
            text(it.notes, 2000),
            it.created_at || now,
            it.updated_at || now
          );
          idMap.set(it.id, Number(r.lastInsertRowid));
          result.added += 1;
        }
        for (const m of src.prepare('SELECT * FROM movements ORDER BY id').all()) {
          const itemId = idMap.get(m.item_id);
          if (!itemId) continue;
          db.run(
            `INSERT INTO stock_movements (item_id, sku, item_name, change, quantity_after, kind, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            itemId,
            text(m.sku, 64),
            text(m.item_name, 200),
            Number(m.change) || 0,
            Number(m.quantity_after) || 0,
            text(m.kind, 20) || 'imported',
            text(m.note, 300),
            m.created_at || now
          );
          result.movements += 1;
        }
        db.run(
          `INSERT INTO stock_movements (item_id, sku, item_name, change, quantity_after, kind, note, created_at)
           SELECT id, sku, name, 0, quantity, 'imported', 'Brought over from Inventory Manager', ?
           FROM inventory_items WHERE id IN (${[...idMap.values()].join(',') || 'NULL'})`,
          now
        );
        if (upload.tables.has('suppliers')) {
          for (const s of src.prepare('SELECT name, website FROM suppliers').all()) {
            if (!s.name) continue;
            db.run(
              `INSERT INTO suppliers (name, website, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(name) DO UPDATE SET website = CASE WHEN suppliers.website = '' THEN excluded.website ELSE suppliers.website END`,
              text(s.name, 120),
              text(s.website, 500),
              now
            );
          }
        }
        if (upload.tables.has('attachments')) {
          for (const a of src.prepare('SELECT item_id, filename, size, data, uploaded_at FROM attachments').all()) {
            const itemId = idMap.get(a.item_id);
            if (!itemId || !a.data) continue;
            const name = text(a.filename, 200) || 'datasheet';
            db.run(
              `INSERT OR REPLACE INTO item_datasheets (item_id, filename, mime, size, data, uploaded_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
              itemId,
              name,
              guessMime(name),
              a.data.length,
              a.data,
              a.uploaded_at || now
            );
            result.datasheets += 1;
          }
        }
      });
      return result;
    } finally {
      upload.done();
    }
  }

  // ---- Ledgerly backup (.json) ----------------------------------------------

  /** Adds what is not here yet: same "merge" rules as Ledgerly's own restore. */
  function importLedgerly(buffer) {
    let root;
    try {
      root = JSON.parse(Buffer.from(buffer).toString('utf8').replace(/^\ufeff/, ''));
    } catch {
      throw new UserError('That file is not a Ledgerly backup (.json).');
    }
    if (!root || root.app !== 'ledgerly' || !Array.isArray(root.categories) || !Array.isArray(root.transactions)) {
      throw new UserError('That file is not a Ledgerly backup (.json).');
    }
    const clip = (v, max) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').slice(0, max);
    const cents = (v) => Math.abs(Math.round(Number(v) || 0));
    const type = (v) => (v === 'income' ? 'income' : 'expense');
    const date = (v) => (isValidDate(v) ? v : null);
    const now = nowIso();
    const result = { categories: 0, transactions: 0, duplicates: 0, receipts: 0, recurring: 0, accounts: 0, rules: 0 };

    db.transaction(() => {
      const catMap = new Map();
      for (const c of root.categories) {
        const name = clip(c && c.name, 60).trim();
        if (!c || !c.id || !name) continue;
        const t = type(c.type);
        let row = db.get('SELECT id FROM ledger_categories WHERE type = ? AND name = ? COLLATE NOCASE', t, name);
        if (!row) {
          const r = db.run(
            'INSERT INTO ledger_categories (name, type, icon, budget, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            name,
            t,
            clip(c.icon, 16) || '🏷',
            t === 'expense' ? cents(c.budget) : 0,
            now,
            now
          );
          row = { id: Number(r.lastInsertRowid) };
          result.categories += 1;
        }
        catMap.set(String(c.id), row.id);
      }

      const accMap = new Map();
      for (const a of Array.isArray(root.accounts) ? root.accounts : []) {
        const name = clip(a && a.name, 80).trim();
        if (!a || !a.id || !name) continue;
        let row = db.get('SELECT id FROM ledger_accounts WHERE name = ? COLLATE NOCASE', name);
        if (!row) {
          const r = db.run(
            'INSERT INTO ledger_accounts (name, kind, flip_signs, csv_mapping, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            name,
            a.kind === 'card' ? 'card' : 'bank',
            a.flipSigns ? 1 : 0,
            clip(a.csvMapping, 2000),
            now,
            now
          );
          row = { id: Number(r.lastInsertRowid) };
          result.accounts += 1;
        }
        accMap.set(String(a.id), row.id);
      }

      const recMap = new Map();
      for (const r of Array.isArray(root.recurring) ? root.recurring : []) {
        const start = r && date(r.startDate);
        if (!r || !r.id || !start || typeof r.amount !== 'number') continue;
        const t = type(r.type);
        const fields = [t, cents(r.amount), clip(r.description, 200), clip(r.vendor, 120), start];
        let row = db.get(
          `SELECT id FROM ledger_recurring WHERE type = ? AND amount = ? AND description = ? AND vendor = ? AND start_date = ?`,
          ...fields
        );
        if (!row) {
          const freq = ['weekly', 'monthly', 'quarterly', 'yearly'].includes(r.frequency) ? r.frequency : 'monthly';
          const ins = db.run(
            `INSERT INTO ledger_recurring
               (type, category_id, amount, description, vendor, payment_method, notes, frequency, day,
                start_date, end_date, next_date, active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            t,
            catMap.get(String(r.categoryId)) || null,
            cents(r.amount),
            clip(r.description, 200),
            clip(r.vendor, 120),
            clip(r.paymentMethod, 60),
            clip(r.notes, 2000),
            freq,
            Math.min(31, Math.max(1, Math.floor(Number(r.day)) || Number(start.slice(8)))),
            start,
            date(r.endDate),
            date(r.nextDate) || start,
            r.active === false ? 0 : 1,
            now,
            now
          );
          row = { id: Number(ins.lastInsertRowid) };
          result.recurring += 1;
        }
        recMap.set(String(r.id), row.id);
      }

      const txMap = new Map();
      for (const t of root.transactions) {
        const d = t && date(t.date);
        if (!t || !t.id || !d || typeof t.amount !== 'number') continue;
        const ty = type(t.type);
        const amount = cents(t.amount);
        if (amount <= 0) continue;
        const description = clip(t.description, 200);
        const vendor = clip(t.vendor, 120);
        const existing = db.get(
          `SELECT id FROM ledger_transactions
           WHERE type = ? AND amount = ? AND date = ? AND description = ? AND vendor = ?`,
          ty,
          amount,
          d,
          description,
          vendor
        );
        if (existing) {
          result.duplicates += 1;
          continue;
        }
        const r = db.run(
          `INSERT INTO ledger_transactions
             (type, category_id, amount, date, description, vendor, payment_method, notes,
              recurring_id, account_id, external_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ty,
          catMap.get(String(t.categoryId)) || null,
          amount,
          d,
          description,
          vendor,
          clip(t.paymentMethod, 60),
          clip(t.notes, 2000),
          recMap.get(String(t.recurringId)) || null,
          accMap.get(String(t.accountId)) || null,
          clip(t.externalId, 200),
          clip(t.createdAt, 40) || now,
          clip(t.updatedAt, 40) || now
        );
        txMap.set(String(t.id), Number(r.lastInsertRowid));
        result.transactions += 1;
      }

      for (const rc of Array.isArray(root.receipts) ? root.receipts : []) {
        const txId = rc && txMap.get(String(rc.transactionId));
        if (!txId) continue;
        const m = /^data:([^;,]*);base64,(.*)$/s.exec(String(rc.data || ''));
        if (!m) continue;
        const data = Buffer.from(m[2], 'base64');
        if (!data.length) continue;
        db.run(
          'INSERT INTO ledger_receipts (transaction_id, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          txId,
          clip(rc.name, 200) || 'receipt',
          clip(rc.mime || m[1], 100) || 'application/octet-stream',
          data.length,
          data,
          clip(rc.createdAt, 40) || now
        );
        result.receipts += 1;
      }

      for (const ir of Array.isArray(root.importRules) ? root.importRules : []) {
        const pattern = clip(ir && ir.pattern, 120).trim();
        if (!pattern || db.get('SELECT id FROM ledger_rules WHERE pattern = ? COLLATE NOCASE', pattern)) continue;
        db.run(
          'INSERT INTO ledger_rules (pattern, category_id, ignore, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          pattern,
          catMap.get(String(ir.categoryId)) || null,
          ir.ignore ? 1 : 0,
          now,
          now
        );
        result.rules += 1;
      }
    });
    return result;
  }

  return {
    backupsDir,
    backupTo,
    backupBytes,
    listBackups,
    autoBackupIfDue,
    backupFile,
    restoreFromBytes,
    importInventoryManager,
    importLedgerly,
  };
}

function guessMime(name) {
  const ext = path.extname(String(name)).toLowerCase();
  return (
    {
      '.pdf': 'application/pdf',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.txt': 'text/plain',
    }[ext] || 'application/octet-stream'
  );
}

module.exports = { createBackups, guessMime };
