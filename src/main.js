const { clipboard, app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

if (process.env.LOCALSHARE_DATA_DIR) app.setPath('userData', process.env.LOCALSHARE_DATA_DIR);
const multi = Boolean(process.env.LOCALSHARE_DATA_DIR); // test mode: allow several copies
if (!multi && !app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const { LocalShareNode } = require('./core/node');

const hiddenStart = process.argv.includes('--hidden');
const isLinux = process.platform === 'linux';
let win = null;
let tray = null;
let node = null;
let quitting = false;
let settings;
let history = [];

const file = (n) => path.join(app.getPath('userData'), n);
const readJson = (n, fallback) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return fallback; } };
const writeJson = (n, v) => { try { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.writeFileSync(file(n), JSON.stringify(v, null, 2)); } catch { /* disk full etc. */ } };

function loadSettings() {
  const s = readJson('settings.json', {});
  settings = {
    id: s.id || crypto.randomBytes(8).toString('hex'),
    name: s.name || '',
    saveDir: s.saveDir || path.join(app.getPath('downloads'), 'LocalShare'),
    autoAccept: Boolean(s.autoAccept),
    openAtLogin: s.openAtLogin !== false,
  };
  history = readJson('history.json', []);
  writeJson('settings.json', settings);
}

function applyLogin() {
  if (isLinux || !app.isPackaged) return;
  try { app.setLoginItemSettings({ openAtLogin: settings.openAtLogin, args: ['--hidden'] }); } catch { /* unsupported */ }
}

const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };

function createWindow() {
  win = new BrowserWindow({
    width: 980, height: 700, minWidth: 720, minHeight: 520, show: false,
    title: 'LocalShare', backgroundColor: '#F4F5FA', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!hiddenStart && !process.env.LOCALSHARE_SCREENSHOT) win.show(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (quitting || isLinux) return;
    e.preventDefault();
    win.hide();
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png')).resize({ width: 18, height: 18 });
  tray = new Tray(img);
  tray.setToolTip('LocalShare');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open LocalShare', click: showWindow },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

function recordHistory(t) {
  if (t.status === 'prompt') return;
  history = [{ ...t, firstPath: t.firstPath || null }, ...history.filter((h) => h.id !== t.id)].slice(0, 200);
  writeJson('history.json', history);
}

async function startNode() {
  node = new LocalShareNode({
    id: settings.id,
    getName: () => settings.name || os.hostname(),
    platform: process.platform,
    getSaveDir: () => settings.saveDir,
    getAutoAccept: () => settings.autoAccept,
  });
  node.on('peers', (p) => send('peers', p));
  node.on('transfer', (t) => send('transfer', t));
  node.on('finished', (t) => {
    recordHistory(t);
    if (t.direction === 'recv' && t.status === 'done' && (!win || !win.isVisible() || !win.isFocused()) && Notification.isSupported()) {
      new Notification({ title: 'Received from ' + t.peerName, body: `${t.count} file${t.count === 1 ? '' : 's'} saved`, silent: false }).show();
    }
  });
  node.on('incoming', (req) => {
    if (!win || !win.isVisible()) showWindow();
    send('incoming', req);
  });
  node.on('text-received', ({ fromName, text }) => {
    clipboard.writeText(text);
    send('toast', `${fromName}'s text is on your clipboard. Paste it anywhere.`);
  });
  node.on('incoming-cancelled', (id) => send('incoming-cancelled', id));
  await node.start();
}

function snapshot() {
  return {
    settings: { name: settings.name, saveDir: settings.saveDir, autoAccept: settings.autoAccept, openAtLogin: settings.openAtLogin },
    firstRun: !settings.name,
    hostname: os.hostname(),
    platform: process.platform,
    peers: node ? node.peers() : [],
    history,
    canLogin: !isLinux,
  };
}

function wireIpc() {
  ipcMain.handle('state', () => snapshot());
  ipcMain.handle('settings:set', (_e, patch) => {
    if (typeof patch.name === 'string') settings.name = patch.name.trim().slice(0, 40);
    if (typeof patch.autoAccept === 'boolean') settings.autoAccept = patch.autoAccept;
    if (typeof patch.openAtLogin === 'boolean') settings.openAtLogin = patch.openAtLogin;
    if (typeof patch.saveDir === 'string' && patch.saveDir) settings.saveDir = patch.saveDir;
    writeJson('settings.json', settings);
    applyLogin();
    node.announceNow();
    return snapshot();
  });
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.saveDir });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick', async (_e, kind) => {
    const props = kind === 'folder' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'];
    const r = await dialog.showOpenDialog(win, { properties: props });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('send', async (_e, peerId, paths) => {
    try { return { ok: true, id: await node.sendFiles(peerId, (paths || []).filter((p) => typeof p === 'string')) }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('send-clipboard', async (_e, peerId) => {
    try {
      const text = clipboard.readText();
      if (text && text.trim()) return { ok: true, id: await node.sendText(peerId, text) };
      const img = clipboard.readImage();
      if (!img.isEmpty()) {
        const dir = path.join(os.tmpdir(), 'LocalShare');
        fs.mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const p = path.join(dir, `clipboard-${stamp}.png`);
        fs.writeFileSync(p, img.toPNG());
        return { ok: true, id: await node.sendFiles(peerId, [p]) };
      }
      return { ok: false, error: 'Your clipboard is empty. Copy some text or an image first.' };
    } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.on('respond', (_e, id, accept) => node.respond(id, accept));
  ipcMain.on('cancel', (_e, id) => node.cancel(id));
  ipcMain.on('reveal', (_e, p) => {
    if (typeof p !== 'string') return;
    if (fs.existsSync(p)) shell.showItemInFolder(p); else { const d = path.dirname(p); if (fs.existsSync(d)) shell.openPath(d); }
  });
  ipcMain.on('open-folder', (_e, p) => { if (typeof p === 'string') { fs.mkdirSync(p, { recursive: true }); shell.openPath(p); } });
  ipcMain.on('clear-history', () => { history = []; writeJson('history.json', history); });
}

async function screenshotAndQuit() {
  const out = process.env.LOCALSHARE_SCREENSHOT;
  await new Promise((r) => setTimeout(r, Number(process.env.LOCALSHARE_SHOT_DELAY || 2500)));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(out, img.toPNG());
  quitting = true;
  app.quit();
}

if (!multi) app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { if (isLinux || quitting) app.quit(); });
app.on('activate', showWindow);

app.whenReady().then(async () => {
  loadSettings();
  applyLogin();
  wireIpc();
  await startNode();
  createWindow();
  if (!isLinux && !process.env.LOCALSHARE_SCREENSHOT) createTray();
  if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  else Menu.setApplicationMenu(null);
  if (process.env.LOCALSHARE_SCREENSHOT) win.webContents.once('did-finish-load', screenshotAndQuit);
});

app.on('will-quit', () => { try { node && node.stop(); } catch { /* closing */ } });
