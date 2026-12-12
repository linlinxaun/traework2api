'use strict';
/**
 * Electron 主进程：启动内嵌服务 + 打开原生窗口显示管理界面。
 * 单进程单窗口，不依赖外部浏览器 / WebView2 运行时。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Menu, shell, dialog, nativeImage, screen } = require('electron');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// 禁用 Chromium 后台节流 / 遮挡降频 / 睡眠标签，专治最小化或被遮挡后黑屏。
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,msEdgeSleepingTabs');
app.disableHardwareAcceleration(); // 避免部分显卡驱动导致的白屏/黑屏

const WINDOW_TITLE = 'TraeWork2API · Atlas Console';
let mainWindow = null;
let serviceProc = null;
let runtime = null;
let quitting = false;

/** 开发/未打包时 web 目录：仓库内自带（app/web）或与 node 目录并列（../web）都支持。 */
function resolveDevWebDir() {
  const cands = [path.join(app.getAppPath(), 'web'), path.join(app.getAppPath(), '..', 'web')];
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'index.html'))) return c;
    } catch {
      /* ignore */
    }
  }
  return cands[0];
}

/**
 * 用 ELECTRON_RUN_AS_NODE 把 HTTP 服务跑成独立 Node 子进程。
 * 原因：服务跑在 Electron 主进程时 SQLite 写入会报 database is locked，
 * 换成纯 Node 子进程后读写都正常；同时主进程只负责窗口，窗口能立刻显示。
 */
function startService(dir) {
  return new Promise((resolve, reject) => {
    const runtimeFile = path.join(dir, 'runtime.json');
    try {
      fs.rmSync(runtimeFile, { force: true });
    } catch {
      /* ignore */
    }
    const script = path.join(app.getAppPath(), 'src', 'server.js');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DATA_DIR: dir };
    const webDir = app.isPackaged
      ? path.join(process.resourcesPath, 'web')
      : resolveDevWebDir();
    env.WEB_DIR = webDir;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;

    const child = spawn(process.execPath, [script], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    serviceProc = child;
    child.stderr.on('data', (buf) => {
      try {
        fs.appendFileSync(path.join(dir, 'server.stderr.log'), buf.toString());
      } catch {
        /* ignore */
      }
    });

    let settled = false;
    const finish = (err, port) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(guard);
      if (err) reject(err);
      else resolve(port);
    };
    const timer = setInterval(() => {
      try {
        const info = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
        if (info && info.port) finish(null, info.port);
      } catch {
        /* 文件尚未生成 */
      }
      if (child.exitCode !== null) {
        finish(new Error('本地服务进程已退出，详见 data/server.log'));
      }
    }, 60);
    const guard = setTimeout(() => finish(new Error('本地服务启动超时（30 秒）')), 30000);
  });
}

function stopService() {
  const child = serviceProc;
  serviceProc = null;
  if (!child || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}

// 本地启动页：先用内联 data URL 秒开窗口，服务就绪后再切到真实页面，
// 避免双击后长时间只有桌面没有任何反应（便携版解包 + 杀软扫描尤其明显）。
const SPLASH_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#0d0f12;color:#e6edf3;
    font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;overflow:hidden}
  .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px}
  .logo{width:54px;height:54px;border-radius:15px;display:flex;align-items:center;justify-content:center;
    font-weight:700;font-size:26px;color:#fff;background:linear-gradient(135deg,#23d6a6,#7c5cff)}
  .name{font-size:16px;font-weight:700;letter-spacing:.3px}
  .tip{font-size:12.5px;color:#7e8798}
  .bar{width:168px;height:3px;border-radius:2px;background:#1c232b;overflow:hidden}
  .bar i{display:block;width:38%;height:100%;border-radius:2px;background:#23d6a6;
    animation:run 1.1s ease-in-out infinite}
  @keyframes run{0%{transform:translateX(-100%)}100%{transform:translateX(370%)}}
</style></head><body><div class="wrap">
  <div class="logo">T</div>
  <div class="name">TraeWork2API</div>
  <div class="bar"><i></i></div>
  <div class="tip">正在启动本地服务…</div>
</div></body></html>`;

function baseDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
  if (app.isPackaged) return path.dirname(process.execPath);
  return path.join(__dirname, '..');
}

/** 是否为 NSIS 安装版（安装目录里有卸载程序）。安装版升级会重建安装目录，数据不能放里面。 */
function isInstalled() {
  if (!app.isPackaged) return false;
  try {
    return fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall TraeWork2API.exe'));
  } catch {
    return false;
  }
}

function dataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  const localRoot = process.env.LOCALAPPDATA || app.getPath('appData');
  const shared = path.join(localRoot, 'TraeWork2API', 'data');
  // 安装版：数据放 %LOCALAPPDATA%\TraeWork2API\data，覆盖安装/升级不会丢账号
  if (isInstalled()) return shared;
  // 绿色版 / 便携版 / 开发：优先 exe 同级 data\；
  // 若同级还没有库，而共享目录里已有账号库，则直接复用共享目录，避免换目录后“账号变 0 个”
  const portable = path.join(baseDir(), 'data');
  try {
    if (
      !fs.existsSync(path.join(portable, 'trae2api.db')) &&
      fs.existsSync(path.join(shared, 'trae2api.db'))
    ) {
      return shared;
    }
  } catch {
    /* ignore */
  }
  return portable;
}

/** 老版本把数据放在安装目录 data\ 里，升级后搬一次到新位置（只搬不删源文件）。 */
function migrateLegacyData(target) {
  const legacy = path.join(baseDir(), 'data');
  if (!isInstalled() || path.resolve(legacy) === path.resolve(target)) return;
  try {
    if (!fs.existsSync(path.join(legacy, 'trae2api.db'))) return;
    if (fs.existsSync(path.join(target, 'trae2api.db'))) return;
    fs.mkdirSync(target, { recursive: true });
    for (const f of ['trae2api.db', 'secret.key', 'gateway_key.txt']) {
      const src = path.join(legacy, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(target, f));
    }
  } catch {
    /* ignore */
  }
}

migrateLegacyData(dataDir());

// userData（Chromium 缓存/本地存储）放到 data/electron，避免污染系统目录
try {
  app.setPath('userData', path.join(dataDir(), 'electron'));
} catch {
  /* ignore */
}

function writeCrashLog(err) {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const text = `[${new Date().toISOString()}]\n${err && err.stack ? err.stack : String(err)}\n\n`;
    fs.appendFileSync(path.join(dir, 'crash.log'), text, 'utf8');
  } catch {
    /* ignore */
  }
}

process.on('uncaughtException', (e) => {
  writeCrashLog(e);
  console.error(e);
});
process.on('unhandledRejection', (e) => {
  writeCrashLog(e);
  console.error(e);
});

function reloadWithRetry(win, url, attempt = 0) {
  if (!win || win.isDestroyed()) return;
  win.loadURL(url).catch(() => {
    if (attempt < 10) setTimeout(() => reloadWithRetry(win, url, attempt + 1), 300);
  });
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  // 按屏幕可用工作区自适应，避免高 DPI 缩放下窗口超出屏幕
  const area = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.max(900, Math.min(1360, Math.round(area.width * 0.94)));
  const height = Math.max(600, Math.min(860, Math.round(area.height * 0.94)));
  // 屏幕比默认窗口小（高 DPI 缩放常见）时直接最大化，保证右侧内容不被裁掉
  const needMaximize = area.width < 1400 || area.height < 900;
  const win = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(1024, width),
    minHeight: Math.min(640, height),
    center: true,
    title: WINDOW_TITLE,
    backgroundColor: '#0d0f12',
    show: true,
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  // 立刻显示占位启动页（内联 HTML，无需网络/磁盘请求）
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SPLASH_HTML));

  win.once('ready-to-show', () => {
    if (needMaximize) win.maximize();
    win.show();
    win.focus();
  });

  // F5 / Ctrl+R 手动刷新
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const reload = input.key === 'F5' || (input.control && (input.key === 'r' || input.key === 'R'));
    if (reload) {
      event.preventDefault();
      win.webContents.reload();
    }
  });

  // 渲染进程崩溃自动恢复
  win.webContents.on('render-process-gone', (_e, details) => {
    writeCrashLog(new Error('render-process-gone: ' + JSON.stringify(details)));
    if (win.__target) setTimeout(() => reloadWithRetry(win, win.__target), 500);
  });

  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    if (code === -3) return; // 主动取消
    if (!win.__target) return; // 还是启动页，尚未有真实地址
    setTimeout(() => reloadWithRetry(win, win.__target), 500);
  });

  // 登录授权等外链交给系统默认浏览器，窗口内不新开子窗口。
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  return win;
}

// 服务就绪后把启动页换成真实管理界面
function showPage(win, url) {
  if (!win || win.isDestroyed()) return;
  win.__target = url;
  reloadWithRetry(win, url);
}

async function boot() {
  const preferredData = dataDir();
  // 先开窗口（显示秒开的本地启动页），再拉起服务子进程，最后切页
  mainWindow = createWindow();
  const port = await startService(preferredData);
  runtime = { port };
  showPage(mainWindow, `http://127.0.0.1:${port}/`);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  try {
    await boot();
  } catch (e) {
    writeCrashLog(e);
    dialog.showErrorBox('启动失败', '服务启动失败：' + (e && e.message ? e.message : String(e)));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  if (quitting) return;
  quitting = true;
  stopService();
});

app.on('will-quit', () => {
  stopService();
});