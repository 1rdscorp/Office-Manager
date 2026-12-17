'use strict';

// Inventory: items, stock changes, import/export and datasheets, driven over
// HTTP against a throwaway in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { readXlsx } = require('../src/xlsx');

const SAMPLE = path.join(__dirname, '..', 'samples', 'inventory_management.xlsx');

function startApp() {
  const app = createApp({ dbFile: ':memory:' });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const cookies = new Map();
      let csrf = '';

      async function request(p, options = {}) {
        const headers = { ...(options.headers || {}) };
        if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        const res = await fetch(base + p, { redirect: 'manual', ...options, headers });
        for (const line of res.headers.getSetCookie()) {
          const [pair] = line.split(';');
          const index = pair.indexOf('=');
          cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
        const type = res.headers.get('content-type') || '';
        const binary = /pdf|octet|spreadsheet|image/.test(type);
        const body = binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
        const token = typeof body === 'string' && /name="csrf-token" content="([^"]+)"/.exec(body);
        if (token) csrf = token[1];
        return { status: res.status, location: res.headers.get('location'), headers: res.headers, body };
      }

      const get = (p) => request(p);
      const post = (p, fields = {}) =>
        request(p, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
        });
      // Multipart upload; the CSRF token goes in the address like the real forms.
      const upload = (p, field, filename, bytes, fields = {}, type = 'application/octet-stream') => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        form.append(field, new Blob([bytes], { type }), filename);
        return request(`${p}${p.includes('?') ? '&' : '?'}_csrf=${encodeURIComponent(csrf)}`, {
          method: 'POST',
          body: form,
        });
      };

      resolve({
        app,
        get,
        post,
        upload,
        request,
        model: app.ctx.inventory,
        close: () => new Promise((done) => server.close(() => (app.close(), done()))),
      });
    });
  });
}

async function signedIn() {
  const t = await startApp();
  await t.get('/setup');
  await t.post('/setup', { password: 'correct horse', confirm: 'correct horse' });
  await t.get('/inventory');
  return t;
}

const idFrom = (location) => Number(/\/inventory\/(\d+)/.exec(location)[1]);

test('add, edit, adjust and delete an item', async () => {
  const t = await signedIn();
  try {
    let res = await t.get('/inventory');
    assert.equal(res.status, 200);
    assert.match(res.body, /Your inventory is empty/);

    // Validation errors are shown on the form.
    res = await t.post('/inventory', { sku: '', name: 'Thing' });
    assert.equal(res.status, 400);
    assert.match(res.body, /SKU is required/);
    res = await t.post('/inventory', { sku: 'A-1', name: 'Thing', quantity: '-2' });
    assert.match(res.body, /Quantity can(&#39;|')t be negative/);
    res = await t.post('/inventory', { sku: 'A-1', name: 'Thing', supplier_url: 'javascript:alert(1)' });
    assert.match(res.body, /Supplier website must be a web address/);

    res = await t.post('/inventory', {
      sku: 'ELE-1',
      name: 'USB-C Cable',
      category: 'Electronics',
      quantity: '10',
      reorder_level: '4',
      unit_cost: '$2.50',
      unit_price: '7.99',
      supplier: 'Cable Co',
      supplier_url: 'www.cableco.example',
    });
    assert.equal(res.status, 302);
    const id = idFrom(res.location);
    let item = t.model.get(id);
    assert.equal(item.unit_cost, 250);
    assert.equal(item.unit_price, 799);
    assert.equal(item.supplier_url, 'https://www.cableco.example');
    assert.equal(item.total_value, 2500);
    assert.equal(item.status, 'OK');

    // The supplier's website is remembered for the next item.
    await t.post('/inventory', { sku: 'ELE-2', name: 'HDMI Cable', supplier: 'cable co' });
    assert.equal(t.model.search('HDMI')[0].supplier_url, 'https://www.cableco.example');

    // A SKU can only be used once (any letter case).
    res = await t.post('/inventory', { sku: 'ele-1', name: 'Copy' });
    assert.equal(res.status, 400);
    assert.match(res.body, /already used by/);

    res = await t.get(`/inventory/${id}`);
    assert.equal(res.status, 200);
    assert.match(res.body, /USB-C Cable/);

    res = await t.post(`/inventory/${id}`, { sku: 'ELE-1', name: 'USB-C Cable 2m', quantity: '12', reorder_level: '4', unit_cost: '2.5' });
    assert.equal(res.status, 302);
    assert.equal(t.model.get(id).name, 'USB-C Cable 2m');

    // Receive, remove and count.
    await t.post(`/inventory/${id}/adjust`, { mode: 'add', amount: '5', note: 'PO 77' });
    assert.equal(t.model.get(id).quantity, 17);
    res = await t.post(`/inventory/${id}/adjust`, { mode: 'remove', amount: '50' });
    assert.equal(res.status, 302);
    res = await t.get(res.location);
    assert.match(res.body, /Only 17 in stock, so 50 can(&#39;|')t be removed/);
    assert.equal(t.model.get(id).quantity, 17);
    await t.post(`/inventory/${id}/adjust`, { mode: 'remove', amount: '14' });
    item = t.model.get(id);
    assert.equal(item.quantity, 3);
    assert.equal(item.status, 'Reorder');
    await t.post(`/inventory/${id}/adjust`, { mode: 'set', amount: '20' });
    assert.equal(t.model.get(id).quantity, 20);

    const kinds = t.model.movements({ itemId: id }).map((m) => m.kind);
    assert.deepEqual(kinds, ['counted', 'removed', 'received', 'edited', 'created']);
    assert.equal(t.model.movements({ itemId: id }).find((m) => m.kind === 'received').note, 'PO 77');

    res = await t.get('/inventory/activity?q=PO+77');
    assert.match(res.body, /Received/);
    res = await t.get('/inventory/overview');
    assert.equal(res.status, 200);

    // List filters and search.
    res = await t.get('/inventory?q=hdmi');
    assert.match(res.body, /HDMI Cable/);
    assert.doesNotMatch(res.body, /USB-C Cable 2m<\/span>/);
    res = await t.get('/inventory?status=reorder&sort=name&dir=desc');
    assert.match(res.body, /HDMI Cable/);

    await t.post(`/inventory/${id}/delete`);
    assert.equal(t.model.get(id), null);
    // History survives the delete.
    assert.equal(t.model.movements({ itemId: id })[0].kind, 'deleted');
    assert.equal((await t.get(`/inventory/${id}`)).status, 404);
  } finally {
    await t.close();
  }
});

test('changeStock records sales even below zero, and summary adds up', async () => {
  const t = await signedIn();
  try {
    const id = t.model.create({ sku: 'X1', name: 'Fuse', quantity: 2, reorder_level: 1, unit_cost: 0.25 });
    const { movementId, quantityAfter } = t.model.changeStock(id, -5, { kind: 'sold', note: 'Invoice INV-1001' });
    assert.ok(movementId > 0);
    assert.equal(quantityAfter, -3);
    assert.equal(t.model.get(id).quantity, -3);
    assert.equal(t.model.movements({ itemId: id })[0].kind, 'sold');

    // It can run inside a bigger transaction.
    t.app.ctx.db.transaction(() => t.model.changeStock(id, 3, { kind: 'returned' }));
    assert.equal(t.model.get(id).quantity, 0);

    const s = t.model.summary();
    assert.equal(s.items, 1);
    assert.equal(s.outOfStock, 1);
    assert.equal(s.reorder, 1);
    assert.equal(s.missingDatasheet, 1);
    assert.equal(t.model.reorderItems(10).length, 1);

    assert.throws(() => t.model.adjust(id, { mode: 'add', amount: '' }), /Enter a quantity/);
    assert.throws(() => t.model.adjust(id, { mode: 'oops', amount: 1 }), /Unknown adjustment type/);
    assert.throws(() => t.model.changeStock(9999, 1), /no longer exists/);
  } finally {
    await t.close();
  }
});

test('search API for the invoice item picker', async () => {
  const t = await signedIn();
  try {
    t.model.create({ sku: 'SCR-1', name: 'iPhone 13 Screen', quantity: 3, unit_cost: 40, unit_price: 89.5 });
    t.model.create({ sku: 'BAT-1', name: 'iPhone 13 Battery', quantity: 5, unit_cost: 12, unit_price: 39 });
    const res = await t.get('/api/inventory/search?q=iphone%20screen');
    const rows = JSON.parse(res.body);
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'name', 'quantity', 'sku', 'unit_cost', 'unit_price']);
    assert.equal(rows[0].unit_price, 8950);
    assert.equal(JSON.parse((await t.get('/api/inventory/search?q=bat-1')).body)[0].sku, 'BAT-1');
  } finally {
    await t.close();
  }
});

test('import from the sample workbook and a CSV: preview, merge and replace', async () => {
  const t = await signedIn();
  try {
    t.model.create({ sku: 'ELE-1001', name: 'Old mouse name', quantity: 1 });
    t.model.create({ sku: 'KEEP-1', name: 'Not in the file' });

    let res = await t.upload('/inventory/import', 'file', 'inventory_management.xlsx', fs.readFileSync(SAMPLE), { mode: 'merge' });
    assert.equal(res.status, 200);
    assert.match(res.body, /Check the import/);
    assert.match(res.body, /sheet “Inventory”/);
    // Nothing saved yet.
    assert.equal(t.model.summary().items, 2);
    const token = /name="token" value="([0-9a-f]+)"/.exec(res.body)[1];
    res = await t.post('/inventory/import/confirm', { token });
    assert.equal(res.location, '/inventory');
    assert.equal(t.model.summary().items, 11);
    const mouse = t.model.search('ELE-1001')[0];
    assert.equal(mouse.name, 'Wireless Mouse');
    assert.equal(mouse.quantity, 42);
    assert.equal(mouse.unit_cost, 850);
    // The same token can't be used twice.
    res = await t.post('/inventory/import/confirm', { token });
    assert.equal(res.location, '/inventory/import');

    // CSV with other column names, a bad row and a duplicate SKU.
    const csv = [
      'Part Number;Description;Qty;Cost;Vendor Website',
      'NEW-1;Soldering tips;12;3,50;vendor.example',
      'NEW-2;;1;1;',
      'NEW-1;Again;1;1;',
    ].join('\r\n');
    const summary = t.model.importRecords(
      require('../src/inventory/spreadsheet').readSpreadsheet(Buffer.from(csv), 'x.csv').records,
      { mode: 'merge', dryRun: true }
    );
    // "3,50" with a ; delimiter reads as 350 (comma is a thousands separator), like the original app.
    assert.equal(summary.added, 1);
    assert.equal(summary.skipped.length, 2);
    assert.match(summary.skipped[0].reason, /Item name is required/);
    assert.match(summary.skipped[1].reason, /Duplicate SKU "NEW-1" \(first seen on row 2\)/);
    assert.equal(t.model.summary().items, 11, 'dry run saves nothing');

    res = await t.upload('/inventory/import', 'file', 'list.csv', Buffer.from('SKU,Item Name,Quantity\nR-1,Resistor,100\n'), { mode: 'replace' });
    assert.match(res.body, /Replace removes every item first/);
    res = await t.post('/inventory/import/confirm', { token: /name="token" value="([0-9a-f]+)"/.exec(res.body)[1] });
    assert.equal(t.model.summary().items, 1);
    assert.equal(t.model.search('')[0].sku, 'R-1');

    // A file without the needed headings is explained.
    res = await t.upload('/inventory/import', 'file', 'bad.csv', Buffer.from('a,b\n1,2\n'));
    assert.equal(res.status, 400);
    assert.match(res.body, /header row with &#34;SKU&#34;|header row with "SKU"|header row with &quot;SKU&quot;/);
  } finally {
    await t.close();
  }
});

test('export to Excel and CSV round-trips', async () => {
  const t = await signedIn();
  try {
    t.model.create({
      sku: 'E-1',
      name: 'Multimeter',
      quantity: 3,
      reorder_level: 5,
      unit_cost: 20,
      unit_price: 45,
      datasheet_url: 'https://example.com/mm.pdf',
      notes: '=SUM(1,2)',
    });
    let res = await t.get('/inventory/export.xlsx');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /attachment/);
    const sheets = readXlsx(res.body);
    assert.deepEqual(sheets.map((s) => s.name), ['Inventory', 'Activity']);
    const [header, row] = sheets[0].rows;
    assert.equal(header.cells[0], 'SKU');
    assert.equal(row.cells[0], 'E-1');
    assert.equal(row.cells[5], 3);
    assert.equal(row.cells[7], 20);
    assert.equal(row.cells[9], 60);
    assert.equal(row.cells[10], 'Reorder');
    assert.equal(row.cells[13], 'https://example.com/mm.pdf');
    assert.equal(sheets[1].rows[1].cells[1], 'E-1');

    // The exported workbook imports back without changes.
    const { readSpreadsheet } = require('../src/inventory/spreadsheet');
    let s = t.model.importRecords(readSpreadsheet(res.body, 'x.xlsx').records, { dryRun: true });
    assert.equal(s.unchanged, 1);

    res = await t.get('/inventory/export.csv');
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.body, /'=SUM\(1,2\)/);
    s = t.model.importRecords(readSpreadsheet(Buffer.from(res.body), 'x.csv').records, { dryRun: true });
    assert.equal(s.unchanged, 1, 'formula-safety apostrophe is removed again on import');
  } finally {
    await t.close();
  }
});

test('attach, open and remove a datasheet file', async () => {
  const t = await signedIn();
  try {
    const id = t.model.create({ sku: 'D-1', name: 'Regulator' });
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 32)]);
    let res = await t.upload(`/inventory/${id}/datasheet`, 'file', 'LM317 "spec".pdf', pdf, {}, 'text/html');
    assert.equal(res.status, 302);
    assert.equal(t.model.get(id).datasheet_file, 'LM317 "spec".pdf');

    res = await t.get(`/inventory/${id}/datasheet`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.match(res.headers.get('content-disposition'), /^inline/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.body.equals(pdf));

    // Anything that isn't a PDF or picture downloads instead of opening.
    await t.upload(`/inventory/${id}/datasheet`, 'file', 'page.html', Buffer.from('<script>alert(1)</script>'), {}, 'text/html');
    res = await t.get(`/inventory/${id}/datasheet`);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment/);

    // Uploads without the CSRF token are refused.
    const form = new FormData();
    form.append('file', new Blob([pdf]), 'x.pdf');
    res = await t.request(`/inventory/${id}/datasheet`, { method: 'POST', body: form });
    assert.equal(res.status, 403);
    assert.equal(t.model.summary().missingDatasheet, 0);

    await t.post(`/inventory/${id}/datasheet/delete`);
    assert.equal(t.model.get(id).datasheet_file, '');
    assert.equal((await t.get(`/inventory/${id}/datasheet`)).status, 404);
  } finally {
    await t.close();
  }
});
