'use strict';
// 插件账号 JSON 导入/导出回归：小浣熊（带密码自动保活）与 Amazon Quick。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const transfer = require('../src/account-transfer');
const { RaccoonKeeper } = require('../src/raccoon-keeper');

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const jwt = ({ sub = 'pu-transfer', exp = Math.floor(Date.now() / 1000) + 30 * 86400 } = {}) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp })}.sig`;

async function testRaccoon(root, magpieDir) {
  const keeper = new RaccoonKeeper({ dataDir: path.join(root, 'data'), magpieDir, fetchImpl: async () => { throw new Error('不应发起登录'); } });
  const text = JSON.stringify({
    phone: '15140262743', password: 'Yy.123456', uid: 'pu-transfer',
    access_token: jwt({ sub: 'pu-transfer' }), expires_at: Math.floor(Date.now() / 1000) + 20 * 86400,
  });
  const imported = await transfer.importAccounts({ provider: 'raccoon', text, magpieDir, keeper });
  assert.equal(imported.imported[0].keepalive, true);
  const withoutPw = transfer.exportAccounts({ provider: 'raccoon', magpieDir, keeper });
  assert.ok(!JSON.stringify(withoutPw).includes('Yy.123456'), '默认导出不能带密码');
  const withPw = transfer.exportAccounts({ provider: 'raccoon', magpieDir, keeper, includePasswords: true });
  assert.equal(withPw.accounts[0].password, 'Yy.123456');
  assert.equal(withPw.accounts[0].phone, '15140262743');
  assert.ok(withPw.accounts[0].access_token);
}

async function testAwsQuick(root, magpieDir) {
  const expiresAt = Date.now() + 30 * 86400 * 1000;
  const token = {
    region: 'us-east-1',
    issuerUrl: 'https://identitycenter.amazonaws.com/ssoins-test',
    wsHost: 'qbs-cell-test.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',
    clientId: 'client-id-test',
    clientSecret: 'client-secret-test',
    refreshToken: 'refresh-token-test',
    accessToken: 'access-token-test',
    expiresAt,
    accountId: '123456789012',
    email: 'quick@example.com',
  };
  const source = JSON.stringify({
    credentials: [{
      accountId: '123456789012',
      apiKey: `oauth:${Buffer.from(JSON.stringify(token), 'utf8').toString('base64')}`,
      email: 'quick@example.com',
      password: 'should-not-be-stored',
      provider: 'QuickSight',
      region: 'us-east-1',
      status: 'success',
    }],
  });
  const imported = await transfer.importAccounts({ provider: 'aws-quick', text: source, magpieDir });
  assert.equal(imported.imported.length, 1);
  assert.equal(imported.imported[0].created, true);

  const auths = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
  const entry = Object.entries(auths).find(([home, value]) => home.startsWith('aws-quick') && value.accountId === 'quick@example.com');
  assert.ok(entry, '应写入 Amazon Quick 账号');
  assert.equal(entry[1].access, 'access-token-test');
  assert.equal(entry[1].refresh, 'refresh-token-test');
  assert.equal(entry[1].clientId, 'client-id-test');
  assert.equal(entry[1].awsAccountId, '123456789012');
  assert.equal(entry[1].tenantUrl, `https://${token.wsHost}`);
  const logins = JSON.parse(fs.readFileSync(path.join(magpieDir, 'logins.json'), 'utf8'));
  assert.ok(logins.some((row) => row.agent === 'plugin:aws-quick' && row.user === 'quick@example.com'));
  assert.ok(!JSON.stringify(auths).includes('should-not-be-stored'), 'Amazon Quick 不保存密码');

  const exported = transfer.exportAccounts({ provider: 'aws-quick', magpieDir });
  assert.equal(exported.credentials.length, 1);
  const decoded = JSON.parse(Buffer.from(exported.credentials[0].apiKey.slice(6), 'base64').toString('utf8'));
  assert.equal(decoded.accessToken, 'access-token-test');
  assert.equal(decoded.refreshToken, 'refresh-token-test');
  assert.equal(decoded.accountId, '123456789012');
  assert.equal(decoded.email, 'quick@example.com');
  assert.equal(exported.credentials[0].provider, 'QuickSight');

  // 导出再导入：更新而不是重复创建
  const again = await transfer.importAccounts({ provider: 'aws-quick', text: JSON.stringify(exported), magpieDir });
  assert.equal(again.imported[0].created, false);
  const auths2 = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
  assert.equal(Object.keys(auths2).filter((home) => home.startsWith('aws-quick')).length, 1, '不能重复创建账号');
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2a-transfer-'));
  const magpieDir = path.join(root, 'magpie');
  fs.mkdirSync(magpieDir, { recursive: true });
  fs.writeFileSync(path.join(magpieDir, 'plugin-auth.json'), '{}');
  fs.writeFileSync(path.join(magpieDir, 'logins.json'), '[]');
  try {
    await testRaccoon(root, magpieDir);
    await testAwsQuick(root, magpieDir);
    assert.throws(() => transfer.normalizeProvider('unknown'), /不支持/);
    console.log('PASS 账号 JSON 导入/导出：小浣熊带密码保活、Amazon Quick 导入、导出与往返更新');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });