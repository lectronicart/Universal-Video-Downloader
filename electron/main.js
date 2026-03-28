const { app, BrowserWindow, dialog } = require('electron');
const path = require('path');

const APP_NAME = 'Universal Video Downloader';
const EXTERNAL_APP_URL = typeof process.env.APP_URL === 'string' && process.env.APP_URL.trim().length > 0
  ? process.env.APP_URL.trim()
  : null;
const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const WINDOW_BG = '#0f172a';
const SESSION_DATA_PATH = path.join(app.getPath('userData'), 'session');

app.setPath('sessionData', SESSION_DATA_PATH);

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

function attachWindowDiagnostics(win) {
  win.webContents.on('did-finish-load', () => {
    console.log(`Renderer loaded: ${win.webContents.getURL()}`);
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    showStartupError(
      win,
      'App content failed to load',
      `URL: ${validatedURL || currentAppUrl || '(unknown)'}\nCode: ${errorCode}\nDescription: ${errorDescription}`
    );
  });

  win.webContents.on('render-process-gone', (_event, details) => {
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
  win.loadURL(appUrl).catch((error) => {
    showStartupError(win, 'App content failed to load', error.message || String(error));
  });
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
      const storageRoot = path.join(app.getPath('userData'), 'runtime');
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
