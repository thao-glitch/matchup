/**
 * Matchup desktop — the production web app in a native window.
 *
 * This is intentionally a thin shell: the same HTML/CSS/JS that runs at
 * https://matchup-mu.vercel.app is loaded here, so web updates ship to desktop
 * users without a new installer. The shell adds only the things a browser tab
 * cannot: a real app window, camera/microphone permission for the Matchup
 * origin, and external links opening in the user's browser instead of
 * hijacking the window.
 *
 * Set MATCHUP_URL to point the shell at a local dev server if needed; the
 * default is production so a built installer never depends on a dev machine.
 */
const { app, BrowserWindow, Menu, session, shell } = require('electron');
const path = require('node:path');

const APP_URL = process.env.MATCHUP_URL || 'https://matchup-mu.vercel.app';
const APP_ORIGIN = (() => {
  try {
    return new URL(APP_URL).origin;
  } catch {
    return 'https://matchup-mu.vercel.app';
  }
})();

/** Only the Matchup origin gets native privileges; everything else is external. */
function isAppUrl(raw) {
  try {
    return new URL(raw).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function openExternal(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') {
      void shell.openExternal(url.toString());
    }
  } catch {
    /* not a URL — refuse to hand it to the operating system */
  }
}

function installMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Camera and microphone are the only permissions the app actually needs.
 * Clipboard access is granted because invite links copy without a prompt in
 * the browser; in Electron the async clipboard API is otherwise denied.
 */
function installPermissions() {
  const allowed = new Set([
    'media',
    'clipboard-read',
    'clipboard-sanitized-write',
    'fullscreen',
    'notifications',
  ]);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details?.requestingUrl || webContents?.getURL() || '';
    callback(allowed.has(permission) && isAppUrl(origin));
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return allowed.has(permission) && isAppUrl(requestingOrigin);
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 360,
    minHeight: 560,
    backgroundColor: '#0b1020',
    autoHideMenuBar: process.platform !== 'darwin',
    title: 'Matchup',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
    },
  });

  win.loadURL(APP_URL);

  // `target=_blank` and window.open: stay inside Matchup, send the rest to the
  // default browser so a link cannot turn the app window into a random site.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1000,
          height: 760,
          backgroundColor: '#0b1020',
          autoHideMenuBar: true,
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });

  // Top-level navigations to another origin (a payment redirect, for example)
  // also belong in the browser, where the user can see the address bar.
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });

  win.webContents.on('will-redirect', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });

  return win;
}

app.setAppUserModelId('com.matchup.desktop');

app.whenReady().then(() => {
  installPermissions();
  installMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
