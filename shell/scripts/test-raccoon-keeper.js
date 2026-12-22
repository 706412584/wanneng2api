'use strict';
// 小浣熊账号保活回归：本地加密、导入、续期、列表脱敏。只用临时目录与桩。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { RaccoonKeeper, encryptCredential } = require('../src/raccoon-keeper');
const { ApiServer } = require('../src/api-server');

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const jwt = ({ sub = 'pu-test-account', exp = Math.floor(Date.now() / 1000) + 30 * 86400 } = {}) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp })}.sig`;

function loginResponse(access, expiresAtSec) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 'OK', data: { access_token: access, token_type: 'bearer', expires_at: expiresAtSec } }),
  };
}

function decryptCredential(blob) {
  const raw = Buffer.from(blob, 'base64');
  const iv = raw.subarray(0, 16);
  const data = raw.subarray(16);
  const d = crypto.createDecipheriv('aes-128-cfb', Buffer.from('senseraccoon2023'), iv);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-raccoon-keeper-'));
  const dataDir = path.join(root, 'data');
  const magpieDir = path.join(root, 'magpie');
  fs.mkdirSync(magpieDir, { recursive: true });
  fs.writeFileSync(path.join(magpieDir, 'plugin-auth.json'), JSON.stringify({ raccoon: { type: 'oauth', accountId: 'old', access: 'x', expires: 1 } }, null, 2));
  fs.writeFileSync(path.join(magpieDir, 'logins.json'), '[]');

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return loginResponse(jwt(), Math.floor(Date.now() / 1000) + 30 * 86400);
  };
  const keeper = new RaccoonKeeper({ dataDir, magpieDir, fetchImpl });
  try {
    const future = Math.floor(Date.now() / 1000) + 20 * 86400;
    const access = jwt();
    const result = await keeper.importText(JSON.stringify({
      phone: '15140262743', password: 'Yy.123456', uid: 'pu-test-account',
      access_token: access, expires_at: future,
    }));
    assert.equal(result.imported.length, 1);
    assert.equal(result.imported[0].created, true);

    const auths = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
    const entry = Object.entries(auths).find(([home]) => home.startsWith('raccoon#'));
    assert.ok(entry, '导入后应创建小浣熊账号');
    assert.equal(entry[1].access, access);
    assert.equal(entry[1].phone, '151****2743', '手机号应脱敏存储');
    assert.equal(entry[1].expires, future * 1000);
    const logins = JSON.parse(fs.readFileSync(path.join(magpieDir, 'logins.json'), 'utf8'));
    assert.equal(logins.filter((row) => row.agent === 'plugin:raccoon').length, 1);

    const raw = fs.readFileSync(path.join(dataDir, 'raccoon-keeper.json'), 'utf8');
    assert.ok(!raw.includes('Yy.123456'), '保活文件不能出现明文密码');

    const list = keeper.list();
    assert.equal(list.accounts.length, 1);
    assert.equal(list.accounts[0].phone, '151****2743');
    assert.ok(!('password' in list.accounts[0]) && !('passwordEnc' in list.accounts[0]), '列表不能返回密码');
    assert.ok(!('loginPhone' in list.accounts[0]), '列表不能返回完整手机号');

    // 续期：桩返回新令牌，账号文件与记录都要更新
    const newAccess = jwt({ exp: Math.floor(Date.now() / 1000) + 40 * 86400 });
    fetchImpl.calls = calls;
    const renewer = new RaccoonKeeper({
      dataDir, magpieDir,
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return loginResponse(newAccess, Math.floor(Date.now() / 1000) + 40 * 86400);
      },
    });
    const renewed = await renewer.renew(list.accounts[0].id);
    assert.equal(renewed.ok, true);
    const after = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
    const updated = Object.entries(after).find(([home]) => home.startsWith('raccoon#'));
    assert.equal(updated[1].access, newAccess, '续期后应写入新令牌');
    assert.ok(updated[1].expires > future * 1000, '到期时间应延长');
    assert.equal(decryptCredential(calls.at(-1).body.password), 'Yy.123456', '登录请求应携带解密后的密码');
    assert.equal(decryptCredential(calls.at(-1).body.phone), '15140262743');

    // 再次导入同一账号：更新而不是新建
    const again = await renewer.importText(JSON.stringify({
      phone: '15140262743', password: 'Yy.123456', uid: 'pu-test-account',
      access_token: newAccess, expires_at: Math.floor(Date.now() / 1000) + 40 * 86400,
    }));
    assert.equal(again.imported[0].created, false);
    assert.equal(again.accounts.length, 1, '同一账号不能重复添加');
    const logins2 = JSON.parse(fs.readFileSync(path.join(magpieDir, 'logins.json'), 'utf8'));
    assert.equal(logins2.filter((row) => row.agent === 'plugin:raccoon').length, 1);

    // 只有 token 的账号也能导入，但不进入保活记录
    const tokenOnlyUid = 'pu-token-only';
    const tokenOnly = await renewer.importText(JSON.stringify({
      phone: '13900001111', uid: tokenOnlyUid,
      access_token: jwt({ sub: tokenOnlyUid }), expires_at: Math.floor(Date.now() / 1000) + 20 * 86400,
    }));
    assert.equal(tokenOnly.imported[0].keepalive, false);
    assert.equal(tokenOnly.accounts.length, 1, '无密码账号不应新增保活记录');
    const tokenAuths = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
    assert.ok(Object.entries(tokenAuths).some(([home, entry]) => home.startsWith('raccoon') && entry.uid === tokenOnlyUid), '无密码账号仍要写入 magpie');

    // 导出：默认不带密码，显式要求才解密
    const exported = renewer.exportRows().find((row) => row.uid === 'pu-test-account');
    assert.ok(exported && !('password' in exported), '默认导出不能带密码');
    const exportedPw = renewer.exportRows({ includePasswords: true }).find((row) => row.uid === 'pu-test-account');
    assert.equal(exportedPw.password, 'Yy.123456');

    // 巡检：剩余充足时不登录；剩余不足 7 天时自动续期
    const before = calls.length;
    await renewer._tick();
    assert.equal(calls.length, before, '剩余超过 7 天不应重复登录');
    const file = path.join(dataDir, 'raccoon-keeper.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.accounts[0].lastTokenExpires = Date.now() + 2 * 86400 * 1000;
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    await renewer._tick();
    assert.equal(calls.length, before + 1, '剩余不足 7 天应自动续期');

    // 改密码：保存后登录请求使用新密码
    const id = renewer.list().accounts[0].id;
    await renewer.setPassword(id, 'NewPass123!');
    await renewer.renew(id);
    assert.equal(decryptCredential(calls.at(-1).body.password), 'NewPass123!');

    // 凭据格式错误给出明确提示
    await assert.rejects(() => renewer.importText('not-json'), /不是合法 JSON/);
    await assert.rejects(() => renewer.importText(JSON.stringify({ phone: '15140262743', password: '' })), /没有找到可导入/);

    // claimTokenFor：只给未过期的账号发领取用 token
    const claimId = renewer.list().accounts[0].id;
    const t1 = renewer.claimTokenFor(claimId);
    assert.ok(t1 && t1.token === newAccess, '应返回 magpie 里的当前令牌');
    const t2 = renewer.claimTokenFor('no-such-account');
    assert.equal(t2, null);
    {
      const file2 = path.join(dataDir, 'raccoon-keeper.json');
      const d2 = JSON.parse(fs.readFileSync(file2, 'utf8'));
      const exp = d2.accounts[0].lastTokenExpires;
      d2.accounts[0].lastTokenExpires = Date.now() + 1000;
      fs.writeFileSync(file2, JSON.stringify(d2, null, 2));
      // magpie 侧令牌仍在有效期：claimTokenFor 以 magpie 为准
      assert.equal(renewer.claimTokenFor(claimId).token, newAccess);
      d2.accounts[0].lastTokenExpires = exp;
      fs.writeFileSync(file2, JSON.stringify(d2, null, 2));
    }
    {
      // magpie 侧令牌过期 → 不发死钥匙（定位到该账号自己的 home，避免
      // 误改 token-only 账号的条目）
      const authFile2 = path.join(magpieDir, 'plugin-auth.json');
      const a2 = JSON.parse(fs.readFileSync(authFile2, 'utf8'));
      const myHome = Object.keys(a2).find((k) => a2[k] && a2[k].uid === 'pu-test-account');
      const oldExpires = a2[myHome].expires;
      a2[myHome].expires = Date.now() - 1000;
      fs.writeFileSync(authFile2, JSON.stringify(a2, null, 2));
      assert.equal(renewer.claimTokenFor(claimId), null, '过期令牌不应下发');
      a2[myHome].expires = oldExpires;
      fs.writeFileSync(authFile2, JSON.stringify(a2, null, 2));
    }

    // 按接口分别返回签到状态和流水，避免用同一份账单响应掩盖主路径的错误。
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const midnight = Date.parse(`${today}T00:00:00+08:00`);
    let dailyClaim;
    let dailyPoints;
    let billsAvailable = true;
    const claimer = new RaccoonKeeper({
      dataDir, magpieDir,
      fetchImpl: async (url) => {
        calls.push({ url });
        const ok = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });
        if (url.endsWith('/office/v3/setting_info')) return ok({ daily_point_claim: dailyClaim });
        if (url.endsWith('/points/v1/balance')) return ok({ daily_points: dailyPoints });
        if (billsAvailable && url.includes('/points/v2/bills?type=income')) {
          return ok({ items: [{ biz_type: 'daily_grant', points: 300, grant_at: today, expire_at: '2099-01-01' }] });
        }
        return { ok: false, status: 503 };
      },
    });
    {
      const t = await claimer.claimedToday('no-such-account');
      assert.equal(t, null, '没有登录态的账号应返回 null');
      const id2 = renewer.list().accounts[0].id;
      const claimed = await claimer.claimedToday(id2);
      assert.equal(claimed.state, 'claimed', '今天的 daily_grant 存在应判为已领取');
      assert.equal(claimed.points, 300);
      assert.ok(calls.at(-1).url.includes('/points/v2/bills?type=income'), '应读收入流水');

      for (const status of [undefined, 'unknown', 'inactive']) {
        dailyClaim = { business_date_timestamp: midnight, status };
        assert.equal((await claimer.claimedToday(id2)).state, 'claimed', `${status} 不能覆盖今日入账记录`);
      }
      dailyClaim = { business_date_timestamp: midnight - 1, status: 'claimable' };
      assert.equal((await claimer.claimedToday(id2)).state, 'claimed', '北京时间零点之前的状态不能用于今天');
      billsAvailable = false;
      dailyClaim = { business_date_timestamp: midnight, status: 'unknown' };
      assert.equal((await claimer.claimedToday(id2)).state, 'unknown', '两种来源都不确定时不得推断可领取');
      dailyClaim = { business_date_timestamp: midnight, status: 'claimed', points: 125 };
      assert.deepEqual(await claimer.claimedToday(id2), { state: 'claimed', points: 125 });
      dailyClaim = { business_date_timestamp: midnight, status: 'claimable' };
      assert.deepEqual(await claimer.claimedToday(id2), { state: 'claimable' });
      billsAvailable = true;

      // 额度兜底：账单读不到时给 null（保持内核原状），读到时给每日池窗口
      const quota = await claimer.raccoonQuotaWindows(id2);
      assert.ok(quota && quota.length === 1 && quota[0].name === '每日积分', '兜底应产出每日积分窗口');
      assert.equal(quota[0].amount, 300);
      assert.equal(quota[0].limit, 300);
      for (dailyPoints of [null, '', '   ', false, true, [], [25], {}, 'invalid', 'Infinity']) {
        const [w] = await claimer.raccoonQuotaWindows(id2);
        assert.equal(w.source, 'bills-fallback', `无效余额 ${JSON.stringify(dailyPoints)} 应回退账单`);
        assert.equal(w.amount, 300);
      }
      for (dailyPoints of [0, '0', 125, '125.5']) {
        const [w] = await claimer.raccoonQuotaWindows(id2);
        assert.equal(w.source, 'balance-fallback', '合法余额（包括零）不能被账单覆盖');
        assert.equal(w.amount, Math.floor(Number(dailyPoints)));
      }
      dailyPoints = null;
      billsAvailable = false;
      assert.equal(await claimer.raccoonQuotaWindows(id2), null, '无有效余额和账单时不能显示为零');
      const quotaNone = await claimer.raccoonQuotaWindows('no-such-account');
      assert.equal(quotaNone, null, '没有登录态时不应编造窗口');
      const claimerErr = new RaccoonKeeper({
        dataDir, magpieDir,
        fetchImpl: async () => ({ ok: false, status: 403 }),
      });
      assert.equal(await claimerErr.raccoonQuotaWindows(id2), null, '账单读不到时应返回 null');
    }

    // 本地领取账本：领取页确认成功后，即使 setting_info/bills 都 403，
    // 二次打开签到页也必须仍然显示已领取。
    {
      const id3 = renewer.list().accounts[0].id;
      claimer.recordClaim(id3, { date: today, points: 285 });
      dailyClaim = { business_date_timestamp: midnight, status: 'unknown' };
      billsAvailable = false;
      assert.deepEqual(await claimer.claimedToday(id3), { state: 'claimed', points: 285, source: 'local' });
      assert.throws(() => claimer.recordClaim('no-such-account', { date: today, points: 1 }), /未知的保活账号/);
      billsAvailable = true;
    }

    // 管理 API：列表、启停、拒绝未知操作
    const api = new ApiServer({
      store: { dataDir, getPlatform: () => null },
      manager: {}, updater: {},
      aliasSync: { start() {}, request() {}, close: async () => {} },
      raccoonKeeper: renewer,
    });
    await api.listen('127.0.0.1:0');
    const base = `http://127.0.0.1:${api.server.address().port}`;
    try {
      const listed = await (await fetch(`${base}/api/raccoon/keeper`)).json();
      assert.equal(listed.accounts.length, 1);
      assert.ok(!JSON.stringify(listed).includes('Yy.123456') && !JSON.stringify(listed).includes('NewPass123!'), '接口不能回传密码');
      const toggled = await (await fetch(`${base}/api/raccoon/keeper`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'toggle', id: listed.accounts[0].id, enabled: false }),
      })).json();
      assert.equal(toggled.accounts[0].enabled, false);
      const bad = await fetch(`${base}/api/raccoon/keeper`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unknown' }),
      });
      assert.equal(bad.status, 400);
    } finally {
      await api.close();
    }

    console.log('PASS 小浣熊保活：密码加密落盘、导入/更新账号、到期续期、列表脱敏、巡检、改密与管理 API');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });