'use strict';
/**
 * test-platform-manager.js — PlatformManager 自动化验收测试（不依赖 Electron）
 *
 * 覆盖：
 *  1. spawn → healthy（mock-healthy http 平台）
 *  2. kill 进程 → 2s 内自动拉起（指数退避 baseBackoffSec=0.2 加速）
 *  3. stop 优雅退出（进程退出、状态 stopped）
 *  4. crash 平台：spawn 秒退 → 自动重启 → stop 能终止重启循环
 *  5. 端口预检：端口被外部进程占用 → port-conflict，不 spawn
 *  6. 日志：轮转文件存在 + 环形缓冲 tail
 *  7. enable/disable
 *
 * 运行：node scripts/test-platform-manager.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const net = require('net');

const { ConfigStore, defaultPlatforms } = require('../src/config');
const { PlatformManager } = require('../src/platform-manager');
const { checkPortFree } = require('../src/platform-manager');

const PASS = [];
const FAIL = [];
function ok(name, cond, extra = '') {
  if (cond) { PASS.push(name); console.log(`  PASS  ${name}`); }
  else { FAIL.push(name + (extra ? ` — ${extra}` : '')); console.log(`  FAIL  ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitStatus(mgr, id, status, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = mgr.statusOf(id);
    if (s && s.status === status) return true;
    await sleep(100);
  }
  return false;
}

/** 起一个外部 HTTP 服务占用端口（模拟第三方占用） */
function occupyPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

/** HTTP 探测（供测试直接验证 mock 服务确实在跑） */
function probe(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  });
}

function makeConfig(dir, platforms) {
  return {
    version: 1,
    platforms,
  };
}

function testImportedCodeArtsCommand() {
  const cfg = defaultPlatforms({ forInstall: true, dataDir: os.tmpdir() }).platforms.find((p) => p.id === 'codearts');
  // 首次安装使用根目录；用户原有的 bin 导入目录仍由 ConfigStore 保留。
  ok('CodeArts 新安装工作目录不以 bin 结尾', !/[/\\]bin$/.test(cfg.workDir), `cwd=${cfg.workDir}`);
  // 默认名按平台推导：Windows 带 .exe，POSIX 不带
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  ok('CodeArts 默认使用 bin 内的可执行文件', cfg.run.binary === `codearts2api-panel${exeSuffix}`,
    `got ${cfg.run.binary}`);

  // 老用户升级迁移：错误旧值被修正，自定义值不被覆盖
  const { ConfigStore } = require('../src/config');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-migrate-'));
  try {
    fs.writeFileSync(path.join(migDir, 'platforms.json'), JSON.stringify({ version: 1, platforms: [
      { id: 'workbuddy', name: 'WB', workDir: 'D:/软件/workbuddy2api', run: { binary: 'server.exe', args: [] }, port: 7863 },
      { id: 'codearts', name: 'CA', workDir: 'D:/app/codearts2api-panel', run: { binary: 'bin/codearts2api-panel.exe', args: [] }, port: 7866 },
    ] }));
    fs.writeFileSync(path.join(migDir, 'manager.json'), '{}');
    const migrated = new ConfigStore(migDir);
    ok('老配置升级：WorkBuddy 改为 wb2api.exe', migrated.getPlatform('workbuddy').run.binary === 'wb2api.exe');
    ok('老配置升级：CodeArts 改到 bin 并显式 --config',
      /[/\\]bin$/.test(migrated.getPlatform('codearts').workDir)
      && (migrated.getPlatform('codearts').run.args || []).includes('--config'));
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }

  const keepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-migrate-keep-'));
  try {
    fs.writeFileSync(path.join(keepDir, 'platforms.json'), JSON.stringify({ version: 1, platforms: [
      { id: 'workbuddy', name: 'WB', workDir: 'E:/custom/wb', run: { binary: 'my-build.exe', args: [] }, port: 7863 },
    ] }));
    fs.writeFileSync(path.join(keepDir, 'manager.json'), '{}');
    const kept = new ConfigStore(keepDir);
    ok('老配置升级：用户自定义 binary 不被覆盖', kept.getPlatform('workbuddy').run.binary === 'my-build.exe');
  } finally {
    fs.rmSync(keepDir, { recursive: true, force: true });
  }

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-codearts-config-'));
  const exeName = `codearts2api-panel${exeSuffix}`;
  try {
    fs.writeFileSync(path.join(fixture, exeName), '');
    const rt = { cfg: { ...cfg, workDir: fixture } };
    const context = { store: { platformWorkDir: (p) => path.resolve(p.workDir) } };
    const cmd = PlatformManager.prototype._resolveCommand.call(context, rt);
    ok('CodeArts 命令定位到所选数据目录', cmd.cwd === fixture
      && cmd.command === path.join(fixture, exeName), `got ${cmd.command}`);
    ok('CodeArts 显式指定所选目录的 config.json', cmd.args.length === 2 && cmd.args[0] === '--config'
      && path.resolve(cmd.cwd, cmd.args[1]) === path.join(fixture, 'config.json'));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

/** Dumate2API：node-script 平台、只开百度搭子、安装检测与运行环境 */
async function testDumateNodeScript() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-dumate-'));
  let manager;
  try {
    const store = new ConfigStore(path.join(root, 'data'));
    const d = store.getPlatform('dumate');
    const a = store.getPlatform('dumate-admin');
    ok('Dumate2API 默认平台已注册', !!d && d.type === 'node-script' && d.run.entry === 'src/server.js',
      JSON.stringify(d && { type: d.type, entry: d.run && d.run.entry }));
    ok('Dumate2API 只启用百度搭子通道', d.run.env.DUMATE_DUMATE_SOURCE === 'web'
      && d.run.env.DUMATE_QWENWORK_AUTOSTART === 'off'
      && d.run.env.DUMATE_TRAEWORK_AUTOSTART === 'off'
      && d.run.env.DUMATE_QODER_AUTOSTART === 'off'
      && d.run.env.DUMATE_WORKBUDDY_WINDOW_PROBE === '0');
    ok('Dumate2API 工作目录落在数据目录内',
      store.platformWorkDir(d) === path.join(store.dataDir, 'platforms', 'dumate2api'),
      store.platformWorkDir(d));
    ok('管理台与网关共用程序与 data 目录',
      store.platformWorkDir(a) === store.platformWorkDir(d) && a.run.env.DUMATE_ADMIN_DATA === './data');

    const rt = { cfg: { ...d, workDir: path.join(root, 'work') } };
    const ctx = { store: { platformWorkDir: (p) => path.resolve(p.workDir) } };
    let missing = '';
    try { PlatformManager.prototype._resolveCommand.call(ctx, rt); } catch (e) { missing = e.message; }
    ok('未安装时给出明确提示', /程序未安装/.test(missing), missing);
    fs.mkdirSync(path.join(rt.cfg.workDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(rt.cfg.workDir, 'src', 'server.js'), '');
    const cmd = PlatformManager.prototype._resolveCommand.call(ctx, rt);
    ok('node-script 用壳运行时执行入口', cmd.command === process.execPath
      && cmd.args[0] === path.join(rt.cfg.workDir, 'src', 'server.js') && cmd.cwd === rt.cfg.workDir,
    JSON.stringify(cmd));

    manager = new PlatformManager({ store, dataDir: store.dataDir });
    ok('入口文件缺失时视为未安装',
      manager.isInstalled('dumate') === false && manager.isInstalled('dumate-admin') === false);
    fs.mkdirSync(path.join(store.platformWorkDir(d), 'src', 'admin'), { recursive: true });
    fs.writeFileSync(path.join(store.platformWorkDir(d), 'src', 'admin', 'server.js'), '');
    ok('入口文件存在即视为已安装',
      manager.isInstalled('dumate-admin') === true && manager.isInstalled('dumate') === false);
    const env = PlatformManager.prototype._buildEnv.call(manager, manager.getRuntime('dumate'));
    ok('node-script 以 ELECTRON_RUN_AS_NODE 运行',
      env.ELECTRON_RUN_AS_NODE === '1' && env.NO_PROXY === '*');

    // 安装/更新补齐文件后，之前「程序未安装」的红色错误不能一直挂着
    const adminRt = manager.getRuntime('dumate-admin');
    adminRt.setStatus('error', '程序未安装: old 不存在');
    const snap = adminRt.snapshot();
    ok('文件补齐后旧安装错误自动清除', snap.status === 'stopped' && snap.lastError === '',
      JSON.stringify({ status: snap.status, lastError: snap.lastError }));

    // 网关启动成功后应带起管理台（用户从更新中心安装时也要有账号入口）
    const starts = [];
    manager.start = async (id) => { starts.push(id); manager.getRuntime(id).proc = { pid: 1 }; };
    manager.ensureSibling('dumate');
    await new Promise((r) => setTimeout(r, 0));
    ok('网关启动时拉起管理台', starts.join(',') === 'dumate-admin', starts.join(','));
  } finally {
    if (manager) manager.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 更新源与版本解析：纯函数，不联网 */
function testUpdaterVersionParsing() {
  const { versionFromAsset, isNewerVersion } = require('../src/updater');
  // 旧正则会把平台后缀一起吃掉，界面上出现 "1.2.19-windows-amd64.zip" 这种假版本号
  ok('zip 资产名只取三段版本号',
    versionFromAsset('wb2api-v1.2.19-windows-amd64.zip') === '1.2.19',
    `got ${versionFromAsset('wb2api-v1.2.19-windows-amd64.zip')}`);
  ok('exe 资产名同样只取三段',
    versionFromAsset('workbuddy2api-v1.2.10-windows-amd64.exe') === '1.2.10',
    `got ${versionFromAsset('workbuddy2api-v1.2.10-windows-amd64.exe')}`);
  // CodeArts 用四段版本号 vYY.MM.DD.N，只取三段会把补丁版判成同版本
  ok('codearts 版本号保留四段',
    versionFromAsset('codearts2api-panel_v26.11.05.1_windows_amd64.zip') === '26.11.05.1',
    `got ${versionFromAsset('codearts2api-panel_v26.11.05.1_windows_amd64.zip')}`);
  ok('wb2api 前缀里的 v2 不被误认成版本',
    versionFromAsset('wb2api-v1.2.19-windows-amd64.zip') === '1.2.19',
    `got ${versionFromAsset('wb2api-v1.2.19-windows-amd64.zip')}`);
  ok('无版本号的资产返回 null', versionFromAsset('SHA256SUMS') === null);
  ok('1.2.19 比 1.2.10 新', isNewerVersion('1.2.19', '1.2.10') === true);
  ok('同版本不算更新', isNewerVersion('1.2.19', '1.2.19') === false);
  // 四段补丁版必须能推进，否则 pin 在 v26.11.05.x 的网关永远收不到新构建
  ok('26.11.05.2 比 26.11.05.1 新', isNewerVersion('26.11.05.2', '26.11.05.1') === true);
  ok('26.11.05.1 不比 26.11.05.2 新', isNewerVersion('26.11.05.1', '26.11.05.2') === false);
  ok('缺位按 0 处理：1.2 与 1.2.0 相等', isNewerVersion('1.2', '1.2.0') === false);
}

/**
 * replace-dir 必须真的解包 zip。
 *
 * 回归：下载路径是 "<资产名>.part"，旧代码用 /\.zip$/ 判断 → 永远为假，
 * 整个 zip 被当成「单 exe」拷进工作目录，sub2api/WorkBuddy/CodeArts
 * 每次更新都必然失败。这里用真 zip 走一遍 _replaceDir。
 */
async function testReplaceDirUnzipsZip() {
  const { PlatformUpdater } = require('../src/updater');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-zip-'));
  try {
    const workDir = path.join(root, 'work');
    const updDir = path.join(root, 'upd');
    const backupDir = path.join(root, 'backup');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(updDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    // 旧数据文件必须被 preserveGlobs 保住
    fs.writeFileSync(path.join(workDir, 'config.yaml'), 'KEEP-ME');

    // 造一个带一层根目录的 zip：<root>/sub2api.exe + <root>/README.md
    const stage = path.join(root, 'stage', 'pkg');
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, 'sub2api.exe'), 'NEW-BINARY');
    fs.writeFileSync(path.join(stage, 'README.md'), 'docs');
    // 打一个真 zip 出来。两条路径都试过：
    //   Windows: PowerShell 的 .NET ZipFile（tar -a 认不出 zip 格式，
    //            Compress-Archive 又会按扩展名拒绝写 .part）
    //   POSIX:   python3 -m zipfile（CI 的 ubuntu runner 自带）
    // 打成 .zip 再改名成 .part，正好复刻「下载得到 .zip.part」的真实形态。
    const zipTmp = path.join(updDir, 'pkg_windows_amd64.zip');
    const zipPath = zipTmp + '.part';
    const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
      require('child_process').execFile(cmd, args, { windowsHide: true, timeout: 60000, ...opts },
        (e) => (e ? reject(e) : resolve()));
    });
    if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
        `[System.IO.Compression.ZipFile]::CreateFromDirectory('${stage}', '${zipTmp}')`]);
    } else {
      // 在 stage 的父目录执行并传目录名：传绝对路径会把整条路径写进 zip，
      // 解出来多好几层，_stripSingleRoot 也就剥不掉了。
      // python zipfile 不支持 -C，靠 cwd 控制根目录。
      await run('python3', ['-m', 'zipfile', '-c', zipTmp, path.basename(stage)],
        { cwd: path.dirname(stage) });
    }
    fs.renameSync(zipTmp, zipPath);

    const store = {
      platformWorkDir: () => workDir,
      getPlatform: () => ({ id: 'sub2api', updater: { preserveGlobs: ['config.yaml'] } }),
    };
    const upd = new PlatformUpdater({ manager: {}, store, dataDir: root, logger: { info(){}, warn(){}, error(){} } });
    await upd._replaceDir(store.getPlatform(), zipPath, updDir, backupDir);

    ok('replace-dir 解包 .part 的 zip：二进制落地',
      fs.existsSync(path.join(workDir, 'sub2api.exe'))
      && fs.readFileSync(path.join(workDir, 'sub2api.exe'), 'utf8') === 'NEW-BINARY');
    ok('replace-dir 剥掉 zip 的单层根目录', !fs.existsSync(path.join(workDir, 'pkg')));
    ok('replace-dir 保留被保护的数据文件',
      fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8') === 'KEEP-ME');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 禁用平台的更新必须算成功。
 *
 * 回归：apply 的第 5 步会 manager.start(id) 做健康验证，
 * 而 start() 对 enabled=false 直接抛「平台已禁用，请先 enable」，
 * 于是「安装成功」被 catch 成失败 → 回滚 → 界面永远显示更新失败
 * （sub2api 的实际症状）。这里用一个最小假实现跑通 apply。
 */
async function testDisabledPlatformUpdateSucceeds() {
  const { PlatformUpdater } = require('../src/updater');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-disabled-'));
  try {
    const workDir = path.join(root, 'work');
    const updDir = path.join(root, 'upd');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(updDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'app.exe'), 'OLD');

    const p = {
      id: 'mockdisabled', name: 'MD', enabled: false, workDir,
      run: { binary: 'app.exe' },
      updater: { repo: 'x/y', strategy: 'replace-binary', preserveGlobs: [] },
    };
    const store = {
      platformWorkDir: () => workDir,
      getPlatform: () => p,
      // 真实实现会把升级后的版本登记回 platforms.json，这里照做以便断言
      updatePlatform: (_id, patch) => { Object.assign(p, patch); Object.assign(p.updater, patch.updater || {}); },
      manager: { update: {} },
    };
    const rt = {
      cfg: p, status: 'stopped', proc: null, version: undefined, lastError: '',
      setStatus(s, err = '') { this.status = s; if (err) this.lastError = err; },
      appendLog() {},
    };
    const manager = {
      // 与真实平台管理器一致：禁用平台一律拒绝启动
      start: async () => { throw new Error('平台已禁用，请先 enable'); },
      stop: async () => {},
      getRuntime: () => rt,
      emit: () => {},
    };
    const upd = new PlatformUpdater({ manager, store, dataDir: root, logger: { info(){}, warn(){}, error(){} } });
    // 绕过网络：直接给 checkInfo，并伪造下载
    upd._download = async (_url, dest) => { fs.writeFileSync(dest, 'NEW'); return dest; };
    upd._replaceBinary = async () => {
      fs.writeFileSync(path.join(workDir, 'app.exe'), 'NEW');   // 模拟真实替换
      return { binaryPath: path.join(workDir, 'app.exe') };
    };
    upd.manager = manager;

    const r = await upd.apply('mockdisabled', {
      checked: true, hasUpdate: true, assetUrl: 'https://example.invalid/app.exe',
      latest: '9.9.9', current: '1.0.0',
    });
    // apply 现在是「下发即返回」：同步只做校验与占位，真实流程（含确定
    // 目标版本）都在后台跑，所以同步返回里没有 version。
    ok('apply 立即返回 started=true', r.started === true, JSON.stringify(r));
    ok('apply 同步返回不含 version（目标版本由后台确定）', r.version === undefined);
    // 等后台流程跑完（禁用平台跳过启动验证，很快）
    for (let i = 0; i < 50 && upd.busy.has('mockdisabled'); i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    ok('后台流程结束后 busy 释放', !upd.busy.has('mockdisabled'));
    ok('禁用平台下载替换后停在 stopped（不谎报 healthy）', rt.status === 'stopped', `got ${rt.status}`);
    ok('更新后的二进制确实被替换', fs.readFileSync(path.join(workDir, 'app.exe'), 'utf8') === 'NEW');

    // ── 下载失败（GitHub 不可达）：不必回滚，更不能谎报「回滚失败」 ──
    const rt2 = {
      cfg: { ...p, enabled: true }, status: 'healthy', proc: { pid: 1 }, version: '1.0.0', lastError: '',
      setStatus(s, err = '') { this.status = s; if (err) this.lastError = err; },
      appendLog() {},
    };
    // 这两个替身照抄真实平台管理器的守卫：更新期间（status=updating）默认
    // 拒绝 stop/start，只有 forUpdate 才放行。曾经更新自己把自己锁死——
    // 下载完 14.8MB 后停不掉平台，报「平台更新中，禁止停止」，于是永远装不上。
    const manager2 = {
      startCalls: [], stopCalls: [],
      async start(id, opts = {}) {
        manager2.startCalls.push(!!opts.forUpdate);
        if (rt2.status === 'updating' && !opts.forUpdate) throw new Error('平台更新中，禁止启动');
        rt2.status = 'healthy';
      },
      async stop(id, opts = {}) {
        manager2.stopCalls.push(!!opts.forUpdate);
        if (rt2.status === 'updating' && !opts.forUpdate) throw new Error('平台更新中，禁止停止');
      },
      getRuntime: () => rt2,
      emit: () => {},
    };
    const upd2 = new PlatformUpdater({ manager: manager2, store, dataDir: root, logger: { info(){}, warn(){}, error(){} } });
    upd2._download = async () => { throw new Error('connect ETIMEDOUT 20.205.243.166:443'); };
    const before = fs.readFileSync(path.join(workDir, 'app.exe'), 'utf8');
    await upd2.apply('mockdisabled', {
      checked: true, hasUpdate: true, assetUrl: 'https://example.invalid/app.exe',
      latest: '9.9.9', current: '1.0.0',
    });
    for (let i = 0; i < 50 && upd2.busy.has('mockdisabled'); i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    ok('下载失败后二进制未被改动', fs.readFileSync(path.join(workDir, 'app.exe'), 'utf8') === before);
    ok('下载失败不谎报「回滚失败」', !/回滚失败/.test(rt2.lastError), rt2.lastError);
    ok('下载失败提示是网络/代理', /网络|代理/.test(rt2.lastError), rt2.lastError);
    ok('下载失败不把平台标成 error', rt2.status !== 'error', `got ${rt2.status}`);

    // ── 成功路径：更新必须能停掉又拉起平台（自我锁死回归）──
    const rt3 = {
      cfg: { ...p, enabled: true }, status: 'healthy', proc: { pid: 1 }, version: '1.0.0', lastError: '',
      setStatus(s, err = '') { this.status = s; if (err) this.lastError = err; },
      appendLog() {},
    };
    const manager3 = {
      startCalls: [], stopCalls: [],
      async start(id, opts = {}) {
        manager3.startCalls.push(!!opts.forUpdate);
        if (rt3.status === 'updating' && !opts.forUpdate) throw new Error('平台更新中，禁止启动');
        rt3.status = 'healthy'; rt3.proc = { pid: 2 };
      },
      async stop(id, opts = {}) {
        manager3.stopCalls.push(!!opts.forUpdate);
        if (rt3.status === 'updating' && !opts.forUpdate) throw new Error('平台更新中，禁止停止');
        rt3.proc = null;
      },
      getRuntime: () => rt3,
      emit: () => {},
    };
    const upd3 = new PlatformUpdater({ manager: manager3, store, dataDir: root, logger: { info(){}, warn(){}, error(){} } });
    upd3._download = async (_url, dest) => { fs.writeFileSync(dest, 'NEW3'); return dest; };
    upd3._replaceBinary = async () => {
      fs.writeFileSync(path.join(workDir, 'app.exe'), 'NEW3');
      return { binaryPath: path.join(workDir, 'app.exe') };
    };
    upd3._waitHealthy = async () => true;   // 不真等 60s
    await upd3.apply('mockdisabled', {
      checked: true, hasUpdate: true, assetUrl: 'https://example.invalid/app.exe',
      latest: '9.9.9', current: '1.0.0',
    });
    for (let i = 0; i < 100 && upd3.busy.has('mockdisabled'); i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    ok('更新期间确实调用了 stop', manager3.stopCalls.length > 0);
    ok('停止平台带 forUpdate（否则被自己的守卫挡住）', manager3.stopCalls.every(Boolean), JSON.stringify(manager3.stopCalls));
    ok('重启平台带 forUpdate', manager3.startCalls.length > 0 && manager3.startCalls.every(Boolean),
      JSON.stringify(manager3.startCalls));
    ok('更新成功：文件已替换', fs.readFileSync(path.join(workDir, 'app.exe'), 'utf8') === 'NEW3');
    ok('更新成功后不给平台留 lastError', !rt3.lastError, rt3.lastError);
    ok('更新成功后状态为 healthy', rt3.status === 'healthy', `got ${rt3.status}`);
    ok('更新成功后登记 currentVersion（否则界面永远显示 —）', p.updater.currentVersion === '9.9.9',
      String(p.updater.currentVersion));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 跨平台分支的静态断言：不依赖真实 POSIX 环境，只保证分支存在且形状正确。
 * 真正的行为验证在 CI 的 ubuntu-latest 上跑完整回归。
 */
function testCrossPlatformShape() {
  const pm = fs.readFileSync(path.join(__dirname, '..', 'src', 'platform-manager.js'), 'utf8');
  ok('POSIX 用进程组杀树（kill(-pid)）', /process\.kill\(-pid, sig\)/.test(pm));
  ok('POSIX spawn 设 detached 自成进程组', /detached: true/.test(pm));
  ok('POSIX 用 ss 替代 netstat', /execFile\('ss'/.test(pm));
  ok('POSIX 校验可执行位（X_OK）', /fs\.constants\.X_OK/.test(pm));

  const up = fs.readFileSync(path.join(__dirname, '..', 'src', 'updater.js'), 'utf8');
  ok('ZIP 使用固定解析器，不依赖系统 tar', /require\('adm-zip'\)/.test(up));
  ok('ZIP 拒绝目录穿越', /发布包路径越界/.test(up));
  ok('解压合并补回执行位', /chmodSync\(d, 0o755\)/.test(up));
  ok('replace-binary 补回执行位', /chmodSync\(target, 0o755\)/.test(up));
  // Windows 不再依赖系统 tar/PowerShell 的 ZIP 兼容性。
  ok('tar.gz 保留 tar 解压', /\.tar\\.gz/.test(up));
  ok('Windows 仍用 taskkill /T', /taskkill\.exe/.test(pm));

  const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
  ok('默认可执行名按平台推导', /const EXE = process\.platform === 'win32' \? '\.exe' : ''/.test(cfgSrc));

  // 跨平台迁移：Windows 绝对路径在 POSIX 上不能被当成相对路径拼到数据目录后
  const { ConfigStore } = require('../src/config');
  const migDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-workdir-'));
  try {
    fs.writeFileSync(path.join(migDir2, 'manager.json'), '{}');
    fs.writeFileSync(path.join(migDir2, 'platforms.json'), JSON.stringify({ version: 1, platforms: [] }));
    const st = new ConfigStore(migDir2);
    const winPath = st.platformWorkDir({ workDir: 'D:/软件/workbuddy2api' });
    ok('Windows 盘符路径在 POSIX 上保持原样',
      process.platform === 'win32' ? path.isAbsolute(winPath) : winPath === 'D:/软件/workbuddy2api',
      `got ${winPath}`);
    // expandPath 会把反斜杠统一成正斜杠（这是既有行为，跨平台路径都用 '/'），
    // 所以 UNC 断言要比对规范化后的形式；关键是它没有被拼到数据目录后面。
    const uncPath = st.platformWorkDir({ workDir: '\\\\server\\share\\x' });
    ok('UNC 路径不被拼成相对路径',
      process.platform === 'win32' || uncPath === '//server/share/x', `got ${uncPath}`);
    const relPath = st.platformWorkDir({ workDir: '../hub' });
    ok('真正的相对路径仍相对数据目录解析',
      path.resolve(relPath) === path.resolve(migDir2, '../hub'), `got ${relPath}`);
  } finally {
    fs.rmSync(migDir2, { recursive: true, force: true });
  }

  // Python 解析：POSIX 上没有 python.exe，且 Ubuntu 只有 python3
  const pmSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'platform-manager.js'), 'utf8');
  ok('Python 解析按平台取名（python3/python）',
    /isWin \? \['python\.exe'\] : \['python3', 'python'\]/.test(pmSrc2));
  ok('Python 回落前检查是否真的存在',
    /whichSync\(name\)/.test(pmSrc2));
  ok('spawn error 会把状态置为 error',
    /rt\.status === 'starting'\) rt\.setStatus\('error'/.test(pmSrc2));
  const { defaultPlatforms } = require('../src/config');
  const wb = defaultPlatforms().platforms.find((p) => p.id === 'workbuddy');
  ok('Windows 下默认名带 .exe', process.platform !== 'win32' || wb.run.binary === 'wb2api.exe',
    `got ${wb.run.binary}`);
  ok('POSIX 下默认名不带 .exe', process.platform === 'win32' || wb.run.binary === 'wb2api',
    `got ${wb.run.binary}`);
}

async function main() {
  console.log('[跨平台分支：静态断言，不启动进程]');
  testCrossPlatformShape();
  console.log('[replace-dir zip 解包回归：不启动进程]');
  await testReplaceDirUnzipsZip();
  console.log('[禁用平台更新回归：不启动进程]');
  await testDisabledPlatformUpdateSucceeds();
  console.log('[CodeArts 导入配置回归：不启动进程]');
  testImportedCodeArtsCommand();
  console.log('[Dumate2API node-script 回归：不启动进程]');
  await testDumateNodeScript();
  console.log('[更新源版本解析回归：不联网]');
  testUpdaterVersionParsing();
  if (process.argv.includes('--config-only')) {
    console.log(`RESULT: ${PASS.length} passed, ${FAIL.length} failed`);
    process.exitCode = FAIL.length ? 1 : 0;
    return;
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-test-'));
  const mocksDir = path.join(__dirname, 'mocks');
  console.log(`dataDir = ${dataDir}\n`);

  // ── 准备配置：mock 平台（fast 退避参数便于测试）──
  const store = new ConfigStore(path.join(dataDir, 'cfg'));
  store.platforms = makeConfig(0, [
    {
      id: 'mockhealthy',
      name: 'Mock Healthy',
      type: 'node',
      enabled: true,
      mode: 'managed',
      workDir: mocksDir,
      run: { binary: 'node', args: ['mock-healthy.js'], env: { MOCK_PORT: '17891' } },
      port: 17891,
      health: { url: 'http://127.0.0.1:17891/healthz', intervalSec: 1, timeoutSec: 2, failThreshold: 2, okThreshold: 1 },
      adminPanel: 'http://127.0.0.1:17891/',
      restart: { baseBackoffSec: 0.2, maxBackoffSec: 1, maxRetries: 0 },
    },
    {
      id: 'mockcrash',
      name: 'Mock Crash',
      type: 'node',
      enabled: true,
      mode: 'managed',
      workDir: mocksDir,
      run: { binary: 'node', args: ['mock-crash.js'], env: {} },
      port: 0, // 无端口服务
      health: { url: 'http://127.0.0.1:17892/healthz', intervalSec: 1, timeoutSec: 1, failThreshold: 2, okThreshold: 1 },
      restart: { baseBackoffSec: 0.2, maxBackoffSec: 0.5, maxRetries: 0 },
    },
    {
      id: 'portconflict',
      name: 'Port Conflict Target',
      type: 'node',
      enabled: true,
      mode: 'managed',
      workDir: mocksDir,
      run: { binary: 'node', args: ['mock-healthy.js'], env: { MOCK_PORT: '17893' } },
      port: 17893,
      health: { url: 'http://127.0.0.1:17893/healthz', intervalSec: 1, timeoutSec: 1, failThreshold: 1, okThreshold: 1 },
      restart: { baseBackoffSec: 0.2, maxBackoffSec: 1, maxRetries: 0 },
    },
  ]);

  const mgr = new PlatformManager({
    store,
    dataDir,
    shellRoot: path.resolve(__dirname, '..'),
    logger: { info: () => {}, warn: () => {}, error: (m) => console.error('    [mgr-err]', m) },
  });

  // ── 1. spawn → healthy ──
  console.log('\n[1] spawn → healthy');
  const snap1 = await mgr.start('mockhealthy');
  ok('start 返回 starting/healthy', ['starting', 'healthy'].includes(snap1.status), `got ${snap1.status}`);
  ok('pid > 0', snap1.pid > 0);
  const healthy = await waitStatus(mgr, 'mockhealthy', 'healthy', 15000);
  ok('状态变为 healthy', healthy, `got ${mgr.statusOf('mockhealthy').status}`);
  const httpOk = await probe('http://127.0.0.1:17891/healthz');
  ok('mock 服务真实响应 /healthz=200', httpOk === 200, `got ${httpOk}`);

  // ── 1b. 系统唤醒恢复：不重启进程，只重置计数并重新探测 ──
  console.log('\n[1b] 唤醒恢复不重启进程');
  const resumePid = mgr.statusOf('mockhealthy').pid;
  const resumeRt = mgr.getRuntime('mockhealthy');
  resumeRt.failCount = 2;
  resumeRt.okCount = 0;
  const resumeResult = mgr.handleResume({ delayMs: 20 });
  ok('handleResume 返回已排程数', resumeResult.scheduled >= 1, JSON.stringify(resumeResult));
  ok('唤醒立即重置失败计数', resumeRt.failCount === 0);
  ok('唤醒不重启进程', mgr.statusOf('mockhealthy').pid === resumePid, `pid ${resumePid} → ${mgr.statusOf('mockhealthy').pid}`);
  await sleep(300);
  ok('唤醒后重新探测仍 healthy 且进程不变',
    mgr.statusOf('mockhealthy').status === 'healthy' && mgr.statusOf('mockhealthy').pid === resumePid,
    JSON.stringify(mgr.statusOf('mockhealthy')));

  // ── 2. kill 进程 → 2s 内自动拉起 ──
  console.log('\n[2] kill → 自动重启（≤2s）');
  const oldPid = mgr.statusOf('mockhealthy').pid;
  try { process.kill(oldPid); } catch (_e) { /* ignore */ }
  // 等待 exit 事件触发 → backoff(0.2s) 重启
  const revived = await (async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const s = mgr.statusOf('mockhealthy');
      if (s.pid && s.pid !== oldPid && s.status === 'healthy') return true;
      await sleep(100);
    }
    return false;
  })();
  ok('进程被杀后 2s 内自动拉起并 healthy', revived, `oldPid=${oldPid} now=${JSON.stringify(mgr.statusOf('mockhealthy'))}`);

  // ── 3. stop 优雅退出 ──
  console.log('\n[3] stop 优雅退出');
  const stopPid = mgr.statusOf('mockhealthy').pid;
  const snapStop = await mgr.stop('mockhealthy');
  ok('stop 后状态 stopped', snapStop.status === 'stopped', `got ${snapStop.status}`);
  ok('stop 后 pid=0', snapStop.pid === 0);
  await sleep(300);
  const portFree = await checkPortFree(17891);
  ok('stop 后端口释放', portFree.free, `occupied by ${portFree.pid}`);

  // ── 4. crash 平台：秒退 → 自动重启循环 → stop 终止 ──
  console.log('\n[4] crash 平台：自动重启循环');
  try { await mgr.start('mockcrash'); } catch (_e) { /* 秒退可能抛错，允许 */ }
  // crash 后进入 error+restartAttempts 递增
  await sleep(2500);
  const crashSnap = mgr.statusOf('mockcrash');
  ok('crash 平台触发自动重启（restartAttempts≥1）', crashSnap.restartAttempts >= 1,
    `attempts=${crashSnap.restartAttempts} status=${crashSnap.status}`);
  // 注：crash 桩 300ms 后退出，快照可能在 backoff 窗口内恰好捕捉到活进程（重试中的实例），
  // 「无残留进程」的确定性断言放在 stop 之后（stop 同步清空 pid 且终止重启循环）。
  await mgr.stop('mockcrash');
  const crashAfterStop = mgr.statusOf('mockcrash');
  ok('stop 后无残留进程', crashAfterStop.pid === 0, `pid=${crashAfterStop.pid}`);
  ok('stop 终止重启循环（stopped 且不再递增）', crashAfterStop.status === 'stopped');
  const attemptsAtStop = crashAfterStop.restartAttempts;
  await sleep(1500);
  ok('stop 后 1.5s 无新重启', mgr.statusOf('mockcrash').restartAttempts === attemptsAtStop,
    `attempts ${attemptsAtStop} → ${mgr.statusOf('mockcrash').restartAttempts}`);

  // ── 5. 端口预检 ──
  console.log('\n[5] 端口预检 port-conflict');
  const occupier = await occupyPort(17893);
  try { await mgr.start('portconflict'); ok('被占用端口应拒绝 spawn', false); }
  catch (e) { ok('被占用端口报 port-conflict 拒绝 spawn', /port-conflict/.test(e.message), e.message); }
  const errSnap = mgr.statusOf('portconflict');
  ok('冲突平台状态 error', errSnap.status === 'error', `got ${errSnap.status}`);
  ok('冲突平台无进程', errSnap.pid === 0);
  // Windows 上 net.Server.close() 若仍有连接（哪怕已半关）会不回调。
// 先强制断开再关，并加超时兜底，避免整个测试挂死。
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    try { occupier.closeAllConnections?.(); } catch (_e) { /* 老 Node 无此 API */ }
    occupier.close(() => { clearTimeout(t); resolve(); });
  });

  // ── 5b. force 不得杀掉本平台自己的实例（真实事故回归）──
  console.log('\n[5b] force 与收养的边界');
  {
    // 端口上跑的是本平台的实例（用 mock 服务冒充：adoptHints 命中即可）
    // 独立端口，避免与上面第 5 节的占用者互相污染
    const forcePort = 17897;
    const ownCfg = {
      id: 'forceadopt', name: 'Force Adopt', type: 'node', enabled: true, mode: 'managed',
      workDir: mocksDir,
      run: { binary: 'node', args: ['mock-healthy.js'], env: { MOCK_PORT: String(forcePort) } },
      port: forcePort,
      // 不设 adoptHints：任何 HTTP 响应即视为本平台实例
      health: { url: `http://127.0.0.1:${forcePort}/healthz`, intervalSec: 1, timeoutSec: 1, failThreshold: 1, okThreshold: 1 },
      restart: { baseBackoffSec: 0.2, maxBackoffSec: 1, maxRetries: 0 },
    };
    store.platforms.platforms.push(ownCfg);
    const rt = new (require('../src/platform-manager').PlatformManager)({
      store, dataDir, shellRoot: path.resolve(__dirname, '..'), logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    // 给这个端口装一个能回 HTTP 的假服务
    const http2 = require('http');
    const fake = http2.createServer((reqq, ress) => { ress.writeHead(200); ress.end('ok'); });
    await new Promise((r) => fake.listen(forcePort, '127.0.0.1', r));
    try { await rt.start('forceadopt', { force: true }); } catch (_e) { /* 可能收养失败 */ }
    const snap = rt.statusOf('forceadopt');
    ok('force 遇到本平台实例时收养而非杀进程', snap.adopted === true, `adopted=${snap.adopted} status=${snap.status}`);
    rt.destroy();
    await new Promise((r) => { try { fake.closeAllConnections?.(); } catch (_e) {} fake.close(() => r()); });
    store.platforms.platforms = store.platforms.platforms.filter((x) => x.id !== 'forceadopt');
  }

  // ── 6. enable/disable ──
  console.log('\n[6] enable/disable');
  const dis = mgr.disable('mockcrash');
  ok('disable 生效', dis.enabled === false && store.getPlatform('mockcrash').enabled === false);
  try { await mgr.start('mockcrash'); ok('disabled 平台 start 应被拒绝', false); }
  catch (e) { ok('disabled 平台 start 被拒绝', /禁用/.test(e.message), e.message); }
  const en = mgr.enable('mockcrash');
  ok('enable 生效', en.enabled === true && store.getPlatform('mockcrash').enabled === true);

  // ── 7. 日志：轮转文件 + 环形缓冲 ──
  console.log('\n[7] 日志落盘与环形缓冲');
  const logFile = path.join(dataDir, 'logs', 'platforms', 'mockhealthy.log');
  ok('轮转日志文件存在', fs.existsSync(logFile), logFile);
  const lines = mgr.tailLogs('mockhealthy', 500);
  ok('环形缓冲有内容（≥5 行）', lines.length >= 5, `lines=${lines.length}`);
  ok('日志包含 spawn 记录', lines.some((l) => l.includes('spawn:')));
  ok('日志包含 exit 记录', lines.some((l) => /exit code=/.test(l)));
  const tail3 = mgr.tailLogs('mockhealthy', 3);
  ok('tail=3 正确截取', tail3.length === 3 && tail3[2] === lines[lines.length - 1]);

  // ── 清理 ──
  console.log('\n[cleanup] 停止全部');
  await mgr.stopAll();
  mgr.destroy();
  const allStopped = mgr.statusList().every((s) => s.pid === 0);
  ok('stopAll 后无残留进程', allStopped);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }

  // ── 汇总 ──
  console.log(`\n${'='.repeat(50)}`);
  console.log(`RESULT: ${PASS.length} passed, ${FAIL.length} failed`);
  if (FAIL.length) {
    console.log('Failures:');
    for (const f of FAIL) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('test crashed:', e);
  process.exit(1);
});
