// 拾光撷影 桌面壳：启动本地服务 + 独立应用窗口
const { app, BrowserWindow, dialog, shell, Menu, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');

const APP_NAME = '拾光撷影';
const PORT = Number(process.env.SGY_PORT || 4173);
const HOST = '127.0.0.1';

const appRoot = __dirname;                                   // resources/app
const serverScript = path.join(appRoot, 'prototype', 'server.mjs');
const workDir = path.join(appRoot, 'work');
const logFile = path.join(workDir, 'desktop.log');

// 用户数据独立放安装目录下的 data\，与程序文件分离：升级时整包覆盖也不会碰到它。
// 开发态（dist 里的 prototype 是指向源码目录的 Junction）继续用 prototype\data，避免把仓库数据搬走。
const exeDir = path.dirname(process.execPath);
const legacyDataDir = path.join(appRoot, 'prototype', 'data');
const portableDataDir = path.join(exeDir, 'data');
const devLinked = (() => { try { return fs.lstatSync(path.join(appRoot, 'prototype')).isSymbolicLink(); } catch { return false; } })();
const dataDir = process.env.SGY_DATA_DIR ? path.resolve(process.env.SGY_DATA_DIR)
  : (devLinked ? legacyDataDir : portableDataDir);

let mainWindow = null;
let serverProcess = null;
let shuttingDown = false;

try { fs.mkdirSync(workDir, { recursive: true }); } catch {}

// 一次性的数据迁移：老版本把数据放在 resources\app\prototype\data，搬到安装目录 data\ 后升级就不受影响。
// 只搬不删：搬不动（占用、跨卷）就复制，原件保留，宁可多占空间也不丢数据。
function migrateLegacyData() {
  if (devLinked) return;
  try {
    fs.mkdirSync(portableDataDir, { recursive: true });
    const hasNew = fs.existsSync(path.join(portableDataDir, 'index.json'));
    const hasLegacy = fs.existsSync(path.join(legacyDataDir, 'index.json'));
    if (!hasNew && hasLegacy) {
      let moved = 0;
      for (const name of fs.readdirSync(legacyDataDir)) {
        const from = path.join(legacyDataDir, name);
        const to = path.join(portableDataDir, name);
        if (fs.existsSync(to)) continue;
        try { fs.renameSync(from, to); moved += 1; }
        catch { try { fs.cpSync(from, to, { recursive: true }); moved += 1; } catch (error) { log(`migrate skip ${name}: ${error.message}`); } }
      }
      log(`data migrated: ${moved} entries -> ${portableDataDir}`);
    }
    // 程序自带的文本原型缓存：老版本在 resources 里，新位置没有时补一份
    const protoName = 'clip-text-prototypes-v2.json';
    const protoNew = path.join(portableDataDir, protoName);
    const protoOld = path.join(legacyDataDir, protoName);
    if (!fs.existsSync(protoNew) && fs.existsSync(protoOld)) {
      try { fs.copyFileSync(protoOld, protoNew); } catch (error) { log(`prototypes copy failed: ${error.message}`); }
    }
  } catch (error) {
    log(`data migration failed: ${error.message}`);
  }
}

// 绿色化：Electron 自身的缓存/配置留在程序目录，不写系统盘用户目录
try { app.setPath('userData', path.join(appRoot, '..', '..', 'userdata')); } catch {}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try { fs.appendFileSync(logFile, line); } catch {}
}

function canConnect(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForServer(timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await canConnect(PORT)) return true;
    if (serverProcess && serverProcess.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function pipeToLog(stream, tag) {
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) log(`${tag} ${line}`);
  });
}

function startServer() {
  log(`starting server: ${serverScript}`);
  serverProcess = spawn(process.execPath, [serverScript], {
    cwd: path.join(appRoot, 'prototype'),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(PORT),
      SGY_DATA_DIR: dataDir,
      SGY_APP_VERSION: app.getVersion(),
      SGY_ELECTRON_VERSION: process.versions.electron || '',
      SGY_CHROME_VERSION: process.versions.chrome || '',
      SGY_EXE_PATH: process.execPath,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  pipeToLog(serverProcess.stdout, '[server]');
  pipeToLog(serverProcess.stderr, '[server:err]');
  serverProcess.on('exit', (code, signal) => log(`server exited code=${code} signal=${signal}`));
  serverProcess.on('error', (error) => log(`server spawn error: ${error.message}`));
}

function killServer() {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  const pid = serverProcess.pid;
  log(`killing server tree pid=${pid}`);
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      serverProcess.kill('SIGTERM');
    }
  } catch (error) {
    log(`kill failed: ${error.message}`);
  }
}

function showBootError(reason) {
  const html = `<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:"Microsoft YaHei UI",system-ui;background:#f4f6fb;color:#1e293b}
.box{max-width:560px;padding:32px 36px;background:#fff;border-radius:16px;box-shadow:0 10px 40px rgba(30,41,59,.10)}
h1{font-size:18px;margin:0 0 12px}p{font-size:13px;line-height:1.8;color:#475569;margin:6px 0}
code{background:#f1f5f9;padding:2px 6px;border-radius:5px;font-size:12px;color:#334155;word-break:break-all}</style>
<div class="box"><h1>服务没有启动起来</h1>
<p>${reason}</p><p>日志文件：<code>${logFile}</code></p>
<p>常见原因：端口 ${PORT} 被其它程序占用，或程序目录里的 <code>resources\\app\\runtime\\python</code> 被删除（发行包自带 Python，不需要另外安装）。</p></div>`;
  if (mainWindow) mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

async function probeOwnService() {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/api/inference/status`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && (data.provider || data.python));
  } catch {
    return false;
  }
}

async function boot() {
  const occupied = await canConnect(PORT);
  if (occupied) {
    if (!(await probeOwnService())) {
      log(`port ${PORT} occupied by another program`);
      showBootError(`端口 ${PORT} 已被其它程序占用，无法启动。请关闭占用该端口的程序后重试。`);
      return;
    }
    log(`port ${PORT} already serving this app, reusing`);
  } else {
    startServer();
  }
  const ready = await waitForServer();
  if (!ready) {
    log('server not ready in time');
    showBootError('本地服务在 60 秒内没有就绪。');
    return;
  }
  mainWindow.loadURL(`http://${HOST}:${PORT}/`).catch((error) => log(`load failed: ${error.message}`));
}

// 自检模式：SGY_SHOT=<png 路径> 时，窗口加载完成后截图保存并退出，用于无人值守验证渲染。
async function selfCheckShot() {
  const target = process.env.SGY_SHOT;
  if (!target) return;
  mainWindow.webContents.once('did-finish-load', async () => {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const image = await mainWindow.webContents.capturePage();
      fs.writeFileSync(target, image.toPNG());
      log(`self-check screenshot saved: ${target}`);
    } catch (error) {
      log(`self-check screenshot failed: ${error.message}`);
    }
    setTimeout(() => app.quit(), 300);
  });
}

function firstPaintBackground() {
  let theme = 'system';
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-settings.json'), 'utf8'));
    if (saved && typeof saved.theme === 'string') theme = saved.theme;
  } catch { /* 无设置文件时跟随系统 */ }
  const { nativeTheme } = require('electron');
  const dark = theme === 'dark' || (theme !== 'light' && nativeTheme.shouldUseDarkColors);
  return dark ? '#111216' : '#f4f1ea';
}

function createWindow() {
  // 原生文件夹选择器：挂在主窗口上做模态，避免独立进程弹出的对话框跑到窗口后面。
  ipcMain.handle('sgy:pick-folder', async (event, options = {}) => {
    const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;
    try {
      const result = await dialog.showOpenDialog(parent, {
        title: options.title || '选择文件夹',
        buttonLabel: options.buttonLabel || '选择文件夹',
        defaultPath: typeof options.defaultPath === 'string' && options.defaultPath.trim() ? options.defaultPath : undefined,
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
      });
      if (result.canceled || !result.filePaths || !result.filePaths[0]) return { path: null, reason: 'cancelled' };
      return { path: result.filePaths[0], reason: 'selected' };
    } catch (error) {
      return { path: null, reason: 'error', error: error.message };
    }
  });
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: APP_NAME,
    backgroundColor: firstPaintBackground(),
    show: false,
    autoHideMenuBar: true,
    icon: path.join(appRoot, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  Menu.setApplicationMenu(null);
  // 无菜单栏时 Chromium 的默认刷新快捷键不生效，这里补上：Ctrl+R / F5 重载界面，
  // Ctrl+Shift+R 忽略缓存重载（改了前端 JS/CSS 时用）。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    const isReload = key === 'f5' || (input.control && !input.alt && key === 'r');
    if (!isReload) return;
    event.preventDefault();
    if (input.shift) mainWindow.webContents.reloadIgnoringCache();
    else mainWindow.webContents.reload();
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && !url.includes(`${HOST}:${PORT}`)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  selfCheckShot();
  boot().catch((error) => { log(`boot error: ${error.stack || error.message}`); showBootError(error.message); });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.setAppUserModelId('com.shiguang.xieying');

  app.whenReady().then(() => {
    if (!fs.existsSync(serverScript)) {
      dialog.showErrorBox(APP_NAME, `找不到服务脚本：${serverScript}`);
      app.quit();
      return;
    }
    migrateLegacyData();
    createWindow();
  });

  app.on('window-all-closed', () => { app.quit(); });

  app.on('before-quit', () => {
    if (shuttingDown) return;
    shuttingDown = true;
    killServer();
  });

  process.on('exit', killServer);
}
