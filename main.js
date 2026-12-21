const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, nativeImage, Menu, Notification, Tray } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');
const { isThemeSetting, resolveTheme } = require('./themes');

let mainWindow;
let tray = null;
let backendProcess;
let backendPort = 5000;
let backendRestarts = 0;
let isQuitting = false;

// Single instance lock to handle magnet protocol links on Windows/Linux
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine) => {
    if (mainWindow) {
      showWindow();
      const magnet = commandLine.find(arg => arg.startsWith('magnet:'));
      if (magnet) sendMagnetUri(magnet);
    }
  });
}

// ─── Settings ───
const PROJECT_URL = 'https://github.com/Ruzin413/RawTorrentDesktop';

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeSettings(settings) {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch (err) {
    console.error('Could not save settings:', err);
  }
}

// 1px shorter than the toolbar, so the toolbar's border stays visible under the window buttons
const TITLEBAR_HEIGHT = 55;

function themeSetting() {
  const { theme } = readSettings();
  return isThemeSetting(theme) ? theme : 'light';
}

function currentTheme() {
  return resolveTheme(themeSetting(), nativeTheme.shouldUseDarkColors);
}

// Native parts (menus, dialogs, scrollbars) only know light and dark
function applyNativeTheme() {
  const setting = themeSetting();
  nativeTheme.themeSource = setting === 'system' ? 'system' : (currentTheme().dark ? 'dark' : 'light');
}

function updateWindowTheme() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { id, colors } = currentTheme();
  mainWindow.setBackgroundColor(colors.bg);
  if (process.platform !== 'linux') {
    mainWindow.setTitleBarOverlay({ color: colors.bg, symbolColor: colors.text2, height: TITLEBAR_HEIGHT });
  }
  mainWindow.webContents.send('theme-changed', id);
}

nativeTheme.on('updated', updateWindowTheme);

// ─── Run in background ───
// With this on, closing the window only hides it; downloads and seeding go on until Quit in the tray menu.
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTray() {
  const enabled = Boolean(readSettings().background);
  if (!enabled && tray) {
    tray.destroy();
    tray = null;
  }
  if (!enabled || tray) return;

  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'build/icons/16x16.png'));
    icon.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(path.join(__dirname, 'build/icons/32x32.png')) });
    tray = new Tray(icon);
    tray.setToolTip('RawTorrent');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open RawTorrent', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() }
    ]));
    tray.on('click', showWindow);
  } catch (err) {
    // Some Linux desktops have no tray; starting RawTorrent again brings the window back there
    console.error('Could not create the tray icon:', err);
  }
}

function hideToBackground() {
  mainWindow.hide();
  const settings = readSettings();
  if (settings.backgroundNoticeShown) return;
  writeSettings({ ...settings, backgroundNoticeShown: true });
  const title = 'RawTorrent is still running';
  const text = 'Downloads and seeding continue. To stop, right-click the RawTorrent icon next to the clock and choose Quit.';
  if (process.platform === 'win32') tray?.displayBalloon({ title, content: text });
  else if (Notification.isSupported()) new Notification({ title, body: text }).show();
}

function createWindow() {
  const { colors } = currentTheme();
  // Linux window managers don't render the titlebar overlay controls, so keep the native frame there
  const titleBarOptions = process.platform === 'linux' ? {} : {
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: colors.bg,
      symbolColor: colors.text2,
      height: TITLEBAR_HEIGHT
    }
  };

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 860,
    minHeight: 540,
    title: 'RawTorrent',
    icon: path.join(__dirname, 'build/installer/icon.png'),
    backgroundColor: colors.bg,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false
    },
    ...titleBarOptions
  });

  mainWindow.on('close', (event) => {
    if (isQuitting || !readSettings().background) return;
    event.preventDefault();
    hideToBackground();
  });

  loadApp();
}

// The renderer reads the backend port, default download dir and theme from the query string
function loadApp() {
  mainWindow.loadFile('index.html', {
    query: { port: String(backendPort), downloadsDir: app.getPath('downloads'), theme: currentTheme().id }
  });
}

// Ask the OS for a free localhost port so a busy 5000 (or a stale backend) can't break the UI
function findFreePort(preferred) {
  const tryPort = (port) => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const { port: freePort } = server.address();
      server.close(() => resolve(freePort));
    });
  });
  return tryPort(preferred).catch(() => tryPort(0)).catch(() => preferred);
}

function startBackend() {
  const isDev = !app.isPackaged;
  let command = 'dotnet';
  let args = ['run', '--project', 'RawTorrent/TorServices/TorServices/TorServices.csproj'];

  if (!isDev) {
    const executableName = process.platform === 'win32' ? 'TorServices.exe' : 'TorServices';
    command = path.join(process.resourcesPath, 'backend', executableName);
    args = [];
  }

  const backendDir = isDev ? __dirname : path.join(process.resourcesPath, 'backend');

  if (!isDev && !fs.existsSync(command)) {
    console.error(`Backend executable not found at: ${command}`);
    dialog.showErrorBox('Backend Error', `The backend executable was not found at:\n${command}`);
    return;
  }

  if (!isDev && process.platform !== 'win32') {
    try {
      fs.accessSync(command, fs.constants.X_OK);
    } catch {
      try {
        fs.chmodSync(command, 0o755);
      } catch (err) {
        dialog.showErrorBox('Backend Error', `The backend is not executable and could not be fixed:\n${command}\n\n${err.message}`);
        return;
      }
    }
  }

  console.log(`Starting backend from ${backendDir}: ${command} ${args.join(' ')} (port ${backendPort})`);

  // Backend output goes to <logs>/backend.log, since the install dir is read-only on Linux
  let logStream = null;
  try {
    const logDir = app.getPath('logs');
    fs.mkdirSync(logDir, { recursive: true });
    logStream = fs.createWriteStream(path.join(logDir, 'backend.log'), { flags: 'a' });
  } catch (err) {
    console.error('Could not open backend log:', err);
  }

  backendProcess = spawn(command, args, {
    cwd: backendDir,
    stdio: ['ignore', logStream ? 'pipe' : 'ignore', logStream ? 'pipe' : 'ignore'],
    env: {
      ...process.env,
      ASPNETCORE_URLS: `http://127.0.0.1:${backendPort}`,
      RAWTORRENT_PORT: String(backendPort),
      RAWTORRENT_PARENT_PID: String(process.pid),
      RAWTORRENT_BUFFERBLOAT: readSettings().bufferbloat ? '1' : '0',
      RAWTORRENT_SEEDING: readSettings().seeding ? '1' : '0'
    },
    windowsHide: true
  });

  if (logStream) {
    backendProcess.stdout.pipe(logStream);
    backendProcess.stderr.pipe(logStream);
  }

  let spawnFailed = false;
  backendProcess.on('error', (err) => {
    spawnFailed = true;
    console.error('Failed to start backend:', err);
    dialog.showErrorBox('Backend Failed', `Failed to start backend process:\n${err.message}`);
  });

  backendProcess.on('close', async (code) => {
    console.log(`Backend process exited with code ${code}`);
    // An unexpected exit (e.g. the port was taken in the meantime) gets a fresh port and the UI follows it
    if (isQuitting || spawnFailed || backendRestarts >= 3) return;
    backendRestarts++;
    backendPort = await findFreePort(0);
    startBackend();
    if (mainWindow && !mainWindow.isDestroyed()) loadApp();
  });
}

function sendMagnetUri(uri) {
  if (mainWindow) {
    showWindow();
    mainWindow.webContents.send('magnet-uri', { uri, defaultDir: app.getPath('downloads') });
  }
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (url.startsWith('magnet:')) sendMagnetUri(url);
});

app.whenReady().then(async () => {
  // A second instance only forwards its magnet link to the first one; it must not start a backend
  if (!gotTheLock) return;
  app.setName('RawTorrent');
  if (app.isPackaged) app.setAsDefaultProtocolClient('magnet');
  applyNativeTheme();
  backendPort = await findFreePort(5000);
  startBackend();
  createWindow();
  updateTray();

  const magnetUri = process.argv.find(arg => arg.startsWith('magnet:'));
  if (magnetUri) {
    mainWindow.webContents.once('did-finish-load', () => {
      sendMagnetUri(magnetUri);
    });
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// IPC Handlers for Native Dialogs
ipcMain.handle('open-file-dialog', async (event, options) => {
  const result = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), {
    properties: ['openFile'],
    filters: [{ name: 'Torrent Files', extensions: ['torrent'] }, { name: 'All Files', extensions: ['*'] }]
  });
  return result.filePaths[0];
});

ipcMain.handle('open-directory-dialog', async (event, options) => {
  const result = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), {
    properties: ['openDirectory']
  });
  return result.filePaths[0];
});

ipcMain.handle('get-settings', () => ({
  theme: themeSetting(),
  bufferbloat: Boolean(readSettings().bufferbloat),
  seeding: Boolean(readSettings().seeding),
  background: Boolean(readSettings().background),
  version: app.getVersion()
}));

ipcMain.handle('set-theme', (event, theme) => {
  if (!isThemeSetting(theme)) return;
  writeSettings({ ...readSettings(), theme });
  applyNativeTheme();
  updateWindowTheme();
});

// Remembers the choice; the renderer switches the running backend, startBackend() covers the next start
ipcMain.handle('set-option', (event, name, enabled) => {
  if (!['seeding', 'bufferbloat', 'background'].includes(name)) return;
  writeSettings({ ...readSettings(), [name]: Boolean(enabled) });
  if (name === 'background') updateTray();
});

ipcMain.handle('open-project-page', () => shell.openExternal(PROJECT_URL));

// Shows the downloaded file or folder selected in the platform file manager, or just opens the
// download folder if it isn't there (yet). Returns an error string or '' on success.
ipcMain.handle('open-folder', async (event, folderPath, itemPath) => {
  if (itemPath && fs.existsSync(itemPath)) {
    shell.showItemInFolder(path.normalize(itemPath));
    return '';
  }
  if (!folderPath) return 'No path';
  return shell.openPath(folderPath);
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  isQuitting = true;
  if (backendProcess) {
    if (process.platform === 'win32') {
      const { exec } = require('child_process');
      // On Windows, we need to kill the process tree to ensure the backend stops
      exec(`taskkill /pid ${backendProcess.pid} /f /t`);
    } else {
      // On Linux/Mac, SIGTERM usually suffices, or we can use process.kill
      backendProcess.kill('SIGTERM');
    }
  }
});
