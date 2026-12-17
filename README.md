# Office Manager

One app for running a small repair shop or office. It brings three earlier
programs together:

| Earlier app                     | Now in Office Manager                                  |
| ------------------------------- | ------------------------------------------------------ |
| **RDS Electronics CRM**         | Repair jobs, customers, invoices, payments, PDF/email  |
| **Inventory Manager**           | Inventory: stock items, movements, suppliers, sheets   |
| **Ledgerly** (Income & Expense) | Money: income, expenses, recurring bills, reports, bank imports |

Everything lives in one database, so the parts work together:

- **Invoices take parts from stock.** On an invoice, start typing a part name
  or SKU and pick the item from Inventory. When the invoice is sent (or paid)
  the quantity comes off the shelf; edit, void or delete the invoice and the
  stock is put back.
- **Payments become income.** Every payment recorded on an invoice appears in
  Money as income for that customer, in the category you choose in Settings.
- **Buying stock becomes an expense.** Inventory → item → *Receive stock* can
  record the cost under *Cost of Goods / Inventory*.
- **One dashboard** shows open jobs, unpaid invoices, this month's income and
  expenses, a six-month chart, low stock and upcoming bills.

It comes in two forms that run the same code:

- **Online version**: a web app you host once and open from any browser,
  phone or tablet.
- **Windows app**: an installer that runs everything on one PC with no
  server, no internet and no password prompt.

## What's in each part

**Repairs & sales**: customers, repair jobs with a status board
(Received → Diagnosing → Waiting for Parts → Repairing → Ready → Picked Up),
dated notes, invoices with parts/labor lines, discount and tax, PDF with your
logo, email to the customer, payments and statuses (Draft, Sent, Overdue, Paid).

**Inventory**: items with SKU, category, location, supplier, quantity,
reorder level, cost and price; quick add/remove/set stock with a reason; a full
activity log; low-stock and out-of-stock filters; overview by category and a
reorder list grouped by supplier; datasheets (PDF or picture) attached to each
item; import from Excel/CSV with a preview, and export to Excel (with live
formulas) or CSV.

**Money**: income and expense transactions with categories (icons and
monthly budgets), vendor, payment method, notes and receipts; recurring
bills and income that record themselves when due; monthly, yearly and
year-over-year reports with Excel export; bank statement import (OFX, QFX,
QIF, CSV) with duplicate detection and rules that pick the category for you.

**Settings**: business details and logo, invoice numbering and tax, email,
light/dark appearance, inventory defaults, which categories invoice payments
and stock purchases go to, backups and restore, and bringing in data from the
three earlier apps.

## Windows app

### Getting the installer

Every push to GitHub builds the Windows app (see `.github/workflows/build.yml`):

1. Open the repository on GitHub → **Actions** → the latest **Build** run.
2. Download the **OfficeManager-Windows** artifact. It holds
   `OfficeManager-Setup-<version>.exe` (installer) and a portable `.zip`.

To publish a proper download page, push a version tag; the workflow attaches
both files to a GitHub Release:

```bash
git tag v1.0.0
```

```bash
git push origin v1.0.0
```

Making the release on GitHub's **Releases → Draft a new release** page with a
new `v…` tag works too: the build adds the files to that release about five
minutes later.

The installer is not code-signed, so Windows SmartScreen may say it is from
an unknown publisher: choose **More info → Run anyway**. (Add a signing
certificate to electron-builder if you want that warning gone.)

### Where the Windows app keeps your data

- Data: `%APPDATA%\Office Manager\office.db`
- Automatic daily backups: `%APPDATA%\Office Manager\Backups` (Settings →
  Backup → *Open data folder*). The newest 10 are kept; change this in Settings.
- To keep the data elsewhere (for example a synced folder), start the app with
  `--db "D:\Office\office.db"`.

The Windows app signs you in automatically and only listens on this PC, so
nobody else on the network can reach it. If several computers need the same
data, use the online version instead.

### Building it yourself

On Windows with Node.js 22.13 or newer:

```bash
npm install
```

```bash
npm run dist:win
```

The installer and zip are written to `dist/`. `npm run desktop` runs the app
without packaging it.

## Online version

The online version is the same app run as a web server. It needs somewhere to
run with a disk that is kept between restarts.

### Option 1: Render (easiest)

The repository includes `render.yaml`. In Render, choose **New → Blueprint**,
pick this repository, and it creates a web service from the `Dockerfile` with
a 1 GB disk mounted at `/data`. Open the address Render gives you and choose
the shop password. (Render's persistent disks need a paid instance.)

### Option 2: any server with Docker

```bash
docker build -t office-manager .
```

```bash
docker run -d --name office-manager -p 3000:3000 -v office-data:/data --restart unless-stopped office-manager
```

Put it behind HTTPS (Caddy, nginx, or your hosting platform) and set
`TRUST_PROXY=1` and `COOKIE_SECURE=1` so sign-in cookies are only sent over
HTTPS. Choose a long password.

### Option 3: plain Node.js

```bash
npm install --omit=dev
```

```bash
npm start
```

Then open <http://localhost:3000>. Other devices on the same network can use
`http://<this-computer's-IP-address>:3000`.

### Options

| Variable        | Default          | What it does                                                       |
| --------------- | ---------------- | ------------------------------------------------------------------ |
| `PORT`          | `3000`           | Port the app listens on.                                           |
| `HOST`          | `0.0.0.0`        | Use `127.0.0.1` to allow this computer only.                       |
| `DATABASE_FILE` | `data/office.db` | Where the data file lives (the Docker image uses `/data/office.db`). |
| `TRUST_PROXY`   | off              | Set to `1` behind a reverse proxy or hosting platform.             |
| `COOKIE_SECURE` | off              | Set to `1` when the site is served over HTTPS.                     |

## Bringing your data over

Settings → **Bring in data**:

- **RDS Electronics CRM**: choose its `rds.db` (or a backup of it). It
  replaces this app's data with the CRM's customers, jobs and invoices, and
  upgrades it; a safety copy is kept first. Do this first, on a fresh install.
- **Inventory Manager**: choose its `inventory.db` (normally in
  `%APPDATA%\InventoryManager` or your shared folder). Items whose SKU is
  already here are skipped; movements, suppliers and attached datasheets come
  across. You can also import its Excel export from Inventory → Import.
- **Ledgerly**: in Ledgerly use *File → Back Up…* and choose the `.json` file
  it saves. Categories are matched by name, and transactions already here are
  not added twice.

## Backups

- **Download a backup**: Settings → Backup → *Download backup* gives you one
  `.db` file with everything (including receipts and datasheets). Keep it
  somewhere safe; it is private.
- **Restore**: Settings → Backup → *Restore from a backup file*. A copy of the current
  data is saved to the Backups folder first. Restoring keeps your current
  password.
- **Automatic backups** run once a day when the database is on disk.

## Emailing invoices

Invoices are sent through your own email account. In Settings → Email, enter the
SMTP details from your email provider, then press *Send a test email*. For
Gmail: server `smtp.gmail.com`, port `465`, your Gmail address, and an
*app password* from your Google account.

## Forgot the password? (online version)

Stop the app, then run:

```bash
npm run reset-password
```

Start it again and it asks for a new password. No data is lost. (With Docker:
`docker exec office-manager node scripts/reset-password.js`, then restart the
container.)

## Try it with sample data

On an empty database this adds made-up customers, jobs, invoices, stock items,
income, expenses and recurring bills:

```bash
npm run seed
```

## For developers

- Node.js 22.13+ and Express 5, server-rendered EJS pages, plain browser
  JavaScript in `public/js`. No build step for the web app.
- SQLite through Node's built-in `node:sqlite`; schema and migrations are in
  `src/db.js`. Money is stored as whole cents.
- The Windows app (`desktop/main.js`) is Electron: it starts the same Express
  app on a random local port and opens it in a window. electron-builder packages
  it (settings in `package.json` → `build`).
- Excel files are read and written by `src/xlsx.js` (no external spreadsheet
  library); PDFs by PDFKit; email by Nodemailer.

```
server.js              starts the web server
desktop/main.js        Windows app (Electron)
src/app.js             app setup: security headers, sessions, CSRF, routes
src/routes/            dashboard, customers, jobs, invoices, settings, backup
src/invoice-model.js   invoice numbers, totals, payments and statuses
src/inventory/         inventory model, routes, spreadsheet import/export
src/ledger/            money model, routes, recurring rules, reports, bank import
src/links.js           invoices ↔ stock ↔ income/expenses
src/backup.js          backups, restore, imports from the earlier apps
views/                 page templates
public/                stylesheets, browser scripts, icons
scripts/               demo data and password reset
test/                  automated tests
```

```bash
npm test
```

The bundled Inter font (`assets/fonts`) is used in PDFs and is licensed under
the SIL Open Font License; see `assets/fonts/OFL.txt`.
