'use strict';

// Office Manager for Windows.
//
// The Windows app is the same program as the online version: it starts the
// web server inside the app, reachable only from this computer
// (127.0.0.1, a random free port), and shows it in the app's own window.
// The window signs itself in with a secret made fresh at every start, so
// there is no password to type on the desktop.
//
// Data lives in %APPDATA%\Office Manager\office.db, with daily copies in
// %APPDATA%\Office Manager\Backups. Start with --db "D:\path\office.db" to
// use another file (for example on a USB stick).

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { app, BrowserWindow, Menu, shell, dialog, nativeTheme } = require('electron');

const APP_NAME = 'Office Manager';
app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('com.rdscorp.officemanager');

// One copy at a time: a second start just brings the open window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

let mainWindow = null;
let server = null;
let webApp = null;
let baseUrl = '';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const dataDir = app.getPath('userData');
const dbFile = path.resolve(argValue('--db') || path.join(dataDir, 'office.db'));
const stateFile = path.join(dataDir, 'window.json');

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (Number.isFinite(s.width) && Number.isFinite(s.height)) return s;
  } catch {
    /* first run */
  }
  return { width: 1320, height: 860 };
}

function saveWindowState() {
  if (!mainWindow) return;
  try {
    const bounds = mainWindow.getNormalBounds();
    fs.writeFileSync(stateFile, JSON.stringify({ ...bounds, maximized: mainWindow.isMaximized() }));
  } catch {
    /* not important */
  }
}

function startServer() {
  // Quiet the "SQLite is experimental" notice; the built-in SQLite is stable for our use.
  process.removeAllListeners('warning');
  const { createApp } = require('../src/app');
  const token = crypto.randomBytes(32).toString('hex');
  webApp = createApp({ dbFile, desktopToken: token, openPath: (p) => shell.openPath(p) });
  return new Promise((resolve, reject) => {
    server = webApp.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve(`${baseUrl}/desktop-sign-in?token=${token}`);
    });
    server.on('error', reject);
  });
}

function isOurs(url) {
  return typeof url === 'string' && url.startsWith(baseUrl + '/');
}

function go(pathname) {
  if (mainWindow) mainWindow.loadURL(baseUrl + pathname);
}

function buildMenu() {
  const template = [
    {
      label: '&File',
      submenu: [
        { label: 'New repair &job', accelerator: 'CmdOrCtrl+J', click: () => go('/jobs/new') },
        { label: 'New &customer', click: () => go('/customers/new') },
        { label: 'New inventory &item', accelerator: 'CmdOrCtrl+I', click: () => go('/inventory/new') },
        { label: 'New i&ncome', click: () => go('/money/new?type=income') },
        { label: 'New &expense', accelerator: 'CmdOrCtrl+E', click: () => go('/money/new?type=expense') },
        { type: 'separator' },
        { label: '&Back up now…', accelerator: 'CmdOrCtrl+B', click: () => go('/settings/backup') },
        { label: '&Restore or import…', click: () => go('/settings#backup') },
        { label: '&Settings', accelerator: 'CmdOrCtrl+,', click: () => go('/settings') },
        { type: 'separator' },
        { label: '&Print…', accelerator: 'CmdOrCtrl+P', click: () => mainWindow && mainWindow.webContents.print() },
        { type: 'separator' },
        { role: 'quit', label: 'E&xit' },
      ],
    },
    { label: '&Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    {
      label: '&Go',
      submenu: [
        { label: '&Dashboard', accelerator: 'CmdOrCtrl+1', click: () => go('/') },
        { label: '&Jobs', accelerator: 'CmdOrCtrl+2', click: () => go('/jobs') },
        { label: '&Customers', accelerator: 'CmdOrCtrl+3', click: () => go('/customers') },
        { label: 'In&voices', accelerator: 'CmdOrCtrl+4', click: () => go('/invoices') },
        { label: '&Inventory', accelerator: 'CmdOrCtrl+5', click: () => go('/inventory') },
        { label: '&Income && expenses', accelerator: 'CmdOrCtrl+6', click: () => go('/money') },
        { label: '&Reports', accelerator: 'CmdOrCtrl+7', click: () => go('/money/reports') },
        { type: 'separator' },
        { label: 'Back', accelerator: 'Alt+Left', click: () => mainWindow && mainWindow.webContents.navigationHistory.goBack() },
        { label: 'Forward', accelerator: 'Alt+Right', click: () => mainWindow && mainWindow.webContents.navigationHistory.goForward() },
      ],
    },
    {
      label: '&View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: 'Open &data folder', click: () => shell.openPath(path.dirname(dbFile)) },
        {
          label: '&About Office Manager',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About Office Manager',
              message: `Office Manager ${app.getVersion()}`,
              detail:
                'Repair jobs, customers, invoices, inventory, and income & expenses in one app.\n\n' +
                `Your data: ${dbFile}`,
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  let signInUrl;
  try {
    signInUrl = await startServer();
  } catch (err) {
    dialog.showErrorBox(
      'Office Manager could not start',
      `${err && err.message ? err.message : err}\n\nData file: ${dbFile}`
    );
    app.quit();
    return;
  }

  const state = loadWindowState();
  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 760,
    minHeight: 520,
    title: APP_NAME,
    icon: path.join(__dirname, '..', 'public', 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1623' : '#f4f5f8',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true, // the built-in PDF viewer for invoices and datasheets
      spellcheck: true,
    },
  });
  if (state.maximized) mainWindow.maximize();
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', saveWindowState);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Web links (supplier websites, datasheets) open in the normal web browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isOurs(url)) return { action: 'allow' };
    if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isOurs(url)) return;
    event.preventDefault();
    if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
  });

  // Ask where to save exports and backups, like any Windows program.
  mainWindow.webContents.session.on('will-download', (event, item) => {
    item.setSaveDialogOptions({ title: 'Save', defaultPath: path.join(app.getPath('documents'), item.getFilename()) });
  });

  buildMenu();
  mainWindow.loadURL(signInUrl);
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => app.quit());

app.on('before-quit', () => {
  saveWindowState();
  try {
    if (server) server.close();
    if (webApp) webApp.close();
  } catch {
    /* closing anyway */
  }
});
