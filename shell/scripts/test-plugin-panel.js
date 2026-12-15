'use strict';
// 只使用隔离的本机内核桩，不连接或启停用户的服务。
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const adapter = require('../src/magpie-adapter');
const { PluginPanel, RoutingGroups } = adapter;
const { ApiServer } = require('../src/api-server');

async function testPluginCatalog() {
  const file = path.resolve(__dirname, '../src/magpie-adapter.js');
  const realRequire = createRequire(file);
  const source = fs.readFileSync(file, 'utf8');
  const registry = JSON.stringify({ plugins: [{ package: '@test/auth', providers: ['test'] }] });
  const localFile = path.resolve(path.dirname(file), '../../upstream/magpie-plugins/registry.json');
  const fakeFs = {
    existsSync: (candidate) => candidate === localFile,
    readFileSync: (candidate) => {
      if (candidate === localFile) return registry;
      throw new Error('隔离测试无用户配置');
    },
  };
  for (const mode of ['ok', 'truncated', 'response-error', 'http-error', 'invalid-json', 'pending-connect', 'slow-body']) {
    const requests = [];
    let timerCount = 0;
    let timerClears = 0;
    const timers = new Map();
    const get = (_, __, onResponse) => {
      const request = new EventEmitter();
      requests.push(request);
      request.destroy = () => { request.destroyed = true; };
      if (mode !== 'pending-connect') setImmediate(() => {
        const response = new EventEmitter();
        response.statusCode = mode === 'http-error' ? 503 : 200;
        response.resume = () => {};
        onResponse(response);
        response.emit('data', mode === 'invalid-json' ? 'not-json' : registry);
        if (mode === 'truncated') response.emit('aborted');
        else if (mode === 'response-error') response.emit('error', new Error('响应中断'));
        else if (mode !== 'slow-body') response.emit('end');
      });
      return request;
    };
    const loaded = { exports: {} };
    const context = {
      __dirname: path.dirname(file), module: loaded, exports: loaded.exports,
      require: (id) => id === 'fs' ? fakeFs : ['https', 'http'].includes(id) ? { get } : realRequire(id),
      process, Buffer, URL, console,
      setTimeout: (callback, ms) => {
        timerCount++;
        const timer = setTimeout(() => { timers.delete(timer); callback(); }, Math.min(ms, 50));
        timers.set(timer, true);
        return timer;
      },
      clearTimeout: (timer) => { timerClears++; timers.delete(timer); clearTimeout(timer); },
    };
    vm.runInNewContext(source, context, { filename: file });
    let watchdog;
    try {
      const result = await Promise.race([
        loaded.exports.listPluginCatalog({ force: true }),
        new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error(`${mode}: 目录请求未结束`)), 250); }),
      ]);
      assert.equal(result.source, mode === 'ok' ? 'remote' : 'local', `${mode}: 失败时必须进入本地目录兜底`);
      assert.equal(result.plugins[0].package, '@test/auth');
      if (mode === 'ok') {
        assert.ok(timerCount > 0, '完整请求必须配置总截止时间');
        assert.ok(timerClears > 0, '成功后必须清除截止时间');
        assert.ok(!requests[0].destroyed, '成功请求不应被销毁');
      }
      if (['pending-connect', 'slow-body'].includes(mode)) {
        assert.equal(requests[0].destroyed, true, '总截止时间必须销毁悬挂请求');
      }
      console.log(`PASS 插件目录 ${mode}`);
    } finally {
      clearTimeout(watchdog);
      for (const timer of timers.keys()) clearTimeout(timer);
    }
  }
}

async function main() {
  await testPluginCatalog();
  const pkg = '@test/auth';
  const spec = pkg + '@latest';
  const calls = [];
  // 桩里的签到状态初值：昨天签过、今天还没。调用 checkin-account 后翻成今天已领，
  // 用来验证「一键签到」是按签到结果而不是按 HTTP 成功来判定成功。
  let checkinDay = '2026-11-11';
  let checkinOutcome = 'claimed';
  const advanced = { fallback: ['other/model'], contexts: { '*': 128000 }, proxy: 'http://secret:password@localhost:8890',
    accountProxies: { alice: 'direct' }, maxConcurrency: 3, maxAccounts: 2, routing: 'balance', affinity: 'window',
    queueLimit: 12, queueWait: 19, maxRPM: 25, priceRate: 2, bestInFamily: true,
    hiddenDrawers: ['image'], billing: 'subscription', pinUpstream: true,
    // 内核编辑器每次都会带这两个：漏掉会让保存模型选择时清空它们
    modelPrefs: { m1: { effort: 'high' } }, searches: true };
  const state = { plugins: [
    { id: 'test', pid: 'test', spec, name: '测试插件', signedIn: true, methods: [{ type: 'oauth', label: '浏览器登录' }, { type: 'api', label: 'API key' }],
      options: [{ key: 'region', label: '限定区域', on: false }] },
    { id: 'test-cn', pid: 'test-cn', spec, name: '测试国内版', models: 0, methods: [{ type: 'oauth', label: '国内登录' }] },
    { id: 'other', pid: 'other', spec: '@test/other@latest', name: '其它插件', methods: [] },
  ], providers: [{ id: 'test', name: '测试插件', key: { set: true, masked: 'abc…' }, secret: 'never-return-this',
    ...advanced, models: [{ id: 'm1', on: true, name: '模型一' }, { id: 'm2', on: false }], chosen: ['m1'],
    account: { agent: 'plugin:test', logins: [{ user: 'alice', active: true, on: true, token: 'private-token' }] } },
    { id: 'other', account: { logins: [{ user: 'bob', token: 'bob-secret' }] }, models: [] },
    // 绑定测试用的平台：一个正常、一个模型全关、一个空
    { id: 'p1', name: '平台一', key: { set: true }, models: [{ id: 'chat', on: true }], chosen: ['chat'] },
    { id: 'p2', name: '平台二', key: { set: true }, models: [{ id: 'chat', on: true }, { id: 'offmodel', on: false }] },
    { id: 'empty', name: '空平台', key: { set: true }, models: [] },
    // 就绪但没拉过模型的平台：magpie 只有在 provider/models 之后才知道它有哪些
    // 模型。真实事故：四家里只有 lingxi 的 providers.json 写死了 models，其余
    // 三家的 chosen 为空 → 界面显示「没有已启用的模型」，同模型优先级里根本选不出。
    { id: 'unfetched', name: '未拉取平台', key: { set: true }, ready: true, off: false,
      models: [], chosen: [], exposed: 0 }] };
  let mode = 'ok';
  let failSave = false;
  let raccoonUsers = [];
  const stub = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (data) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
    if (u.pathname === '/api/web/points/v1/balance') {
      return send({ data: { daily_points: req.headers.authorization === 'Bearer fixture-b' ? null : 120 } });
    }
    if (u.pathname === '/api/web/office/v3/setting_info') {
      return send({ data: { daily_point_claim: { business_date_timestamp: Date.now(), status: 'unknown' } } });
    }
    if (u.pathname === '/api/web/points/v2/bills') {
      const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      return send({ data: { items: [{ biz_type: 'daily_grant', points: 300, grant_at: today }] } });
    }
    if (u.pathname === '/') {
      calls.push({ path: '/', cookie: req.headers.cookie });
      if (mode === 'redirect') { res.writeHead(303, { Location: 'http://example.invalid/' }); return res.end(); }
      if (mode === 'denied') { res.writeHead(401); return res.end('secret-key'); }
      if (u.searchParams.get('k') === 'test-web-key') {
        res.writeHead(303, { Location: '/', 'Set-Cookie': 'test-session=valid; HttpOnly; Path=/' }); return res.end();
      }
      res.writeHead(401); return res.end();
    }
    if (req.headers.cookie !== 'test-session=valid') { res.writeHead(401); return res.end(); }
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ path: u.pathname, body });
    if (mode === 'large') return send({ huge: 'x'.repeat(10000) });
    if (mode === 'bad') return res.end('not-json');
    if (mode === 'timeout') return;
    if (u.pathname === '/api/providers') return send(state);
    if (u.pathname === '/api/provider/models') {
      calls.push({ path: 'provider-models', body });
      // 拉取后模型才出现（照真实行为）
      const row = (state.providers || []).find((p) => p.id === body.id);
      if (row) {
        row.models = [{ id: 'fetched', on: true, name: '拉到的模型' }];
        row.chosen = ['fetched'];
        row.exposed = 1;
      }
      return send({ count: row ? row.models.length : 0, provider: row || null });
    }
    if (u.pathname === '/api/groups') {
      if (!state.groups) return send({ groups: [] });
      return send({ groups: state.groups });
    }
    if (!state.groups) {
      state.groups = [
        { id: 'auto-m1', name: 'M1', auto: true, routing: '', ready: true, ref: 'auto/m1',
          members: ['p1/m1', 'p2/m1'], note: 'n', patience: 5, levels: ['high'],
          memberInfo: [{ id: 'p1/m1', provider: 'p1', model: 'm1', ready: true }, { id: 'p2/m1', provider: 'p2', model: 'm1', ready: true }] },
        { id: 'smart-m1', name: 'S1', auto: false, routing: 'smart', members: ['p1/m1', 'p2/m1'], memberInfo: [] },
      ];
    }
    if (u.pathname === '/api/groups/save') {
      calls.push({ path: 'groups-save', body });
      if (failSave) { res.writeHead(500); return res.end('nope'); }
      const existing = (state.groups || []).findIndex((g) => g.id === body.id);
      if (existing >= 0) {
        state.groups[existing] = { ...state.groups[existing], ...body, auto: false };
      } else {
        state.groups.push({ ...body, auto: false, memberInfo: [] });
      }
      return send({ groups: state.groups });
    }
    if (u.pathname === '/api/groups/delete') {
      calls.push({ path: 'groups-delete', body });
      state.groups = (state.groups || []).filter((group) => group.id !== body.id);
      return send({ groups: state.groups });
    }
    if (u.pathname === '/api/usage/quotas') return send([
      ...raccoonUsers.map((user) => ({ provider: 'raccoon', user })),
      { provider: 'test', name: '测试插件', user: 'alice', checkins: true, plan: 'Free',
        checkinBy: 'plugin:test', checkinKey: 'test|alice',
        // 上一次签到是昨天；调用 checkin-account 后置为今天已领（照真实流转）
        checkin: { day: checkinDay, outcome: checkinOutcome, credit: '+10', streak: 3,
          msg: checkinOutcome === 'ineligible' ? 'device identity runtime not found' : '' },
        windows: [
          // used 是**百分比**，amount 才是计数（内核 to100 + quotaCount 的口径）
          { name: 'Credits', used: 50, amount: 12, limit: 50, unit: 'credits', display: '12 / 50', resetsAt: '2026-12-01T00:00:00Z' },
          { name: 'No-limit', used: 100, display: '0 credits left' },
        ] },
      { provider: 'other', name: '其它', user: 'bob', checkins: true,
        checkinBy: 'plugin:other', checkinKey: 'other|bob',
        checkin: { day: '2026-11-11', outcome: 'claimed' } },
      // 多账号 provider：内核「一账号一行」，面板必须合计 + 分列，不能只取第一行。
      { provider: 'test-cn', name: '测试国内版', user: 'Raccoon-a', alias: '185****0001', plan: 'Free',
        windows: [{ name: 'Credits', used: 10, amount: 100, limit: 1000, unit: 'credits',
          display: '100 / 1000', resetsAt: '2026-12-02T00:00:00Z' }] },
      { provider: 'test-cn', name: '测试国内版', user: 'Raccoon-b', alias: '186****0002', plan: 'Free',
        windows: [{ name: 'Credits', used: 50, amount: 250, limit: 500, unit: 'credits',
          display: '250 / 500', resetsAt: '2026-12-01T00:00:00Z' }] },
    ]);
    if (u.pathname === '/api/usage/checkin-account') {
      calls.push({ path: 'checkin-account', body });
      // 模拟上游两种真实结果：真的签成 → 今天 claimed；
      // 请求 200 但上游不给（Qoder 缺设备身份）→ 今天仍是 ineligible。
      if (body.key === 'test|alice' && checkinOutcome !== 'ineligible') {
        checkinDay = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
        checkinOutcome = 'claimed';
      }
      return send({ user: body.key, outcome: checkinOutcome, credit: '+10' });
    }
    if (u.pathname === '/api/plugins') return send({ plugins: [{ spec, version: '1.2.3' }] });
    if (u.pathname === '/api/plugin-signin/prompt') {
      if (!body.key) return send({ prompt: { key: 'tenant', type: 'text', label: '企业域名', secret: false } });
      return send({ inputs: { tenant: body.value } });
    }
    if (u.pathname === '/api/plugin-signin') return send({ id: 's1', state: 'waiting', url: 'https://example.invalid/authorize', token: 'secret-oauth-token' });
    if (u.pathname === '/api/signin/s1') return send({ id: 's1', state: 'done', user: 'alice', refresh_token: 'never-return' });
    if (u.pathname === '/api/signin/s1/cancel') return send({ id: 's1', state: 'canceled' });
    if (u.pathname === '/api/provider/save') {
      if (failSave) { res.writeHead(500); return res.end('private-token'); }
      const { models, ...fields } = body;
      Object.assign(state.providers[0], fields, { chosen: models });
      state.providers[0].models.forEach((m) => { m.on = models.includes(m.id); });
      return send(state);
    }
    return send(state);
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${stub.address().port}`;
  const config = { adminPanel: origin + '/?k=test-web-key' };
  const panel = new PluginPanel({ getConfig: () => config });
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-panel-'));
  const originalConfigDir = adapter.magpieConfigDir;
  const originalBillsBase = process.env.RACCOON_BILLS_BASE;
  let api;
  try {
    const detail = await panel.detail(pkg, 'test');
    assert.equal(detail.accounts.length, 1);
    // 签到：只暴露本插件的账号，另一个 provider 的签到不得出现
    assert.equal(detail.checkin.supported, true);
    assert.equal(detail.checkin.accounts.length, 1);
    assert.equal(detail.checkin.accounts[0].key, 'test|alice');
    assert.equal(detail.checkin.accounts[0].outcome, 'claimed');
    assert.equal(JSON.stringify(detail.checkin).includes('other|bob'), false);
    // 上游错误文本必须脱敏：长 token 与 URL 查询参数里的密钥不能到前端
    const red = panel._redact('GET https://x.ai/cb?k=secretvalue123 failed token=abcdefghijklmnopqrstuvwxyz012345');
    assert.equal(red.includes('secretvalue123'), false);
    assert.equal(red.includes('abcdefghijklmnopqrstuvwxyz012345'), false);
    assert.equal(panel._redact('this account has no plan'), 'this account has no plan');
    // 额度：只取本 provider；有 limit 才算百分比，没有 limit 不编造
    assert.equal(detail.quota.available, true);
    assert.equal(detail.quota.plan, 'Free');
    const credits = detail.quota.windows.find((w) => w.name === 'Credits');
    // used=50 是 50%，不是 used/limit；计数看 amount
    assert.equal(credits.percent, 50, 'used 是百分比，不能再除以 limit');
    assert.equal(credits.amount, 12, '计数必须用 amount');
    assert.equal(credits.limit, 50);
    // 没有 amount 的窗口：percent 仍来自 used，但不得编造计数
    const noLimit = detail.quota.windows.find((w) => w.name === 'No-limit');
    assert.equal(noLimit.percent, 100);
    assert.equal(noLimit.amount, null);
    assert.equal(JSON.stringify(detail.quota).includes('other'), false);
    assert.equal(detail.version, '1.2.3');
    assert.equal(detail.providers.length, 2);
    const serialized = JSON.stringify(detail);
    for (const secret of ['never-return-this', 'private-token', 'bob', 'secret:password', 'test-web-key', 'test-session']) assert.equal(serialized.includes(secret), false);
    assert.equal(calls.filter((x) => x.path === '/').length, 1);
    // 单账号 provider：accounts 只有一行，窗口原样（不重算 used）
    assert.equal(detail.quota.accountCount, 1);
    assert.equal(detail.quota.accounts.length, 1);
    assert.equal(detail.quota.accounts[0].label, 'alice');
    const multi = await panel.detail(pkg, 'test-cn');
    assert.equal(multi.models.length, 0);
    // 多账号 provider：两行都要在，标签用 alias，合计按 amount/limit 相加后重算百分比
    assert.equal(multi.quota.accountCount, 2);
    assert.deepEqual(multi.quota.accounts.map((a) => a.label), ['185****0001', '186****0002']);
    assert.deepEqual(multi.quota.accounts.map((a) => a.windows[0].amount), [100, 250]);
    const merged = multi.quota.windows.find((w) => w.name === 'Credits');
    assert.equal(merged.amount, 350, '合计用 amount 相加');
    assert.equal(merged.limit, 1500, '合计用 limit 相加');
    assert.equal(merged.percent, 23, '百分比按 合计已用/合计总量 重算，不是平均');
    assert.equal(merged.resetsAt, '2026-12-01T00:00:00Z', '取最早重置时间');
    await assert.rejects(panel.detail(pkg, 'other'), /不属于/);
    await assert.rejects(panel.action(pkg, 'test', 'account-remove', { user: 'bob' }), /不属于/);
    await assert.rejects(panel.action(pkg, 'test', 'anything', {}), /不支持/);
    await assert.rejects(panel.action(pkg, 'test', 'option-save', { key: 'unknown', on: true }), /选项无效/);
    await panel.action(pkg, 'test', 'option-save', { key: 'region', on: true });
    assert.deepEqual(calls.find((x) => x.path === '/api/settings/plugin-option').body, { provider: 'test', key: 'region', on: true });
    await panel.action(pkg, 'test', 'models-save', { models: ['m2'] });
    const saved = calls.find((x) => x.path === '/api/provider/save').body;
    for (const [key, value] of Object.entries(advanced)) assert.deepEqual(saved[key], value, key + ' 不得丢失');
    assert.deepEqual(saved.models, ['m2']);
    assert.equal(saved.noModels, false);
    await panel.action(pkg, 'test', 'models-save', { models: [] });
    assert.equal(calls.filter((x) => x.path === '/api/provider/save').at(-1).body.noModels, true);
    assert.deepEqual((await panel.detail(pkg, 'test')).chosen, []);
    assert.equal(Object.hasOwn(saved, 'key'), false);
    await assert.rejects(panel.action(pkg, 'test', 'models-save', { models: ['other/model'] }), /模型选择无效/);
    failSave = true;
    await assert.rejects(panel.action(pkg, 'test', 'models-save', { models: ['m1'] }), /HTTP 500/);
    failSave = false;
    const prompt = await panel.action(pkg, 'test', 'signin-prompt', { method: 0, inputs: {} });
    assert.equal(prompt.prompt.key, 'tenant');
    const passwordPrompt = panel._prompt({ prompt: { key: 'token', type: 'password', message: 'Token',
      messages: { zh: '登录令牌' }, options: [{ value: 'one', label: 'One', labels: { zh: '选项一' } }] } });
    assert.equal(passwordPrompt.prompt.secret, true);
    assert.equal(passwordPrompt.prompt.messages.zh, '登录令牌');
    assert.equal(passwordPrompt.prompt.options[0].labels.zh, '选项一');
    const answer = await panel.action(pkg, 'test', 'signin-prompt', { method: 0, inputs: {}, key: 'tenant', value: 'team' });
    assert.equal(answer.inputs.tenant, 'team');
    const signin = await panel.action(pkg, 'test', 'signin-start', { method: 0, inputs: answer.inputs });
    assert.equal(signin.id, 's1');
    assert.equal(JSON.stringify(signin).includes('secret-oauth-token'), false);
    await assert.rejects(panel.action(pkg, 'test-cn', 'signin-status', { id: 's1' }), /不属于/);
    assert.equal((await panel.action(pkg, 'test', 'signin-status', { id: 's1' })).state, 'done');
    assert.equal((await panel.action(pkg, 'test', 'signin-cancel', { id: 's1' })).state, 'canceled');
    await assert.rejects(panel.action(pkg, 'test', 'signin-status', { id: 's1' }), /不属于/);
    for (const action of ['account-off', 'account-on', 'account-remove']) await panel.action(pkg, 'test', action, { user: 'alice' });
    for (const op of ['off', 'on', 'forget']) assert.deepEqual(calls.find((x) => x.path === '/api/login/' + op).body, { agent: 'plugin:test', user: 'alice' });
    await panel.action(pkg, 'test', 'models-refresh');
    assert.deepEqual(calls.find((x) => x.path === '/api/provider/models').body, { id: 'test' });
    // 启用/禁用：不接受非布尔，且 id 由后台按插件解析后下发
    await assert.rejects(panel.action(pkg, 'test', 'provider-toggle', { on: 'yes' }), /开关状态无效/);
    await panel.action(pkg, 'test', 'provider-toggle', { on: false });
    assert.deepEqual(calls.find((x) => x.path === '/api/provider/off').body, { id: 'test' });
    await panel.action(pkg, 'test', 'provider-toggle', { on: true });
    assert.deepEqual(calls.find((x) => x.path === '/api/provider/on').body, { id: 'test' });
    // 签到：必须是本插件账号，且 by/key 由后台决定，不能由前端伪造
    await assert.rejects(panel.action(pkg, 'test', 'checkin', { key: 'other|bob' }), /不属于/);
    const checked = await panel.action(pkg, 'test', 'checkin', { key: 'test|alice' });
    assert.equal(checked.checkin.accounts.length, 1);
    assert.deepEqual(calls.find((x) => x.path === 'checkin-account').body, { by: 'plugin:test', key: 'test|alice' });
    // 一键签到：只签本插件账号（其它 provider 的账号不参与），结果如实回报
    const beforeBulk = calls.filter((x) => x.path === 'checkin-account').length;
    const all = await panel.action(pkg, 'test', 'checkin-all', {});
    const bulk = calls.filter((x) => x.path === 'checkin-account').slice(beforeBulk);
    assert.deepEqual(bulk.map((x) => x.body.key), ['test|alice']);
    assert.deepEqual(bulk.map((x) => x.body.by), ['plugin:test']);
    assert.equal(all.checkinAll.count, 1);
    assert.equal(all.checkinAll.succeeded, 1);
    assert.equal(all.checkinAll.failed, 0);

    // 请求 200 但上游根本没给（Qoder 缺设备身份 → ineligible）必须算失败，
    // 否则一键签到会撒谎说「全部成功」。
    checkinDay = '2026-11-11';
    checkinOutcome = 'ineligible';
    const all2 = await panel.action(pkg, 'test', 'checkin-all', {});
    assert.equal(all2.checkinAll.succeeded, 0, 'ineligible 不能算签到成功');
    assert.equal(all2.checkinAll.failed, 1);
    assert.match(all2.checkinAll.failures[0].message, /device identity runtime not found/);
    checkinOutcome = 'claimed';
    // 路由组排序：只能重排现有成员，且必须原样回传其它字段
    const routing = new RoutingGroups({ getConfig: () => config });
    const shared = await routing.shared();
    assert.equal(shared.length, 2);
    const reordered = await routing.reorder('auto-m1', ['p2/m1', 'p1/m1']);
    assert.deepEqual(reordered.members, ['p2/m1', 'p1/m1']);
    const savedBody = calls.filter((x) => x.path === 'groups-save').at(-1).body;
    assert.equal(savedBody.note, 'n');
    assert.equal(savedBody.patience, 5);
    assert.deepEqual(savedBody.levels, ['high']);
    assert.equal(savedBody.from, 'auto-m1');
    // 关键：内核的 routing 空值 = 智能路由，绝不能被改写成 order
    assert.equal(savedBody.routing, '', '空 routing（智能）必须原样回传，不能变成 order');
    assert.equal(typeof savedBody.sink, 'boolean', 'sink 必须是布尔（内核契约）');
    await assert.rejects(routing.reorder('auto-m1', ['p1/m1']), /只能调整现有成员/);
    await assert.rejects(routing.reorder('auto-m1', ['p1/m1', 'p1/m1']), /只能调整现有成员/);
    await assert.rejects(routing.reorder('auto-m1', ['p1/m1', 'p9/m1']), /只能调整现有成员/);
    await assert.rejects(routing.reorder('smart-m1', ['p2/m1', 'p1/m1']), /成员顺序不影响路由/);
    await assert.rejects(routing.reorder('missing', ['a', 'b']), /不存在/);

    // Hub 绑定：只允许已安装 provider，成员由后台展开，不能由前端塞任意 id
    const bindable = await routing.bindable();
    // test/other/p1/p2/empty/unfetched 都是已安装 provider（test 与 other 也参与）
    assert.equal(bindable.length, 6);
    assert.ok(bindable.some((b) => b.id === 'p1'));
    assert.ok(bindable.some((b) => b.id === 'p2'));
    assert.equal(bindable.find((b) => b.id === 'p2').models.length, 1); // 只列已启用模型
    // 就绪但没拉过模型的平台必须自动拉一次，否则界面永远显示「没有已启用的模型」，
    // 「同模型优先级」里就选不出这些平台（真实事故：四家只显示 lingxi）。
    assert.ok(calls.some((x) => x.path === 'provider-models' && x.body.id === 'unfetched'),
      '未拉取模型的就绪平台应被自动拉取一次');
    assert.deepEqual(bindable.find((b) => b.id === 'unfetched').models.map((m) => m.id), ['fetched']);
    // 已经有关闭模型的平台不该被重复拉取（避免每次开面板都多打一轮）
    assert.equal(calls.filter((x) => x.path === 'provider-models' && x.body.id === 'p2').length, 0);
    const bound = await routing.bind({ name: '我的入口', providers: ['p1', 'p2'] });
    assert.deepEqual(bound.members, ['p1/chat', 'p2/chat']);
    // 中文名必须能建：内核按 name 派生 id 且要求小写字母/数字/点/横线，
    // 纯中文派生出的空 id 会被 400 拒绝（用户只是起了个中文名而已）。
    // 所以绑定必须显式给出合法 id。
    const zhBody = calls.filter((x) => x.path === 'groups-save').at(-1).body;
    assert.equal(zhBody.name, '我的入口');
    assert.match(zhBody.id || '', /^[a-z0-9.\-]+$/, `中文名必须派生出合法 id，实际 ${JSON.stringify(zhBody.id)}`);
    // 同一个中文名每次得到同一个 id（重建=替换，不会无限堆积）
    const again = await routing.bind({ name: '我的入口', providers: ['p1'] });
    assert.equal(calls.filter((x) => x.path === 'groups-save').at(-1).body.id, zhBody.id);
    assert.equal(again.id, zhBody.id);
    const bindBody = calls.filter((x) => x.path === 'groups-save').at(-1).body;
    assert.equal(bindBody.routing, 'order');
    assert.equal(bindBody.name, '我的入口');
    await assert.rejects(routing.bind({ name: '', providers: ['p1'] }), /名称无效/);
    await assert.rejects(routing.bind({ name: 'x', providers: [] }), /至少选择/);
    await assert.rejects(routing.bind({ name: 'x', providers: ['nope'] }), /不存在/);
    await assert.rejects(routing.bind({ name: 'x', providers: ['empty'] }), /没有已启用的模型/);
    // 安全回归：带 id 不得覆盖内核自动合并的组，也不得指向不存在的组
    await assert.rejects(routing.bind({ id: 'auto-m1', name: 'x', providers: ['p1'] }), /自动合并|不能在此覆盖/);
    await assert.rejects(routing.bind({ id: 'nope', name: 'x', providers: ['p1'] }), /不存在/);
    // 更新既有组：必须保留原 note/rules/weights，不能被默认空值抹掉
    state.groups.push({ id: 'mine', name: '我的组', auto: false, routing: 'order',
      members: ['p1/chat'], note: '原备注', patience: 7, weights: { 'p1/chat': 3 }, rules: [{ when: 'night' }] });
    await routing.bind({ id: 'mine', name: '我的组', providers: ['p1'] });
    const upd = calls.filter((x) => x.path === 'groups-save').at(-1).body;
    assert.equal(upd.note, '原备注', '更新时必须保留原 note');
    assert.equal(upd.patience, 7);
    assert.deepEqual(upd.weights, { 'p1/chat': 3 });
    assert.deepEqual(upd.rules, [{ when: 'night' }]);

    // Hub 删除：auto 拒绝、单成员自定义可见且真实删除，重复/缺失 id 报错
    const manageable = await routing.manageable();
    assert.ok(manageable.some((group) => group.id === zhBody.id && group.members.length === 1),
      '单成员自定义绑定必须出现在管理列表');
    const providersBeforeDelete = JSON.stringify(state.providers);
    const deleteCallsBefore = calls.filter((x) => x.path === 'groups-delete').length;
    state.groups.push({ id: 'auto-delete', name: '自动组', auto: true, routing: '', members: ['p1/chat', 'p2/chat'] });
    await assert.rejects(routing.remove('auto-delete'), /自动合并/);
    assert.equal(calls.filter((x) => x.path === 'groups-delete').length, deleteCallsBefore,
      'auto 组不得调用 groups/delete');
    await assert.rejects(routing.remove('missing-group'), /不存在/);
    const remaining = await routing.remove(zhBody.id);
    assert.ok(!remaining.some((group) => group.id === zhBody.id), '自定义组删除后必须消失');
    assert.deepEqual(calls.filter((x) => x.path === 'groups-delete').at(-1).body, { id: zhBody.id });
    assert.equal(JSON.stringify(state.providers), providersBeforeDelete, '删除组不得修改 providers');
    await assert.rejects(routing.remove(zhBody.id), /不存在/, '重复删除必须报不存在');

    api = new ApiServer({
      store: { dataDir: fixtureDir, getPlatform: () => config },
      aliasSync: { request: () => ({ ok: true }), close: async () => {}, start: () => {} },
    });
    await api.listen('127.0.0.1:0');
    const url = `http://127.0.0.1:${api.server.address().port}/api/magpie/plugin-panel`;
    const res = await fetch(url + '?' + new URLSearchParams({ package: pkg, provider: 'test' }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).provider, 'test');
    const boundForApi = await routing.bind({ name: 'api-delete', providers: ['p1'] });
    const groupsUrl = `http://127.0.0.1:${api.server.address().port}/api/magpie/routing-groups`;
    const beforeApiDelete = await (await fetch(groupsUrl)).json();
    assert.ok(beforeApiDelete.groups.some((group) => group.id === boundForApi.id), 'API 列表必须包含单成员绑定');
    const apiDelete = await fetch(groupsUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: boundForApi.id }),
    });
    assert.equal(apiDelete.status, 200);
    assert.ok(!(await apiDelete.json()).groups.some((group) => group.id === boundForApi.id), 'API 删除后组必须消失');
    const wrong = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ package: pkg, provider: 'other', action: 'account-remove', user: 'bob' }) });
    assert.equal(wrong.status, 400);

    // 隔离账号目录和上游，走 Manager API → 插件面板 → 每日积分查询。
    adapter.magpieConfigDir = () => fixtureDir;
    process.env.RACCOON_BILLS_BASE = origin;
    state.plugins.push({ id: 'raccoon', pid: 'raccoon', spec, name: '小浣熊' });
    raccoonUsers = ['a', 'b'];
    fs.writeFileSync(path.join(fixtureDir, 'plugin-auth.json'), JSON.stringify(Object.fromEntries(
      ['a', 'b', 'c'].map((user) => [`raccoon#${user}`, { accountId: user, access: `fixture-${user}` }]),
    )));
    const check = await fetch(new URL('/api/raccoon/keeper', url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'claimed-today', id: 'b' }),
    });
    assert.equal(check.status, 200);
    const verified = await check.json();
    assert.equal(verified.state, 'claimed', '状态未知时，管理台应返回账单确认的已领取状态');
    assert.equal(verified.points, 300);
    const mixed = await fetch(url + '?' + new URLSearchParams({ package: pkg, provider: 'raccoon' }));
    assert.equal(mixed.status, 200);
    const { quota } = await mixed.json();
    assert.deepEqual(quota.windows.map((w) => [w.source, w.amount, w.limit]), [
      ['balance-fallback', 120, 300], ['bills-fallback', 300, 300],
    ], '剩余 120 和入账 300 不能合计成 420 / 600');
    assert.equal(quota.source, 'mixed-fallback');
    assert.match(quota.windows[0].name, /剩余/);
    assert.match(quota.windows[1].name, /今日已入账/);
    assert.deepEqual(quota.accounts.map((a) => a.windows[0].name), quota.windows.map((w) => w.name));
    assert.ok(quota.windows.every((w) => w.percent === null && w.used === null));

    // 每个场景独立建面板，避免读到上一批的 60 秒缓存。
    for (const [users, source, amount, limit] of [
      [['a', 'c'], 'balance-fallback', 240, 600],
      [['b'], 'bills-fallback', 300, 300],
    ]) {
      raccoonUsers = users;
      const singleSource = new PluginPanel({ getConfig: () => config, getKeeperDataDir: () => fixtureDir });
      const { quota: q } = await singleSource.detail(pkg, 'raccoon');
      assert.equal(q.source, source);
      assert.deepEqual(q.windows.map((w) => [w.source, w.amount, w.limit]), [[source, amount, limit]]);
      assert.match(q.windows[0].display, source === 'balance-fallback' ? /剩余/ : /今日已入账/);
    }
    console.log('PASS 小浣熊额度：余额与入账分列、同源合计、单账号来源');

    await assert.rejects(new PluginPanel({ getConfig: () => ({ adminPanel: 'http://example.invalid/' }) }).detail(pkg, 'test'), /仅允许/);
    mode = 'redirect';
    await assert.rejects(new PluginPanel({ getConfig: () => config }).detail(pkg, 'test'), /跨站/);
    mode = 'denied';
    await assert.rejects(new PluginPanel({ getConfig: () => config }).detail(pkg, 'test'), /鉴权失败/);
    mode = 'bad';
    await assert.rejects(panel.detail(pkg, 'test'), /不兼容/);
    mode = 'large';
    const small = new PluginPanel({ getConfig: () => config, maxBytes: 1000 });
    await assert.rejects(small.detail(pkg, 'test'), /响应过大|响应中断/);
    mode = 'timeout';
    await assert.rejects(new PluginPanel({ getConfig: () => config, timeoutMs: 50 }).detail(pkg, 'test'), /超时/);
    console.log('PASS 插件面板：会话鉴权、脱敏、多 provider、操作归属、动态登录、保存保留配置、HTTP 路由与错误边界');
  } finally {
    adapter.magpieConfigDir = originalConfigDir;
    if (originalBillsBase === undefined) delete process.env.RACCOON_BILLS_BASE;
    else process.env.RACCOON_BILLS_BASE = originalBillsBase;
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    if (api) { api.server.closeAllConnections(); await api.close(); }
    stub.closeAllConnections();
    await new Promise((resolve) => stub.close(resolve));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
