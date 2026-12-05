'use strict';
// 只在 Electron 替身和随机本机端口上验证退出，不操作用户的平台进程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { ApiServer } = require('../src/api-server');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function within(promise, ms = 500) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('退出清理超时')), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

function shellHarness({ platformGate, apiGate, failTunnel = false } = {}) {
  const mainFile = path.resolve(__dirname, '../src/main.js');
  const realRequire = createRequire(mainFile);
  const calls = [];
  const windows = [];
  const app = new EventEmitter();
  const state = { exited: false, lockHeld: true, quitCalls: 0, stopCalls: 0, menu: null, beforeInstall: null };
  const ready = deferred();
  app.requestSingleInstanceLock = () => true;
  app.whenReady = () => ready.promise;
  app.getVersion = () => '0.0.0';
  app.quit = () => {
    state.quitCalls++;
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    app.emit('before-quit', event);
    if (event.prevented) return;
    for (const win of windows.filter((item) => !item.isDestroyed())) win.close();
    if (windows.some((win) => !win.isDestroyed())) return;
    state.exited = true;
    state.lockHeld = false;
  };
  class Window extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.shows = 0;
      this.hides = 0;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    loadURL() { return Promise.resolve(); }
    show() { this.shows++; }
    focus() {}
    hide() { this.hides++; }
    close() {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit('close', event);
      if (event.prevented) return;
      this.destroyed = true;
      this.emit('closed');
      if (windows.every((win) => win.isDestroyed())) app.emit('window-all-closed');
    }
  }
  const electron = {
    app, BrowserWindow: Window,
    Menu: { setApplicationMenu() {}, buildFromTemplate: (items) => items },
    nativeImage: { createFromDataURL: (url) => url },
    Tray: class {
      setToolTip() {}
      on() {}
      setContextMenu(menu) { state.menu = menu; }
      destroy() { calls.push('tray:destroy'); }
    },
    powerSaveBlocker: { start: () => 1, stop: () => calls.push('awake:stop') },
  };
  const trayModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(path.dirname(mainFile), 'tray.js'), 'utf8'), {
    require: (id) => id === 'electron' ? electron : realRequire(id),
    module: trayModule, exports: trayModule.exports, Buffer,
  });
  const context = vm.createContext({
    require: (id) => {
      if (id === 'electron') return electron;
      if (id === './tray') return trayModule.exports;
      if (id === 'electron-updater') return { autoUpdater: new EventEmitter() };
      if (id === './self-updater') return { SelfUpdater: class {
        constructor(_, options) { state.beforeInstall = options.beforeInstall; }
      } };
      return realRequire(id);
    },
    __dirname: path.dirname(mainFile), Buffer, URL, console: { log() {}, error() {} },
    process: Object.assign(new EventEmitter(), { env: {}, platform: process.platform }),
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  vm.runInContext(fs.readFileSync(mainFile, 'utf8'), context, { filename: mainFile });
  const manager = new EventEmitter();
  let pid = 123;
  manager.statusList = () => [{ id: 'test', pid, status: pid ? 'healthy' : 'stopped' }];
  manager.stopAll = async () => {
    state.stopCalls++;
    calls.push('platform:stop');
    if (platformGate) await platformGate.promise;
    pid = 0;
  };
  context.testDeps = {
    manager,
    tunnelManager: {
      hasActiveProcesses: () => false,
      stopAll: async () => {
        calls.push('tunnel:stop');
        if (failTunnel) throw new Error('测试隧道停止失败');
      },
    },
    api: { close: async () => { calls.push('api:close'); if (apiGate) await apiGate.promise; } },
    store: { manager: { general: {}, manager: {}, update: {} }, getPlatform: () => ({ name: '测试' }) },
  };
  vm.runInContext('({ manager, tunnelManager, api, store } = testDeps); uiIndexHtml = () => ({ placeholder: true }); createMainWindow();', context);
  const exitFromTray = () => {
    vm.runInContext('tray = createTray({ manager, store, showMainWindow, appQuit: () => app.quit() });', context);
    return state.menu.at(-1).click();
  };
  return { context, app, state, calls, windows, manager, ready, exitFromTray };
}

async function main() {
  const failures = [];
  async function test(name, run) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.message}`); }
  }

  await test('普通关闭仍隐藏到托盘', async () => {
    const h = shellHarness();
    h.windows[0].close();
    assert.equal(h.windows[0].hides, 1);
    assert.equal(h.state.stopCalls, 0);
    assert.equal(h.state.lockHeld, true);
  });

  await test('托盘只委托统一退出，不自行预停平台', async () => {
    const h = shellHarness();
    h.context.testQuit = () => h.calls.push('quit:requested');
    vm.runInContext('createTray({ manager, store, showMainWindow, appQuit: testQuit });', h.context);
    await h.state.menu.at(-1).click();
    assert.equal(h.state.stopCalls, 0);
    assert.deepEqual(h.calls, ['quit:requested']);
  });

  await test('托盘退出即使平台已停止也释放单实例锁', async () => {
    const h = shellHarness();
    await h.manager.stopAll();
    h.calls.length = 0;
    h.state.stopCalls = 0;
    await h.exitFromTray();
    await new Promise(setImmediate);
    assert.equal(h.state.exited, true);
    assert.equal(h.state.lockHeld, false);
    assert.equal(h.state.stopCalls, 1);
    assert.deepEqual(h.calls, ['tunnel:stop', 'platform:stop', 'api:close', 'tray:destroy']);
  });

  await test('退出后启动就绪回调不再初始化服务', async () => {
    const h = shellHarness();
    h.exitFromTray();
    await new Promise(setImmediate);
    h.context.initialized = false;
    vm.runInContext('applyKeepAwake = () => { initialized = true; };', h.context);
    h.ready.resolve();
    await new Promise(setImmediate);
    assert.equal(h.context.initialized, false);
    assert.equal(h.state.exited, true);
  });

  await test('平台停止未完成前保留壳进程，完成后再关闭 API', async () => {
    const gate = deferred();
    const h = shellHarness({ platformGate: gate });
    try {
      h.exitFromTray();
      await new Promise(setImmediate);
      assert.deepEqual(h.calls, ['tunnel:stop', 'platform:stop']);
      assert.equal(h.state.exited, false);
      h.app.quit();
      assert.equal(h.state.exited, false);
      assert.equal(h.state.stopCalls, 1);
    } finally {
      gate.resolve();
      await new Promise(setImmediate);
    }
    assert.equal(h.state.exited, true);
    assert.deepEqual(h.calls, ['tunnel:stop', 'platform:stop', 'api:close', 'tray:destroy']);
  });

  await test('重复退出等待同一次清理，二次启动不重开窗口', async () => {
    const gate = deferred();
    const h = shellHarness({ apiGate: gate });
    try {
      h.exitFromTray();
      await new Promise(setImmediate);
      assert.ok(h.calls.includes('api:close'));
      const shows = h.windows[0].shows;
      h.app.emit('second-instance');
      h.windows[0].emit('ready-to-show');
      assert.equal(h.windows[0].shows, shows, '清理中不能重新显示主窗口');
      h.app.quit();
      assert.equal(h.state.exited, false, '清理结束前不能真正退出');
      assert.equal(h.state.stopCalls, 1);
    } finally {
      gate.resolve();
      await new Promise(setImmediate);
    }
    assert.equal(h.state.exited, true);
  });

  await test('单个清理失败不跳过平台和 API 收尾', async () => {
    const h = shellHarness({ failTunnel: true });
    await h.exitFromTray();
    await new Promise(setImmediate);
    assert.ok(h.calls.includes('platform:stop'));
    assert.ok(h.calls.includes('api:close'));
    assert.equal(h.state.exited, true);
  });

  await test('自更新安装前复用退出收尾，不提前调用 app.quit', async () => {
    const h = shellHarness();
    vm.runInContext('tray = createTray({ manager, store, showMainWindow, appQuit: () => app.quit() }); setupSelfUpdater();', h.context);
    await h.state.beforeInstall();
    assert.deepEqual(h.calls, ['tunnel:stop', 'platform:stop', 'api:close', 'tray:destroy']);
    assert.equal(h.state.quitCalls, 0);
    h.app.quit();
    assert.equal(h.state.exited, true);
    assert.equal(h.state.stopCalls, 1);
  });

  await test('API 关闭主动断开 SSE 并注销日志监听', async () => {
    let subscribed = false;
    const unsubscribed = deferred();
    const manager = new EventEmitter();
    manager.getRuntime = () => ({ ring: { size: 0, tail: () => [] } });
    manager.onLog = () => {
      subscribed = true;
      return () => { subscribed = false; unsubscribed.resolve(); };
    };
    const api = new ApiServer({
      manager, store: { getPlatform: () => null },
      aliasSync: { start() {}, request() {}, close: async () => {} },
    });
    api.startAliasSync();
    await api.listen('127.0.0.1:0');
    let request;
    let closed;
    try {
      await new Promise((resolve, reject) => {
        request = http.get(`http://127.0.0.1:${api.server.address().port}/api/platforms/test/logs/stream`, (response) => {
          response.on('error', () => {});
          response.once('data', resolve);
        });
        request.on('error', reject);
      });
      assert.equal(subscribed, true);
      closed = api.close();
      await within(closed);
      await within(unsubscribed.promise);
      assert.equal(subscribed, false);
      assert.equal(manager.listenerCount('status'), 0);
    } finally {
      request?.destroy();
      api.server.closeAllConnections();
      if (closed) await closed;
      else await api.close();
    }
  });

  if (failures.length) throw new Error(`${failures.length} 项退出回归失败`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
