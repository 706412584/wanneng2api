'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { ConfigStore } = require('../src/config');
const { PlatformManager } = require('../src/platform-manager');
const { PlatformUpdater } = require('../src/updater');

async function main() {
  process.env.WANNENG_DISABLE_SYSTEM_MAGPIE = '1';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-install-test-'));
  const archive = path.join(root, 'gateway.zip');
  const stage = path.join(root, 'package');
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, 'README.md'), 'test package');
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  zip.addLocalFile(path.join(stage, 'README.md'));
  zip.writeZip(archive);
  const payload = fs.readFileSync(archive);
  const digest = crypto.createHash('sha256').update(payload).digest('hex');
  let assetRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/release') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ tag_name: 'v1.0.0', assets: [{ name: 'gateway.zip', browser_download_url: 'http://unused', size: payload.length, digest: `sha256:${digest}` }] }));
      return;
    }
    if (req.url === '/asset') { assetRequests++; res.end(payload); return; }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let manager;
  try {
    const store = new ConfigStore(path.join(root, 'data'));
    const gatewayDefaults = store.platforms.platforms.filter((p) => ['workbuddy', 'codearts', 'loomy', 'lingxi'].includes(p.id));
    assert(gatewayDefaults.every((p) => p.workDir.startsWith(store.dataDir) && p.mode === 'managed'), '新默认不能使用开发机路径');
    assert.strictEqual(store.getPlatform('workbuddy').updater.repo, '706412584/workbuddy2api');
    assert.strictEqual(store.getPlatform('codearts').updater.repo, '706412584/codearts2api-panel');
    assert.strictEqual(store.getPlatform('workbuddy').updater.strategy, 'replace-dir');
    const dumate = store.getPlatform('dumate');
    assert.strictEqual(dumate.type, 'node-script');
    assert.strictEqual(dumate.run.entry, 'src/server.js');
    assert.strictEqual(dumate.updater.repo, 'wearetheone777/dumate2api');
    assert.strictEqual(dumate.run.env.DUMATE_DUMATE_SOURCE, 'web');
    assert.strictEqual(dumate.run.env.DUMATE_QODER_AUTOSTART, 'off');
    assert.strictEqual(store.platformWorkDir(dumate), path.join(store.dataDir, 'platforms', 'dumate2api'));
    assert.strictEqual(store.getPlatform('dumate-admin').type, 'node-script');
    assert.strictEqual(store.getPlatform('dumate-admin').updater, undefined, '管理台不单独更新');
    const realAssets = ['loomy2api-v2.8.0.zip', 'SHA256SUMS.txt'];
    const loomyPattern = new RegExp(store.getPlatform('loomy').updater.assetPattern, 'i');
    assert.deepStrictEqual(realAssets.filter((name) => loomyPattern.test(name)), ['loomy2api-v2.8.0.zip'], 'Loomy 不能选校验文件');

    const customRoot = path.join(root, 'custom');
    fs.mkdirSync(customRoot);
    fs.writeFileSync(path.join(customRoot, 'platforms.json'), JSON.stringify({ version: 1, platforms: [
      { id: 'workbuddy', name: 'mine', type: 'go-binary', workDir: 'E:/mine', run: { binary: 'mine.exe' }, updater: {} },
    ] }));
    const existing = new ConfigStore(customRoot);
    assert.strictEqual(existing.getPlatform('workbuddy').workDir, 'E:/mine', '已有目录不能被迁移');

    const p = store.getPlatform('workbuddy');
    const portProbe = http.createServer();
    await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
    const isolatedPort = portProbe.address().port;
    await new Promise((resolve) => portProbe.close(resolve));
    p.port = isolatedPort;
    p.health.url = `http://127.0.0.1:${isolatedPort}/`;
    p.workDir = path.join(root, 'fresh');
    manager = new PlatformManager({ store, dataDir: store.dataDir });
    const updater = new PlatformUpdater({
      manager, store, dataDir: store.dataDir,
      // 该用例只验证降级，绝不能因仓库里存在 tools/magpie 而写真实配置。
      magpieBinary: path.join(root, 'missing-magpie.exe'),
      magpieDir: path.join(root, 'missing-magpie-config'),
    });
    updater.check = async () => ({ checked: true, latest: '1.0.0', assetName: 'gateway.zip', assetUrl: `${base}/asset`, assetSize: payload.length, sha256: digest });

    // Dumate2API：不写 Go 风格 config.json，只生成 env Key；管理台安装状态
    // 与网关共用，避免两张卡各装一份。
    const dumateDir = path.join(root, 'dumate');
    fs.mkdirSync(dumateDir, { recursive: true });
    updater._writeInitialConfig('dumate', dumateDir, dumate.port);
    const dumateCfg = store.getPlatform('dumate');
    assert(/^sk-dumate-[0-9a-f]{48}$/.test(dumateCfg.run.env.DUMATE2API_KEY), '安装时必须生成随机网关 Key');
    assert(!fs.existsSync(path.join(dumateDir, 'config.json')), 'Dumate2API 不生成 config.json');
    assert(fs.existsSync(path.join(dumateDir, 'data')), '安装时应准备 data 目录');
    assert.strictEqual(updater._gatewayApiKey('dumate', dumateCfg, {}), dumateCfg.run.env.DUMATE2API_KEY);
    const dumateKey = dumateCfg.run.env.DUMATE2API_KEY;
    updater._writeInitialConfig('dumate', dumateDir, dumate.port);
    assert.strictEqual(store.getPlatform('dumate').run.env.DUMATE2API_KEY, dumateKey, '重复安装不能换 Key');
    assert.strictEqual(updater.installStatus('dumate-admin').id, 'dumate', '管理台安装状态与网关共用');

    const first = await updater.install('workbuddy');
    const second = await updater.install('workbuddy');
    assert.strictEqual(first.started, true);
    assert.strictEqual(second.started, false, '重复点击不能重复安装');
    await updater.installTasks.get('workbuddy');
    const result = updater.installStatus('workbuddy');
    assert.strictEqual(result.status, 'error', 'mock 无可执行文件时必须报告启动失败');
    assert(fs.existsSync(path.join(p.workDir, 'README.md')), '完整发布包需要安装');
    const config = JSON.parse(fs.readFileSync(path.join(p.workDir, 'config.json'), 'utf8'));
    assert.strictEqual(config.listen, `127.0.0.1:${isolatedPort}`);
    assert.strictEqual(config.api_key.length, 64);
    assert.strictEqual(assetRequests, 1);
    const configRaw = fs.readFileSync(path.join(p.workDir, 'config.json'), 'utf8');
    updater._writeInitialConfig('workbuddy', p.workDir, p.port);
    assert.strictEqual(fs.readFileSync(path.join(p.workDir, 'config.json'), 'utf8'), configRaw, '配置不能覆盖');
    const registration = await updater.registerProvider('workbuddy');
    assert.strictEqual(registration.ok, false, '没有 magpie 时应明确报告待注册');
    assert(!registration.message.includes(config.api_key), '错误信息不能泄漏密钥');

    const occupied = path.join(root, 'occupied');
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, 'accounts.json'), '{"accounts":[{"name":"keep"}]}');
    const before = fs.readFileSync(path.join(occupied, 'accounts.json'), 'utf8');
    p.workDir = occupied;
    await updater.install('workbuddy');
    await updater.installTasks.get('workbuddy');
    assert.strictEqual(updater.installStatus('workbuddy').status, 'needs-import');
    assert.strictEqual(fs.readFileSync(path.join(occupied, 'accounts.json'), 'utf8'), before, '缺主程序的旧账号目录也不能改写');
    assert(!fs.existsSync(path.join(occupied, 'config.json')), '旧数据目录不能生成新密钥');

    p.workDir = path.join(root, 'object-key');
    fs.mkdirSync(p.workDir, { recursive: true });
    fs.writeFileSync(path.join(p.workDir, 'wb2api.exe'), 'binary');
    fs.writeFileSync(path.join(p.workDir, 'config.json'), JSON.stringify({ api_keys: [{ key: 'keep-secret', region: 'cn' }] }));
    const keyResult = await updater.registerProvider('workbuddy');
    assert.strictEqual(keyResult.ok, false, '测试不调用真实 magpie');
    assert(!keyResult.message.includes('keep-secret'), '对象式密钥不得泄漏');

    const invalidProvider = await updater.registerProvider('magpie');
    assert.strictEqual(invalidProvider.ok, false, '非四网关不能走注册路径');

    // 已存在 provider 只更新 Key；缺失才允许手动 add。全部使用内存 CLI 桩，避免真实 magpie。
    const credentialRoot = path.join(root, 'credentials');
    const magpieDir = path.join(root, 'magpie-config');
    fs.mkdirSync(credentialRoot, { recursive: true });
    fs.mkdirSync(magpieDir, { recursive: true });
    const credentialConfigs = {
      workbuddy: { api_keys: [{ key: 'wb-config', region: 'cn' }] },
      codearts: { api_key: 'ca-ordinary', admin_key: 'ca-admin-must-not-use' },
      loomy: { api_keys: ['loomy-config'] },
      lingxi: { api_key: 'lx-config' },
      dumate: { ignored: true },
    };
    const credentialPlatforms = new Map();
    for (const [id, cfg] of Object.entries(credentialConfigs)) {
      const workDir = path.join(credentialRoot, id);
      fs.mkdirSync(workDir);
      fs.writeFileSync(path.join(workDir, 'config.json'), JSON.stringify(cfg));
      credentialPlatforms.set(id, { id, port: 10000, workDir, run: { env: {
        WB2A_API_KEY: id === 'workbuddy' ? 'wb-env' : '',
        CA2A_API_KEY: '',
        LOOMY_API_KEYS: id === 'loomy' ? 'loomy-first,loomy-second' : '',
        API_KEY: '',
        DUMATE2API_KEY: id === 'dumate' ? 'dm-env' : '',
      } } });
    }
    const providerFile = path.join(magpieDir, 'providers.json');
    const writeProviders = (ids) => fs.writeFileSync(providerFile, JSON.stringify({ providers: ids.map((id) => ({ id })) }));
    const providerIds = Object.keys(credentialConfigs).map((id) => `wanneng-${id}`);
    writeProviders(providerIds);
    const keyCalls = [];
    let failUpdate = false;
    const magpie = require('../src/magpie-adapter');
    const credentialUpdater = new PlatformUpdater({
      manager: { isInstalled: () => true },
      store: { getPlatform: (id) => credentialPlatforms.get(id), platformWorkDir: (p) => p.workDir },
      dataDir: root,
      magpieBinary: path.join(root, 'mock-magpie.exe'), magpieDir,
      magpie: {
        getCustomProvider: magpie.getCustomProvider,
        updateProviderKey: async (_bin, { id, key }) => {
          keyCalls.push({ action: 'key', id, key });
          if (failUpdate) return { ok: false, stderr: `cannot save ${key}` };
          const doc = JSON.parse(fs.readFileSync(providerFile, 'utf8'));
          const row = doc.providers.find((p) => p.id === id);
          if (row) row.key = key;
          fs.writeFileSync(providerFile, JSON.stringify(doc));
          return { ok: true, stdout: '', stderr: '' };
        },
        addProvider: async (_bin, { id, key }) => { keyCalls.push({ action: 'add', id, key }); return { ok: true, stdout: '', stderr: '' }; },
      },
    });
    for (const id of Object.keys(credentialConfigs)) {
      const synced = await credentialUpdater.syncProviderKey(id);
      assert.strictEqual(synced.ok, true, `${id} 已注册 Key 应可同步`);
      assert.strictEqual(synced.updated, true);
    }
    assert.deepStrictEqual(keyCalls.map((c) => [c.id, c.key]), [
      ['wanneng-workbuddy', 'wb-env'],
      ['wanneng-codearts', 'ca-ordinary'],
      ['wanneng-loomy', 'loomy-first'],
      ['wanneng-lingxi', 'lx-config'],
      ['wanneng-dumate', 'dm-env'],
    ]);
    assert(keyCalls.every((c) => c.action === 'key'), '已有 provider 绝不能重复 add');
    assert(keyCalls.every((c) => c.key !== 'ca-admin-must-not-use'), 'CodeArts admin_key 不能作为普通 Key');
    const beforeUnchanged = keyCalls.length;
    const unchanged = await credentialUpdater.syncProviderKey('workbuddy');
    assert.strictEqual(unchanged.unchanged, true, 'Key 已一致时不应再次调用 CLI');
    assert.strictEqual(keyCalls.length, beforeUnchanged);

    // loomy 的 api_keys 为空 = 上游关闭鉴权：没有可同步的凭证，后台同步跳过而不是报冲突。
    const loomyPlatform = credentialPlatforms.get('loomy');
    loomyPlatform.run.env = { LOOMY_API_KEYS: '', API_KEY: '' };
    fs.writeFileSync(path.join(loomyPlatform.workDir, 'config.json'), JSON.stringify({ api_keys: [] }));
    const beforeNoAuth = keyCalls.length;
    const noAuth = await credentialUpdater.syncProviderKey('loomy');
    assert.strictEqual(noAuth.ok, true, 'loomy 免鉴权不应报失败');
    assert.strictEqual(noAuth.skipped, true);
    assert.strictEqual(keyCalls.length, beforeNoAuth, '免鉴权时不应调用 native CLI');
    loomyPlatform.run.env = { LOOMY_API_KEYS: 'loomy-first,loomy-second', API_KEY: '' };
    fs.writeFileSync(path.join(loomyPlatform.workDir, 'config.json'), JSON.stringify({ api_keys: ['loomy-config'] }));

    writeProviders(providerIds.filter((id) => id !== 'wanneng-lingxi'));
    const beforeMissing = keyCalls.length;
    const missingSync = await credentialUpdater.syncProviderKey('lingxi');
    assert.strictEqual(missingSync.skipped, true, '后台发现缺失 provider 只能跳过');
    assert.strictEqual(keyCalls.length, beforeMissing);
    const missingRegister = await credentialUpdater.registerProvider('lingxi');
    assert.strictEqual(missingRegister.ok, true);
    assert.strictEqual(keyCalls.at(-1).action, 'add', '手动注册缺失 provider 才允许 add');

    failUpdate = true;
    writeProviders(providerIds);
    const failedKey = await credentialUpdater.syncProviderKey('lingxi');
    assert.strictEqual(failedKey.ok, false);
    assert(!failedKey.message.includes('lx-config'), 'CLI 错误必须对本次 Key 脱敏');
    failUpdate = false;

    fs.writeFileSync(providerFile, '{broken');
    const beforeBroken = keyCalls.length;
    const broken = await credentialUpdater.registerProvider('lingxi');
    assert.strictEqual(broken.ok, false);
    assert.strictEqual(keyCalls.length, beforeBroken, 'provider 文件损坏不能误判缺失后 add');

    const successDir = path.join(root, 'success');
    const successStore = new ConfigStore(path.join(root, 'success-data'));
    const sp = successStore.getPlatform('workbuddy');
    sp.workDir = successDir;
    sp.type = 'node';
    sp.run.binary = 'mock-healthy.js';
    sp.run.args = [];
    sp.port = 18994;
    sp.health.url = 'http://127.0.0.1:18994/healthz';
    sp.run.env = { MOCK_PORT: '18994' };
    const successManager = new PlatformManager({ store: successStore, dataDir: successStore.dataDir });
    manager = successManager;
    const successUpdater = new PlatformUpdater({ manager: successManager, store: successStore, dataDir: successStore.dataDir });
    successUpdater.registerProvider = async () => ({ ok: false, message: '测试：未安装 magpie' });
    successUpdater.check = async () => ({ checked: true, latest: '1.0.0', assetName: 'gateway.zip', assetUrl: `${base}/asset`, assetSize: payload.length, sha256: digest });
    successUpdater._mergeTree = () => {
      fs.mkdirSync(successDir, { recursive: true });
      fs.copyFileSync(path.resolve(__dirname, 'mocks', 'mock-healthy.js'), path.join(successDir, 'mock-healthy.js'));
      sp.run.binary = process.execPath;
      sp.run.args = [path.join(successDir, 'mock-healthy.js')];
    };
    await successUpdater.install('workbuddy');
    await successUpdater.installTasks.get('workbuddy');
    assert.strictEqual(successUpdater.installStatus('workbuddy').status, 'installed-without-provider', '成功监听但无 magpie 也应保留成功安装结果');
    assert.strictEqual(successManager.getRuntime('workbuddy').cfg.type, 'node');

    // 从「更新中心 → 立即更新」首次装 Dumate2API 时走的是 _runApply，
    // 也必须补齐 Key、provider 与管理台（用户实际踩到的路径）。
    const upStore = new ConfigStore(path.join(root, 'update-data'));
    const dp = upStore.getPlatform('dumate');
    dp.workDir = path.join(root, 'update-dumate');
    const upManager = {
      getRuntime: () => ({ proc: {}, cfg: dp, setStatus() {}, appendLog() {} }),
      isInstalled: () => true,
      emit() {},
      start: async () => {},
      stop: async () => {},
    };
    const upUpdater = new PlatformUpdater({ manager: upManager, store: upStore, dataDir: path.join(root, 'update-root') });
    upUpdater._download = async () => path.join(root, 'fake.zip');
    upUpdater._replaceDir = async () => {
      fs.mkdirSync(path.join(dp.workDir, 'src', 'admin'), { recursive: true });
      fs.writeFileSync(path.join(dp.workDir, 'src', 'server.js'), '');
      fs.writeFileSync(path.join(dp.workDir, 'src', 'admin', 'server.js'), '');
      return {};
    };
    upUpdater._waitHealthy = async () => true;
    let updateRegistered = 0;
    let updateSibling = 0;
    upUpdater.registerProvider = async () => { updateRegistered++; return { ok: true, message: 'ok' }; };
    upUpdater._startSibling = () => { updateSibling++; };
    const updateResult = await upUpdater._runApply(dp, upManager.getRuntime(), { latest: '2.2.0', assetUrl: 'http://x/fake.zip' });
    assert.strictEqual(updateResult.ok, true, JSON.stringify(updateResult));
    assert(/^sk-dumate-[0-9a-f]{48}$/.test(upStore.getPlatform('dumate').run.env.DUMATE2API_KEY || ''), '更新安装也要生成网关 Key');
    assert.strictEqual(updateRegistered, 1, '更新安装后要注册 magpie provider');
    assert.strictEqual(updateSibling, 1, '更新安装后要拉起管理台');

    console.log('PASS 新用户目录、公开 Release、下载进度/校验、完整解包、默认配置、已有路径保护、重复安装与 magpie 降级');
  } finally {
    if (manager) await manager.stopAll().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
