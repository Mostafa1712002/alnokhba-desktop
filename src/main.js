const { app, BrowserWindow, ipcMain, shell, Tray, Menu, dialog, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const Store = require('electron-store');
const { autoUpdater } = require('electron-updater');

// The shop PC (primary) is where data is entered; erp.alnokhba.top is a read-only mirror.
const DEFAULT_URL = 'http://localhost/dashboard/index';
const PARTITION = 'persist:erp';
const TYPES = ['a4', 'thermal', 'barcode'];
const store = new Store({ defaults: { printers: {}, bounds: { width: 1366, height: 800 } } });

let win, settingsWin, tray;

const webPreferences = {
  preload: path.join(__dirname, 'preload.js'),
  partition: PARTITION,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  nodeIntegrationInSubFrames: true, // runs the preload in iframes (no Node in them: sandboxed)
};

const startUrl = () => store.get('url') || DEFAULT_URL;
const sameApp = (url) => {
  try { return new URL(url).origin === new URL(startUrl()).origin; } catch { return false; }
};

function nonLocalHttpOrigin(url) {
  try {
    const { protocol, hostname, origin } = new URL(url);
    if (protocol === 'http:' && hostname !== 'localhost' && hostname !== '127.0.0.1') return origin;
  } catch { /* invalid URL */ }
  return null;
}

const insecureOrigin = nonLocalHttpOrigin(startUrl());
if (insecureOrigin) app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', insecureOrigin);

function setMediaPermissionHandlers(ses) {
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    if (permission !== 'media') return callback(true);
    const { securityOrigin, requestingUrl, mediaTypes = [] } = details;
    callback(sameApp(securityOrigin ?? requestingUrl) &&
      (mediaTypes.length === 0 || (mediaTypes.length === 1 && mediaTypes[0] === 'audio')));
  });
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (permission !== 'media') return true;
    return sameApp(requestingOrigin) && (details.mediaType === undefined || details.mediaType === 'audio');
  });
}

function guard(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (sameApp(url) || url === 'about:blank') {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences } };
    }
    if (/^(https?|mailto|tel|whatsapp):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (!sameApp(url) && /^https?:/i.test(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  contents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.control && input.shift && input.code === 'KeyP') {
      e.preventDefault(); openSettings();
    }
  });
  contents.on('did-create-window', (child) => guard(child.webContents));
}

function createMain() {
  // Hidden until the first page has painted: no empty window while the system loads.
  win = new BrowserWindow({ ...store.get('bounds'), show: false, title: 'النخبة ERP', autoHideMenuBar: true, webPreferences });
  win.once('ready-to-show', () => {
    if (store.get('maximized')) win.maximize();
    win.show();
  });
  win.on('close', () => {
    store.set('maximized', win.isMaximized());
    if (!win.isMaximized()) store.set('bounds', win.getBounds());
  });
  win.on('closed', () => { win = null; });
  guard(win.webContents);
  win.loadURL(startUrl());
}

function openSettings() {
  if (settingsWin) return settingsWin.focus();
  settingsWin = new BrowserWindow({
    width: 560, height: 560, title: 'الإعدادات', parent: win || undefined, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  settingsWin.on('closed', () => { settingsWin = null; });
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
}

ipcMain.handle('settings:get', async (e) => {
  if (e.sender !== settingsWin?.webContents) return null;
  const printers = await e.sender.getPrintersAsync();
  return { url: startUrl(), printers: store.get('printers'), list: printers.map((p) => p.name), types: TYPES };
});

ipcMain.handle('settings:save', (e, { url, printers }) => {
  if (e.sender !== settingsWin?.webContents) return false;
  // People paste a Chrome shortcut target ("C:\...\chrome.exe" "http://192.168.1.5"):
  // keep the first http(s) address in whatever was pasted.
  url = (/https?:\/\/[^\s"']+/i.exec(url || '') || [])[0];
  if (!url) return false;
  const relaunch = !sameApp(url) && nonLocalHttpOrigin(url);
  store.set('url', url);
  store.set('printers', Object.fromEntries(TYPES.map((t) => [t, printers?.[t] || ''])));
  if (relaunch) {
    app.relaunch();
    app.exit(0);
    return true;
  }
  if (win) win.loadURL(url); else createMain();
  settingsWin.close();
  return true;
});

// Silent printing ignores CSS @page and uses the driver's default paper (often A4/Letter),
// which shrank 80mm receipts to a strip of tiny text. Read the page's own @page size and
// pass it explicitly; a width with "auto" height (thermal roll) takes the content height.
const MICRONS_PER_MM = 1000;
const MICRONS_PER_PX = 25400 / 96;
async function paperFor(contents, type) {
  if (type !== 'thermal' && type !== 'barcode') return {};
  try {
    const box = await contents.executeJavaScript(`(() => {
      let size = '';
      for (const sheet of document.styleSheets) {
        let rules; try { rules = sheet.cssRules; } catch { continue; }
        for (const r of rules) if (r.type === CSSRule.PAGE_RULE && r.style.size) size = r.style.size;
      }
      // documentElement.scrollHeight is never less than the window height (a 1-item receipt
      // got a 212mm page). Measure the receipt itself, laid out at the width it prints at.
      const r = document.querySelector('.rcpt');
      let rh = null;
      if (r) {
        const keep = r.style.cssText;
        r.style.cssText += ';width:${THERMAL_PRINTABLE_MM[80]}mm;box-sizing:border-box;padding-top:0;margin:0';
        rh = r.getBoundingClientRect().height;
        r.style.cssText = keep;
      }
      return { size, h: rh ?? document.body.getBoundingClientRect().height };
    })()`);
    const mm = (v) => { const m = /^([\d.]+)mm$/.exec(v || ''); return m ? parseFloat(m[1]) : null; };
    const [w, h] = (box.size || '').trim().split(/\s+/);
    // Keep the page at the roll width (80/58mm): a narrower custom page gets stretched by the
    // driver onto the roll and loses both edges. The head only reaches ~72mm (48 of 58)
    // starting from the left, so pin the receipt into that strip (thermalFit below).
    const widthMm = mm(w) || (type === 'thermal' ? 80 : null);
    const width = widthMm ? widthMm * MICRONS_PER_MM : null;
    if (!width) return {};
    const height = mm(h) ? mm(h) * MICRONS_PER_MM : Math.ceil(box.h * MICRONS_PER_PX) + 8 * MICRONS_PER_MM; // + room for the cutter
    // Thermal: print on the driver's own paper form (POS-80 = 80x210mm), exactly like Chrome
    // does. Every custom page size tried was mis-placed or clipped by the driver; a long receipt
    // breaks into form-sized pages instead (see printJob).
    if (type === 'thermal') {
      await thermalFit(contents, widthMm);
      return { margins: { marginType: 'none' } };
    }
    return { pageSize: { width: Math.round(width), height: Math.max(Math.round(height), 50 * MICRONS_PER_MM) }, margins: { marginType: 'none' } };
  } catch {
    return {};
  }
}

// Printable strip of a thermal roll, measured from the left edge of the paper.
const THERMAL_PRINTABLE_MM = { 80: 70, 58: 46 };
// Paper form length of the POS-80 driver ("ZPrinter Paper 80 x 210mm").
const THERMAL_FORM_MM = 210;
async function thermalFit(contents, rollMm) {
  const strip = THERMAL_PRINTABLE_MM[rollMm] || rollMm - 10;
  await contents.insertCSS(`@media print {
    .rcpt { width: ${strip}mm !important; box-sizing: border-box !important; margin: 0 auto 0 0 !important; padding-top: 0 !important; }
    html, body { padding: 0 !important; }
    body { margin: 0 !important; }
  }`);
}

// Silent Chromium printing on the POS-80 drops every page after the first (the print dialog
// prints them all). So a silent receipt goes out as a PDF paginated on the driver's 80x210 form
// (the same pages the dialog sends) and SumatraPDF prints all of them as one job. SumatraPDF is
// GPLv3, shipped as its own exe by pdf-to-printer and unpacked from the asar (package.json).
// If it fails, the print dialog opens so the receipt still comes out whole.
try { // keep print.log small: one rotated copy
  const logFile = path.join(app.getPath('userData'), 'print.log');
  if (fs.statSync(logFile).size > 1024 * 1024) fs.renameSync(logFile, `${logFile}.1`);
} catch { /* no log yet */ }
const printLog = (m) => fs.appendFile(path.join(app.getPath('userData'), 'print.log'), `${new Date().toISOString()} ${m}\n`, () => {});
async function printJob(contents, opts, type) {
  if (!opts.silent || type !== 'thermal') return new Promise((r) => contents.print(opts, (ok, err) => r([ok, err])));
  const file = path.join(os.tmpdir(), `erp-receipt-${Date.now()}.pdf`);
  try {
    const sumatra = require.resolve('pdf-to-printer/dist/SumatraPDF-3.4.6-32.exe').replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
    fs.writeFileSync(file, await contents.printToPDF({
      pageSize: { width: 80 / 25.4, height: THERMAL_FORM_MM / 25.4 },
      margins: { top: 0, bottom: 0, left: 0, right: 0 }, printBackground: true,
    }));
    await new Promise((res, rej) => execFile(sumatra, ['-print-to', opts.deviceName, '-print-settings', 'noscale', '-silent', file],
      { timeout: 60000 }, (err) => (err ? rej(err) : res())));
    return [true];
  } catch (err) {
    printLog(`sumatra ${opts.deviceName}: ${err?.message || err}`);
    return printJob(contents, { ...opts, silent: false });
  } finally {
    fs.rm(file, () => {});
  }
}

// window.print() from any ERP frame lands here.
ipcMain.on('erp:print', async (e, { type, html }) => {
  const printers = store.get('printers');
  // «بدون» for a type = show the normal print dialog for it; never fall back to the A4 printer
  // (receipts came out on A4 paper).
  const deviceName = printers[TYPES.includes(type) ? type : 'a4'] || '';
  const opts = { silent: !!deviceName, deviceName, printBackground: true };
  let pageUrl = '';
  try {
    const u = new URL(e.senderFrame?.url || e.sender.getURL());
    pageUrl = u.origin + u.pathname + (u.searchParams.get('print') === '1' ? '?print=1' : '');
  } catch { /* url is only for the log */ }
  const done = (ok, err) => {
    printLog(`print type=${type} device=${deviceName || 'dialog'} silent=${opts.silent} url=${pageUrl} result=${ok ? 'ok' : `error ${err}`}`);
    if (!ok && err !== 'Print job canceled' && err !== 'cancelled') dialog.showErrorBox('تعذرت الطباعة', `${deviceName || 'الطابعة الافتراضية'}: ${err}`);
  };

  if (e.senderFrame === e.sender.mainFrame || !html) {
    Object.assign(opts, await paperFor(e.sender, type));
    return done(...(await printJob(e.sender, opts, type)));
  }

  // Iframe: print its snapshot from a hidden window in the same session (cookies intact).
  const file = path.join(os.tmpdir(), `erp-print-${Date.now()}.html`);
  fs.writeFileSync(file, html);
  const hidden = new BrowserWindow({ show: false, webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true } });
  try {
    await hidden.loadFile(file);
    await new Promise((r) => setTimeout(r, 300)); // fonts / barcode images
    Object.assign(opts, await paperFor(hidden.webContents, type));
    const [ok, err] = await printJob(hidden.webContents, opts, type);
    hidden.destroy(); fs.rm(file, () => {}); done(ok, err);
  } catch (err) {
    hidden.destroy(); fs.rm(file, () => {}); done(false, err.message);
  }
});

// Updates download in the background; installing waited for a full quit, which people rarely
// do on a till PC. Ask once the download is done and restart into it; log failures to a file.
function startUpdates() {
  const log = (m) => fs.appendFile(path.join(app.getPath('userData'), 'update.log'), `${new Date().toISOString()} ${m}\n`, () => {});
  autoUpdater.on('error', (err) => log(`error ${err?.message || err}`));
  autoUpdater.on('update-available', (i) => log(`available ${i.version}`));
  autoUpdater.on('update-downloaded', async (i) => {
    log(`downloaded ${i.version}`);
    const { response } = await dialog.showMessageBox(win || undefined, {
      type: 'info', buttons: ['تحديث الآن', 'بعدين'], defaultId: 0, cancelId: 1,
      title: 'تحديث جديد', message: `نسخة جديدة (${i.version}) جاهزة.`, detail: 'البرنامج هيقفل ويفتح تاني في ثواني.',
    });
    if (response === 0) autoUpdater.quitAndInstall(true, true);
  });
  const check = () => autoUpdater.checkForUpdates().catch((err) => log(`check ${err?.message || err}`));
  check();
  setInterval(check, 30 * 60 * 1000);
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(async () => {
  setMediaPermissionHandlers(session.defaultSession);
  setMediaPermissionHandlers(session.fromPartition(PARTITION));
  Menu.setApplicationMenu(null);
  createMain();
  if (!store.has('url')) openSettings();
  if (app.isPackaged) startUpdates();

  try {
    tray = new Tray(path.join(__dirname, '..', 'build', 'icon.png'));
    tray.setToolTip('النخبة ERP');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'فتح', click: () => (win ? win.show() : createMain()) },
      { label: 'الإعدادات (Ctrl+Shift+P)', click: openSettings },
      { label: 'إعادة تحميل', click: () => win?.reload() },
      { type: 'separator' },
      { label: 'خروج', click: () => app.quit() },
    ]));
  } catch { /* tray is a convenience; the shortcut still works */ }
});

app.on('window-all-closed', () => app.quit());
