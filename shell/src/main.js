'use strict';
/**
 * main.js — Electron 主进程入口（DESIGN.md §4.6 壳子生命周期）
 *
 * 启动 → single-instance lock → 读配置 → Splash 等健康 → 主窗口 → 托盘
 * UI 未就绪时使用内置占位页；../ui/dist/index.html 存在则 loadFile。
 * Electron 相关（窗口/托盘/自启）只在本文件引用，其余模块均为纯 Node。
 */

const { app, BrowserWindow, dialog, shell, Menu, ipcMain, powerMonitor, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const { ConfigStore } = require('./config');
const { PlatformManager } = require('./platform-manager');
const { PlatformUpdater } = require('./updater');
const { ApiServer } = require('./api-server');
const { createTray, rebuildTrayMenu, destroyTray } = require('./tray');
const proxy = require('./proxy');

// ── 全局状态 ──
let store = null;
let manager = null;
let updater = null;
let selfUpdater = null;
let api = null;
let tunnelManager = null;
let mainWindow = null;
let splashWindow = null;
let tray = null;
let quitting = false;
let quitReady = false;
let shutdownPromise = null;
let closeAction = 'tray';
// 壳内无痕登录窗（限制并发，关闭即销毁内存会话）
const loginWindows = new Set();
// 防止系统休眠（只阻止睡眠，不阻止屏幕息屏）的 blocker
let keepAwakeBlockerId = null;

/**
 * 按设置启用/停用防休眠。
 * prevent-app-suspension 在 Windows 上只设 ES_SYSTEM_REQUIRED，不会设
 * ES_DISPLAY_REQUIRED，所以屏幕仍会按电源计划息屏，只是系统不会睡眠。
 * 注意它无法可靠阻止用户主动点“睡眠”或合盖，取决于系统电源策略。
 */
function applyKeepAwake(enabled) {
  if (enabled && keepAwakeBlockerId == null) {
    try {
      keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      shellLog('info', `已启用防休眠（blocker ${keepAwakeBlockerId}），屏幕仍可息屏`);
    } catch (e) {
      shellLog('warn', `启用防休眠失败: ${e.message}`);
    }
    return;
  }
  if (!enabled && keepAwakeBlockerId != null) {
    try { powerSaveBlocker.stop(keepAwakeBlockerId); } catch (_e) { /* ignore */ }
    keepAwakeBlockerId = null;
    shellLog('info', '已停用防休眠');
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

// ── 壳自身日志 ──
let managerLogWriter = null;
function shellLog(level, msg) {
  const line = `${new Date().toISOString()} [${level}] ${msg}`;
  if (level === 'error') console.error(line);
  else console.log(line);
  if (managerLogWriter) managerLogWriter.write(line);
}

// ── UI 路径：../ui/dist/index.html 存在则用之，否则占位页 ──
function uiIndexHtml() {
  const candidates = [
    // 打包后：extraResources 把 ui/dist 整个拷到 resources/ui
    path.join(process.resourcesPath || '', 'ui', 'index.html'),
    // 开发时：仓库里的 ui/dist
    path.resolve(__dirname, '..', '..', 'ui', 'dist', 'index.html'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return { file: c, placeholder: false };
  }
  return { placeholder: true };
}

function placeholderHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Wanneng2API</title>
<style>
 body{font-family:"Segoe UI",sans-serif;background:#111723;color:#e8eefc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
 .card{max-width:640px;padding:40px;border:1px solid #2a3550;border-radius:12px;background:#161f33}
 h1{font-size:20px;margin:0 0 12px}p{color:#8fa1c0;line-height:1.7;margin:6px 0}
 code{background:#0d1420;padding:2px 6px;border-radius:4px;color:#7fb2ff}
</style></head>
<body><div class="card">
<h1>Wanneng2API 壳已启动</h1>
<p>UI 构建产物待接入：把 React UI 构建输出放到 <code>ui/dist/index.html</code>，重启壳即自动加载。</p>
<p>Manager API 已在本机监听：<code>http://127.0.0.1:17800</code></p>
<p>可用端点：<code>GET /api/overview</code>、<code>GET /api/platforms</code>、<code>POST /api/platforms/:id/start|stop|restart</code> 等，详见 shell/selftest.md。</p>
</div></body></html>`;
}

/**
 * 优先用 Manager API 的 http 地址加载 UI（同源，iframe cookie 才生效）。
 * 服务还没起来时轮询最多 15s，仍失败则回退 file://，保证界面可见。
 */
function loadUiFromManager(port, fileFallback) {
  const url = `http://127.0.0.1:${port}/`;
  let tries = 0;
  const attempt = () => {
    tries += 1;
    const probe = require('http').get(url, { timeout: 1500 }, (res) => {
      res.resume();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(url);
    });
    probe.on('error', () => {
      if (tries >= 15) {
        shellLog('warn', 'Manager API 未就绪，回退 file:// 加载 UI');
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadFile(fileFallback);
        return;
      }
      setTimeout(attempt, 1000);
    });
    probe.on('timeout', () => { probe.destroy(); });
  };
  attempt();
}

/** 自绘标题栏用的窗口控制 IPC（frame:false 下系统按钮不存在） */
function setupWindowControls() {
  ipcMain.handle('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });
  ipcMain.handle('window:maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('window:close', () => {
    // 走 close()，让 closeAction=tray 的隐藏逻辑照常生效
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  ipcMain.handle('window:is-maximized', () =>
    !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()));
  // 只接受来自本应用页面（http://127.0.0.1:17800 或 file:// 回退页）的调用：
// 外部页面若能拿到 bridge，就不能借它开窗/打开系统浏览器。
  ipcMain.handle('login:open', (e, { url, mode } = {}) => {
    const from = e?.senderFrame?.url || '';
    const okSource = /^http:\/\/127\.0\.0\.1:(17800|5173)\//.test(from) || /^file:\/\//.test(from);
    if (!okSource) return { ok: false, error: '来源不允许' };
    return openLoginPage(url, mode);
  });
  // 小浣熊每日积分自动领取：参数只接受壳自己的对象，不接受任意 URL。
  ipcMain.handle('raccoon:claim', (e, { token, phone } = {}) => {
    const from = e?.senderFrame?.url || '';
    const okSource = /^http:\/\/127\.0\.0\.1:(17800|5173)\//.test(from) || /^file:\/\//.test(from);
    if (!okSource) return { ok: false, error: '来源不允许' };
    if (typeof token !== 'string' || token.length < 20 || !/^[A-Za-z0-9._-]+$/.test(token)) {
      return { ok: false, error: 'token 无效' };
    }
    return openRaccoonClaimWindow({ token, phone });
  });
}

/**
 * 登录页的两种打开方式：
 *   system    → 系统默认浏览器（与旧行为一致）
 *   incognito → 壳内独立窗口，使用一次性 session 分区：
 *               partition 不带 persist: 前缀 = 内存会话，不写 cookie/缓存到磁盘，
 *               窗口关闭后该会话即销毁。授权页仍在同一应用内，回调可直接回传。
 *
 * 只接受 http(s)，拒绝 file: / javascript: 等协议，避免被前端传入的串利用。
 */
function openLoginPage(url, mode) {
  let target;
  try { target = new URL(String(url || '')); } catch { return { ok: false, error: '授权链接无效' }; }
  if (!['https:', 'http:'].includes(target.protocol)) return { ok: false, error: '只允许 http(s) 授权链接' };
  if (mode !== 'incognito') {
    shell.openExternal(target.href);
    return { ok: true, mode: 'system' };
  }
  // 限制并发登录窗：避免被反复调用开无限窗口
  if (loginWindows.size >= 3) return { ok: false, error: '已有多个登录窗口，请先关闭' };
  try {
    const { session } = require('electron');
    const part = 'login-incognito-' + Date.now();
    const win = new BrowserWindow({
      width: 520,
      height: 760,
      title: '登录（无痕）',
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        // 无 persist: 前缀 → 内存会话，落盘为 0
        partition: part,
        nodeIntegration: false,
        contextIsolation: true,
        // 授权页不需要任何 preload 能力
        sandbox: true,
      },
    });
    win.setMenuBarVisibility(false);
    loginWindows.add(win);
    win.webContents.setWindowOpenHandler(({ url: next }) => {
      if (/^https?:/i.test(next)) shell.openExternal(next);
      return { action: 'deny' };
    });
    // 只允许 http(s) 导航：file:/javascript: 等一律取消
    win.webContents.on('will-navigate', (ev, next) => {
      if (!/^https?:/i.test(String(next || ''))) ev.preventDefault();
    });
    // 关闭窗口即销毁该内存会话，确保没有残留 cookie
    win.on('closed', () => {
      loginWindows.delete(win);
      try { session.fromPartition(part).clearStorageData(); } catch { /* 已销毁 */ }
    });
    win.loadURL(target.href).catch(() => {});
    return { ok: true, mode: 'incognito' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── 小浣熊每日积分自动领取窗 ──
// 一次性内存 session：拦截该 session 的 https，把壳生成的领取页挂到
// https://www.xiaohuanxiong.com/__wanneng-claim 上。页面与站点同源，
// prepare/claim 的 fetch 不受 CORS 限制；其余 https 请求照常透传。
// 滑块由阿里云官方 SDK 在页面里完成（多数无感通过），壳不代答验证码。
const claimWindows = new Set();
const CLAIM_PAGE_PATH = '/__wanneng-claim';
// 站点用裸域：本机网络下 www 子域被火山 WAF 403（X-TT-System-Error: 3），
// 裸域正常（与上游插件 #2429 的部分网络相反，两域都是官方入口）。
const CLAIM_ORIGIN = 'https://xiaohuanxiong.com';

function openRaccoonClaimWindow({ token, phone }) {
  if (typeof token !== 'string' || !token.trim()) return { ok: false, error: '账号没有可用 token，请先续期或登录' };
  if (claimWindows.size >= 3) return { ok: false, error: '已有多个领取窗口在运行' };
  const claimLog = (msg) => shellLog('info', `[raccoon-claim${phone ? `:${phone}` : ''}] ${msg}`);
  const claimId = crypto.randomUUID();
  let lastState = '';
  try {
    const { session } = require('electron');
    const { claimPageHtml } = require('./raccoon-claim-page');
    const part = 'raccoon-claim-' + Date.now();
    const ses = session.fromPartition(part);

    const html = claimPageHtml({ token });
    // 只拦截这一个路径；其它请求走真实网络。fetch 透传时保留全部头与体。
    const net = require('electron').net;
    ses.protocol.handle('https', (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'xiaohuanxiong.com' && url.pathname === CLAIM_PAGE_PATH) {
        return new Response(html, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      // 领取/准备接口的响应留档：失败排查全靠这一行。body 会带
      // claim_token（一次性凭证）——脱敏后再落日志。
      if (url.hostname === 'xiaohuanxiong.com' && url.pathname.includes('daily-claim')) {
        const cloned = net.fetch(request);
        cloned.then((res) => {
          res.clone().text().then((body) => {
            const redacted = String(body).slice(0, 200)
              .replace(/("(?:claim_?token|access_?token|refresh_?token|captcha_?param)"\s*:\s*")[^"]{4}[^"]*(")/gi, '$1…$2')
              .replace(/((?:claim_token|access_token|refresh_token|captcha_param)=[^&\s]{4})[^&\s]*/gi, '$1…');
            claimLog(`API ${request.method} ${url.pathname} → ${res.status} ${redacted}`);
          }).catch(() => {});
        }).catch((e) => claimLog(`API ${request.method} ${url.pathname} 网络错误: ${e.message}`));
        return cloned;
      }
      return net.fetch(request);
    });

    const win = new BrowserWindow({
      width: 470,
      height: 600,
      title: `小浣熊每日积分${phone ? ` · ${phone}` : ''}`,
      show: true,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: part,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    win.setMenuBarVisibility(false);
    claimWindows.add(win);

    // 真出滑块需要人拖时页面会提示；窗口默认可见，用户可以直接操作。
    win.webContents.setWindowOpenHandler(({ url: next }) => {
      if (/^https?:/i.test(next)) shell.openExternal(next);
      return { action: 'deny' };
    });
    // 只允许在这个一次性 session 内导航；页面自身不含任何跳转。
    win.webContents.on('will-navigate', (ev, next) => {
      try {
        const u = new URL(String(next || ''));
        if (u.origin !== CLAIM_ORIGIN || u.pathname !== CLAIM_PAGE_PATH) ev.preventDefault();
      } catch { ev.preventDefault(); }
    });

    win.on('closed', () => {
      claimWindows.delete(win);
      claimLog('窗口关闭');
      try { ses.protocol.unhandle('https'); } catch { /* 已销毁 */ }
      try { ses.clearStorageData().catch(() => {}); } catch { /* 已销毁 */ }
      try { ses.clearCache().catch(() => {}); } catch { /* 已销毁 */ }
      try { ses.clearAuthCache().catch(() => {}); } catch { /* 已销毁 */ }
      // 通知渲染进程立刻释放「领取中」状态；轮询不需要再空等两分钟。
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('raccoon:claim-closed', {
          id: claimId, phone: phone || '', state: lastState,
        });
      }
    });
    // 页面标题即领取状态（已领取 +300 / 需要拖动滑块 / 失败原因…），
    // 完整留档到 manager.log，下次出问题直接看日志定位。
    win.webContents.on('page-title-update', (_e, title) => {
      const state = String(title || '').replace(/^raccoon-claim:?/i, '').trim();
      if (state) { lastState = state; claimLog(`状态: ${state}`); }
    });
    win.webContents.on('did-fail-load', (_e, code, desc, url) => {
      claimLog(`页面加载失败 code=${code} ${desc} ${String(url).slice(0, 80)}`);
    });

    win.loadURL(CLAIM_ORIGIN + CLAIM_PAGE_PATH).then(() => claimLog('领取页已加载')).catch((e) => {
      shellLog('warn', `[raccoon-claim] 领取页加载失败: ${e.message}`);
    });
    return { ok: true, id: claimId };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function createMainWindow() {
  const ui = uiIndexHtml();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'Wanneng2API',
    show: false,
    backgroundColor: '#111723',
    // Windows 下 titleBarStyle:'hidden' 会把最小化/最大化/关闭一起拿掉，
    // 所以改用 frame:false + 前端自绘按钮（参考 any-auto-register）：
    // preload 暴露 window:minimize|maximize|close，UI 顶部画一条可拖拽的标题栏。
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  // 彻底移除菜单（autoHideMenuBar 只是隐藏，按 Alt 还会冒出来）
  Menu.setApplicationMenu(null);

  // 用 http:// 加载 UI，而不是 file://。
  // 原因：内嵌 magpie 控制台（iframe 指向 http://127.0.0.1:17899）需要 cookie；
  // 页面从 file:// 发起请求属于跨站，SameSite=Lax 的 cookie 会被丢弃，
  // 每次都落回 magpie 的登录页。走同源 http 就没有这个问题。
  const apiPort = (store.manager.manager && store.manager.manager.listen || '127.0.0.1:17800').split(':').pop();
  if (ui.placeholder) {
    mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(placeholderHtml()));
  } else {
    // ApiServer 尚未 listen 时先等它；失败则回退 file://（至少界面能显示）
    loadUiFromManager(apiPort, ui.file);
  }
  mainWindow.once('ready-to-show', () => {
    if (!quitting && (!store.manager.general.startMinimized || !tray)) mainWindow.show();
  });
  mainWindow.on('close', (e) => {
    // closeAction=tray：窗口隐藏，进程保留
    if (!quitting && closeAction === 'tray') {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  // 最大化状态变化 → 通知前端切换按钮图标
  const pushMaxState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:maximized', mainWindow.isMaximized());
    }
  };
  mainWindow.on('maximize', pushMaxState);
  mainWindow.on('unmaximize', pushMaxState);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showMainWindow() {
  if (quitting) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  } else {
    createMainWindow();
  }
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 380,
    height: 200,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    transparent: true,
    webPreferences: { contextIsolation: true },
  });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;font-family:"Segoe UI",sans-serif;background:rgba(17,23,35,.96);color:#f3f7ff;
      display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh}
    h1{font-size:17px;font-weight:600;margin:0 0 8px}p{font-size:12px;color:#6c7a92;margin:0 0 14px}
    .bar{width:220px;height:4px;background:rgba(127,178,255,.15);border-radius:2px;overflow:hidden}
    .in{height:100%;background:linear-gradient(90deg,#7fb2ff,#8de3ff);width:0%;transition:width .3s}
  </style></head><body>
    <h1>Wanneng2API</h1><p id="msg">正在启动平台...</p>
    <div class="bar"><div class="in" id="p"></div></div>
  </body></html>`;
  splashWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

function splashProgress(cur, total) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  const pct = Math.min(Math.round((cur / total) * 100), 99);
  splashWindow.webContents.executeJavaScript(
    `document.getElementById('p').style.width='${pct}%';` +
    `document.getElementById('msg').textContent='等待平台健康... (${cur}s)';`
  ).catch(() => {});
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) { splashWindow.close(); splashWindow = null; }
}

/**
 * 参考 AAR waitForBackend：等平台起来，期间推进度条。
 *
 * 注意不能把 starting 当成"已就绪"：平台可能长时间停在 starting（例如网关
 * 起来了但健康检查一直不过），那样 anyUp 会永远为真，Splash 就再也关不掉。
 * 所以判据只认"有平台真到过 healthy"，或"全部都有结论"，再加硬超时兜底。
 */
function waitForPlatforms(sec = 45) {
  return new Promise((resolve) => {
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      splashProgress(n, sec);
      const list = manager.statusList().filter((s) => s.enabled !== false);
      const anyHealthy = list.some((s) => s.status === 'healthy');
      const settled = list.every((s) => !['starting', 'updating'].includes(s.status));
      if (anyHealthy || settled || n >= sec) {
        clearInterval(timer);
        resolve();
      }
    }, 1000);
  });
}

function applyAutoStart() {
  const want = !!(store.manager.general && store.manager.general.autoStart);
  try {
    app.setLoginItemSettings({
      openAtLogin: want,
      path: process.execPath,
      args: ['--hidden'],
    });
  } catch (e) {
    shellLog('warn', `setLoginItemSettings 失败: ${e.message}`);
  }
}

// ── electron-updater（壳自身更新，§7.4）──
/** 壳自更新是否可用：仅在打包后的 Windows / Linux AppImage 上成立 */
function selfUpdateSupported() {
  if (app.isPackaged !== true) return false;      // 开发环境
  if (process.platform === 'darwin') return false; // 未签名，macOS 自更新不可用
  if (process.platform !== 'win32' && !process.env.APPIMAGE) return false;
  return true;
}

function setupSelfUpdater() {
  try {
    const { autoUpdater } = require('electron-updater');
    const { SelfUpdater } = require('./self-updater');
    selfUpdater = new SelfUpdater(autoUpdater, {
      currentVersion: app.getVersion(),
      supported: selfUpdateSupported(),
      reason: '壳自更新在当前平台不可用（仅 Windows 安装包与 Linux AppImage 支持）',
      // quitAndInstall 可能跳过 before-quit，复用同一次退出清理。
      beforeInstall: prepareShutdown,
    });
    autoUpdater.on('error', (err) => shellLog('warn', `[self-update] ${err.message}`));
    applyProxyToUpdater();
    if (store.manager.update && store.manager.update.checkOnLaunch) {
      setTimeout(() => selfUpdater.check().catch(() => {}), 10000);
    }
  } catch (e) {
    shellLog('warn', `electron-updater 初始化失败: ${e.message}`);
  }
}

function selfUpdateController() {
  if (selfUpdater) return selfUpdater;
  const { SelfUpdater } = require('./self-updater');
  selfUpdater = new SelfUpdater(require('electron-updater').autoUpdater, {
    currentVersion: app.getVersion(),
    supported: selfUpdateSupported(),
    reason: '壳自更新在当前平台不可用（仅 Windows 安装包与 Linux AppImage 支持）',
  });
  return selfUpdater;
}

/**
 * 把代理写给壳自更新。
 *
 * electron-updater 没有 setProxy（9.x 也没有），它走的是自己那条
 * electron net session——所以要在那个 session 上设代理。session 名由它
 * 内部固定为 'electron-updater'（electronHttpExecutor.NET_SESSION_NAME），
 * 优先从它导出里取，取不到再退回字面量。
 */
function applyProxyToUpdater() {
  try {
    const { session } = require('electron');
    let name = 'electron-updater';
    try { name = require('electron-updater/out/electronHttpExecutor').NET_SESSION_NAME || name; } catch { /* 用字面量 */ }
    const p = proxy.config();
    const usable = p.enabled && p.scopes.selfUpdate && proxy.validProxyUrl(p.url);
    const ses = session.fromPartition(name, { cache: false });
    // 关掉代理时必须显式设 direct：不设会沿用上一次的代理
    ses.setProxy(usable ? { proxyRules: p.url } : { mode: 'direct' })
      .catch((e) => shellLog('warn', `[self-update] 设置代理失败: ${e.message}`));
  } catch (e) {
    shellLog('warn', `[self-update] 设置代理失败: ${e.message}`);
  }
}

// ── 启动流程 ──
app.whenReady().then(async () => {
  if (!gotLock || quitting) return;
  // 1. 读配置（数据目录 %AppData%/wanneng2api）
  const dataDir = process.env.WANNENG_DATA_DIR || path.join(app.getPath('appData'), 'wanneng2api');
  store = new ConfigStore(dataDir);
  proxy.init(store);
  proxy.setLogger((m) => shellLog('info', m));
  closeAction = (store.manager.general && store.manager.general.closeAction) || 'tray';

  managerLogWriter = new (require('./logs').RotatingFileWriter)(
    path.join(dataDir, 'logs', 'manager.log'), { rotateBytes: 10 * 1024 * 1024, keepFiles: 5 });
  // 初始化日志写入器之后再应用，避免启动日志只进 console、manager.log 里查不到。
  applyKeepAwake(!!(store.manager.general && store.manager.general.keepAwake));
  const logger = {
    info: (m) => shellLog('info', m),
    warn: (m) => shellLog('warn', m),
    error: (m) => shellLog('error', m),
  };

  // 2. PlatformManager + Updater + TunnelManager + Manager API
  manager = new PlatformManager({ store, dataDir, shellRoot: path.resolve(__dirname, '..'), logger });
  updater = new PlatformUpdater({ manager, store, dataDir, logger });
  const listen = (store.manager.manager && store.manager.manager.listen) || '127.0.0.1:17800';
  try {
    tunnelManager = require('./tunnel').createTunnelSystem({
      configStore: store,
      dataDir,
      managerOrigin: `http://${listen}`,
      staticDir: () => api && api.deps.staticDir,
      proxy,
      logger,
    }).manager;
  } catch (e) {
    dialog.showErrorBox('外网访问配置错误', e.message);
    app.quit();
    return;
  }
  api = new ApiServer({
    manager, updater, store, tunnelManager, logger,
    openExternal: (u) => shell.openExternal(u),
    // 设置保存后：代理可能变了要重新下发；防休眠开关要立即生效
    onSettingsSaved: () => {
      applyProxyToUpdater();
      applyKeepAwake(!!(store.manager.general && store.manager.general.keepAwake));
    },
    // 壳不是平台，自更新检查走独立通道（前端此前拿 'hub' 占位，永远 404）
    selfUpdate: selfUpdateController(),
  });
  // 同一个端口托管 UI：主窗口走 http://127.0.0.1:17800/ 而不是 file://
  // （见 loadUiFromManager 的说明），所以这里必须把静态目录挂上。
  const uiInfo = uiIndexHtml();
  if (!uiInfo.placeholder && uiInfo.file) {
    api.serveStatic(path.dirname(uiInfo.file));
  }
  try {
    const addr = await api.listen(listen);
    if (quitting) return;
    api.startAliasSync();
    api.startRaccoonKeeper();
    logger.info(`Manager API listening on ${addr.address}:${addr.port}`);
  } catch (e) {
    dialog.showErrorBox('端口冲突', `Manager API ${listen} 启动失败: ${e.message}`);
    app.quit();
    return;
  }

  // 状态变化时刷新托盘菜单
  manager.on('status', () => rebuildTrayMenu({ manager, store, showMainWindow, appQuit: () => app.quit(), trayRef: tray }));

  // 系统睡眠/休眠唤醒：只重置健康计数并延迟探测，不主动重启进程。
  // 睡眠期间网络会话失效，唤醒瞬间网络常未就绪；延迟可避免把「网络未就绪」
  // 误判成「隧道/网关已死」。锁屏/解锁不是睡眠，不处理。
  let lastResumeAt = 0;
  powerMonitor.on('resume', () => {
    const now = Date.now();
    if (now - lastResumeAt < 5000) return; // 部分硬件会重复触发
    lastResumeAt = now;
    logger.info('系统已从睡眠/休眠恢复，重置健康检查');
    setTimeout(() => {
      try { manager.handleResume(); } catch (e) { logger.error(`平台唤醒恢复失败: ${e.message}`); }
      try { tunnelManager.handleResume(); } catch (e) { logger.error(`隧道唤醒恢复失败: ${e.message}`); }
      try { if (api && api.aliasSync) api.aliasSync.request('resume', { refresh: true }); } catch { /* 非关键 */ }
    }, 3000);
  });

  // 3. Splash → 按需 spawn autoStartPlatforms → 等健康 → 主窗口 → 托盘
  createSplash();
  setupWindowControls();   // frame:false 的自绘标题栏需要这些 IPC
  createMainWindow(); // 先建好（ready-to-show 后才显示）
  // 自启不阻塞启动流程：start() 内部会等平台健康（最长 120s），
  // 若有平台起不来，整个界面会一起卡在 Splash 上。让它在后台跑，
  // Splash 只等"有平台健康"或总超时。
  manager.startAutoStart().catch((e) => logger.error(`自启编排失败: ${e.message}`));
  try { tunnelManager.startAutoStart(); } catch (e) { logger.error(`外网隧道自启失败: ${e.message}`); }
  await waitForPlatforms(45);
  closeSplash();
  if (quitting) return;
  showMainWindow();

  // 4. 托盘
  tray = createTray({ manager, store, showMainWindow, appQuit: () => app.quit() });
  rebuildTrayMenu({ manager, store, showMainWindow, appQuit: () => app.quit(), trayRef: tray });

  // 5. 开机自启 + 壳自更新
  applyAutoStart();
  setupSelfUpdater();
});

// ── 退出：反序 stop 平台 → 关闭 API → quit ──
function prepareShutdown() {
  if (shutdownPromise) return shutdownPromise;
  quitting = true;
  shellLog('info', '开始退出：停止隧道和平台，关闭 Manager API');
  shutdownPromise = (async () => {
    try { if (tunnelManager) await tunnelManager.stopAll(); }
    catch (e) { shellLog('warn', `退出时停止隧道失败: ${e.message}`); }
    try { if (manager) await manager.stopAll(); }
    catch (e) { shellLog('warn', `退出时停止平台失败: ${e.message}`); }
    try { if (api) await api.close(); }
    catch (e) { shellLog('warn', `退出时关闭 Manager API 失败: ${e.message}`); }
    applyKeepAwake(false);
    destroyTray();
    shellLog('info', '退出清理完成');
    if (managerLogWriter) managerLogWriter.close();
    quitReady = true;
  })();
  return shutdownPromise;
}

async function gracefulQuit() {
  if (quitting) return;
  await prepareShutdown();
  app.quit();
}

app.on('before-quit', (e) => {
  if (quitReady) return;
  e.preventDefault();
  gracefulQuit();
});

app.on('window-all-closed', () => {
  // closeAction=tray：不退出（窗口只是隐藏）；closeAction=quit：退出
  if (closeAction === 'quit') gracefulQuit();
});

app.on('activate', () => showMainWindow());

process.on('uncaughtException', (err) => {
  shellLog('error', `uncaughtException: ${err.stack || err.message}`);
});
process.on('unhandledRejection', (reason) => {
  shellLog('error', `unhandledRejection: ${reason}`);
});
