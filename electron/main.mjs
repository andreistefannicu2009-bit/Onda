import path from 'node:path';
import { app, BrowserWindow, Menu, nativeTheme, shell } from 'electron';
import { startOndaServer } from '../server/createOndaServer.mjs';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('com.onda.audioplayer');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

let mainWindow = null;
let serverHandle = null;

async function createWindow() {
  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);

  const appPath = app.getAppPath();
  serverHandle = await startOndaServer({
    distDir: path.join(appPath, 'dist'),
    dataDir: app.getPath('userData'),
    host: '127.0.0.1',
    preferredPort: 4179,
    allowFallbackPort: true,
  });

  mainWindow = new BrowserWindow({
    title: 'Onda — Lossless Audio Player',
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#14171d',
    icon: path.join(appPath, 'build', 'icon.ico'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(serverHandle.url);
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(() => {
  void createWindow().catch((err) => {
    console.error('Failed to launch Onda:', err);
    app.quit();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

let shuttingDown = false;
app.on('before-quit', (event) => {
  if (serverHandle && !shuttingDown) {
    event.preventDefault();
    shuttingDown = true;
    const handle = serverHandle;
    serverHandle = null;
    void handle.close().finally(() => {
      app.quit();
    });
  }
});
