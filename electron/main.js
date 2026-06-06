const { app, BrowserWindow, dialog } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_NAME = 'Universal Video Downloader';
const EXTERNAL_APP_URL = typeof process.env.APP_URL === 'string' && process.env.APP_URL.trim().length > 0
  ? process.env.APP_URL.trim()
  : null;
const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const WINDOW_BG = '#0f172a';
const LOAD_RETRY_DELAYS_MS = [250, 750, 1500, 2500, 4000];
const PERSISTENT_DATA_PATH = process.env.APP_PERSISTENT_DATA_DIR ||
  path.join(app.getPath('appData'), 'universal-video-downloader');
const USER_DATA_PATH = process.env.APP_USER_DATA_DIR ||
  path.join(os.tmpdir(), 'universal-video-downloader-user-data', String(process.pid));
const SESSION_DATA_PATH = process.env.APP_SESSION_DATA_DIR ||
  path.join(USER_DATA_PATH, 'session');

fs.mkdirSync(PERSISTENT_DATA_PATH, { recursive: true });
fs.mkdirSync(USER_DATA_PATH, { recursive: true });
fs.mkdirSync(SESSION_DATA_PATH, { recursive: true });
app.setPath('userData', USER_DATA_PATH);
app.setPath('sessionData', SESSION_DATA_PATH);
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('disable-http-cache');

let embeddedServer = null;
let currentAppUrl = EXTERNAL_APP_URL;
let mainWindow = null;

app.disableHardwareAcceleration();

function createErrorHtml(title, details) {
  const safeTitle = escapeHtml(title || 'Application failed to load');
  const safeDetails = escapeHtml(details || 'Unknown startup error');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeTitle}</title>
    <style>
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: linear-gradient(180deg, #0f172a, #111827);
        color: #e5e7eb;
      }
      main {
        max-width: 780px;
        margin: 48px auto;
        padding: 24px;
      }
      .card {
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 18px;
        background: rgba(15, 23, 42, 0.86);
        padding: 24px;
        box-shadow: 0 24px 48px rgba(15, 23, 42, 0.35);
      }
      h1 {
        margin: 0 0 12px;
        font-size: 32px;
      }
      p {
        color: #cbd5e1;
        line-height: 1.55;
      }
      pre {
        margin: 18px 0 0;
        padding: 16px;
        border-radius: 12px;
        background: #020617;
        color: #f8fafc;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
    </style>
  </head>
  <body>
    <main>
      <section class="card">
        <h1>${safeTitle}</h1>
        <p>The Electron shell started, but the app content did not load correctly.</p>
        <p>Restart the app once. If it still fails, send the details below.</p>
        <pre>${safeDetails}</pre>
      </section>
    </main>
  </body>
</html>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showStartupError(win, title, details) {
  const html = createErrorHtml(title, details);
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  console.error(`${title}: ${details}`);

  if (win && !win.isDestroyed()) {
    win.loadURL(dataUrl).catch((error) => {
      console.error('Failed to load startup error page:', error);
      dialog.showErrorBox(title, details);
    });
    if (!win.isVisible()) win.show();
    return;
  }

  dialog.showErrorBox(title, details);
}

function isAppUrl(url) {
  if (!url || !currentAppUrl) return false;
  try {
    const parsed = new URL(url);
    const current = new URL(currentAppUrl);
    return parsed.origin === current.origin;
  } catch {
    return false;
  }
}

function scheduleAppReload(win, reason) {
  if (!win || win.isDestroyed() || !currentAppUrl) return false;

  win.__appLoadRetryCount = Number(win.__appLoadRetryCount || 0);
  if (win.__appLoadRetryCount >= LOAD_RETRY_DELAYS_MS.length) return false;

  const delay = LOAD_RETRY_DELAYS_MS[win.__appLoadRetryCount];
  win.__appLoadRetryCount += 1;
  console.warn(`Retrying app load in ${delay}ms: ${reason}`);

  setTimeout(() => {
    if (!win.isDestroyed()) loadAppUrl(win, currentAppUrl);
  }, delay);

  return true;
}

function loadAppUrl(win, appUrl) {
  return win.loadURL(appUrl).catch((error) => {
    const details = error.message || String(error);
    if (scheduleAppReload(win, details)) return;
    showStartupError(win, 'App content failed to load', details);
  });
}

function attachWindowDiagnostics(win) {
  win.webContents.on('did-finish-load', () => {
    console.log(`Renderer loaded: ${win.webContents.getURL()}`);
    if (isAppUrl(win.webContents.getURL())) {
      win.__appLoadRetryCount = 0;
      if (!win.isVisible()) win.show();
    }
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode !== -3 && isAppUrl(validatedURL) && scheduleAppReload(win, `${errorCode}: ${errorDescription}`)) {
      return;
    }
    showStartupError(
      win,
      'App content failed to load',
      `URL: ${validatedURL || currentAppUrl || '(unknown)'}\nCode: ${errorCode}\nDescription: ${errorDescription}`
    );
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (scheduleAppReload(win, `Renderer ${details?.reason || 'exited'} (${details?.exitCode ?? 'unknown'})`)) {
      return;
    }
    showStartupError(
      win,
      'Renderer process exited',
      `Reason: ${details?.reason || 'unknown'}\nExit code: ${details?.exitCode ?? 'unknown'}`
    );
  });

  win.webContents.on('unresponsive', () => {
    console.error('Renderer became unresponsive.');
  });
}

function createWindow(appUrl) {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 650,
    title: APP_NAME,
    show: false,
    backgroundColor: WINDOW_BG,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });

  attachWindowDiagnostics(win);
  win.once('ready-to-show', () => win.show());
  loadAppUrl(win, appUrl);
  return win;
}

function resolveServerUrl(server) {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Could not determine embedded server port.');
  }
  return `http://127.0.0.1:${address.port}`;
}

function startEmbeddedServer() {
  return new Promise((resolve, reject) => {
    try {
      const storageRoot = path.join(PERSISTENT_DATA_PATH, 'runtime');
      process.env.APP_STORAGE_DIR = storageRoot;
      process.env.APP_DATA_DIR = path.join(storageRoot, 'data');
      process.env.APP_UPLOADS_DIR = path.join(storageRoot, 'uploads');
      process.env.APP_TMP_DIR = path.join(storageRoot, 'tmp');
      process.env.APP_DOWNLOADS_DIR = path.join(app.getPath('downloads'), APP_NAME);

      const requestedPort = Number(process.env.APP_PORT || 0);
      const { startHttpServer } = require(SERVER_PATH);
      startHttpServer({ host: '127.0.0.1', port: requestedPort })
        .then((server) => {
          embeddedServer = server;
          resolve(resolveServerUrl(server));
        })
        .catch(reject);
    } catch (error) {
      reject(new Error(`Failed to start embedded server: ${error.message}`));
    }
  });
}

app.whenReady().then(async () => {
  try {
    if (!currentAppUrl) {
      currentAppUrl = await startEmbeddedServer();
    }

    mainWindow = createWindow(currentAppUrl);
  } catch (error) {
    showStartupError(mainWindow, 'Universal Video Downloader failed to start', error.message || String(error));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && currentAppUrl) {
      mainWindow = createWindow(currentAppUrl);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (embeddedServer && embeddedServer.listening) {
    embeddedServer.close();
  }
});
