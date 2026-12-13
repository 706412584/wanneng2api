'use strict';
/**
 * account-transfer.js — 插件账号的 JSON 导入/导出（纯 Node 模块）
 *
 * 支持的格式：
 *   raccoon    小浣熊导出（phone / password / uid / access_token …）
 *   aws-quick  Amazon Quick 导出（{credentials:[{apiKey:"oauth:…"}]}）
 *
 * 导入只更新 magpie 自己读取的账号数据文件；带密码的小浣熊账号自动交给
 * 保活模块（raccoon-keeper）加密保存，到期前用密码续期。
 */

const crypto = require('crypto');
const magpieStore = require('./magpie-account-store');

const SUPPORTED = ['raccoon', 'aws-quick'];

function decodeJwtClaims(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

function jwtUid(token) {
  const claims = decodeJwtClaims(token);
  return String((claims && claims.sub) || '').trim();
}

function jwtExpiry(token) {
  const claims = decodeJwtClaims(token);
  const exp = Number(claims && claims.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

function normalizeProvider(provider) {
  const id = String(provider || '').trim();
  if (!SUPPORTED.includes(id)) throw new Error(`不支持导入/导出的 provider：${id || '（空）'}`);
  return id;
}

// ── Amazon Quick ────────────────────────────────────────────────────────────

function parseAwsQuickText(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch (e) { throw new Error(`凭证文件不是合法 JSON：${e.message}`); }
  const list = Array.isArray(data) ? data
    : Array.isArray(data && data.credentials) ? data.credentials
      : Array.isArray(data && data.accounts) ? data.accounts
        : data && typeof data === 'object' ? [data] : [];
  const rows = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const apiKey = String(raw.apiKey || raw.api_key || '').trim();
    let token = {};
    if (apiKey.startsWith('oauth:')) {
      try { token = JSON.parse(Buffer.from(apiKey.slice(6), 'base64').toString('utf8')); } catch { token = {}; }
    }
    const access = String(token.accessToken || raw.access_token || raw.access || '').trim();
    const refresh = String(token.refreshToken || raw.refresh_token || raw.refresh || '').trim();
    if (!access && !refresh) continue;
    const region = String(token.region || raw.region || 'us-east-1').trim() || 'us-east-1';
    rows.push({
      access,
      refresh,
      expires: Number(token.expiresAt || raw.expires_at || raw.expires || 0) || jwtExpiry(access),
      awsAccountId: String(raw.accountId || token.accountId || '').trim(),
      email: String(raw.email || token.email || '').trim(),
      region,
      issuerUrl: String(token.issuerUrl || '').trim(),
      wsHost: String(token.wsHost || '').trim(),
      clientId: String(token.clientId || '').trim(),
      clientSecret: String(token.clientSecret || '').trim(),
      password: String(raw.password || '').trim(),
    });
  }
  if (!rows.length) throw new Error('没有找到可导入的 Amazon Quick 账号');
  return rows;
}

function awsQuickEntry(row, previous = {}) {
  const region = row.region || previous.region || 'us-east-1';
  return {
    ...previous,
    type: 'oauth',
    access: row.access || previous.access || '',
    refresh: row.refresh || previous.refresh || '',
    expires: row.expires || previous.expires || jwtExpiry(row.access),
    accountId: row.email || previous.accountId || row.awsAccountId,
    email: row.email || previous.email || '',
    displayName: previous.displayName || '',
    accountName: row.awsAccountId || previous.accountName || '',
    actorArn: previous.actorArn || '',
    awsAccountId: row.awsAccountId || previous.awsAccountId || '',
    quickProvider: previous.quickProvider || 'social',
    stage: previous.stage || 'prod',
    region,
    tenantUrl: row.wsHost ? `https://${row.wsHost}` : (previous.tenantUrl || ''),
    wsHost: row.wsHost || previous.wsHost || '',
    wsPath: previous.wsPath || '',
    clientId: row.clientId || previous.clientId || '',
    clientSecret: row.clientSecret || previous.clientSecret || '',
    issuerUrl: row.issuerUrl || previous.issuerUrl || '',
    idcRegion: previous.idcRegion || region,
    tokenEndpoint: previous.tokenEndpoint || `https://oidc.${region}.amazonaws.com/token`,
    redirectUri: previous.redirectUri || '',
    deviceId: previous.deviceId || crypto.randomUUID(),
  };
}

function findAwsQuickEntry(auths, row) {
  for (const [home, entry] of Object.entries(auths)) {
    if (!home.startsWith('aws-quick') || !entry || typeof entry !== 'object') continue;
    if (row.email && (entry.email === row.email || entry.accountId === row.email)) return { home, entry };
    if (row.awsAccountId && (entry.awsAccountId === row.awsAccountId || entry.accountName === row.awsAccountId)) {
      return { home, entry };
    }
  }
  return null;
}

function importAwsQuick({ text, magpieDir }) {
  const rows = parseAwsQuickText(text);
  const auths = magpieStore.readAuths(magpieDir);
  const imported = [];
  for (const row of rows) {
    const found = findAwsQuickEntry(auths, row);
    const home = found ? found.home : (auths['aws-quick'] ? magpieStore.newHome('aws-quick', auths) : 'aws-quick');
    const entry = awsQuickEntry(row, found ? found.entry : {});
    auths[home] = entry;
    imported.push({
      accountId: entry.accountId,
      email: entry.email,
      created: !found,
      keepalive: false, // Amazon Quick 由 magpie 自带的 refresh 续期
    });
  }
  magpieStore.writeAuths(magpieDir, auths);
  for (const item of imported) {
    const home = Object.keys(auths).find((key) => key.startsWith('aws-quick')
      && auths[key].accountId === item.accountId) || '';
    if (home) magpieStore.ensureLogin(magpieDir, { agent: 'plugin:aws-quick', user: item.email || item.accountId, home, plan: 'Free Trial' });
  }
  return imported;
}

function exportAwsQuick({ magpieDir }) {
  const auths = magpieStore.readAuths(magpieDir);
  const credentials = [];
  for (const [home, entry] of Object.entries(auths)) {
    if (!home.startsWith('aws-quick') || !entry || typeof entry !== 'object') continue;
    const awsAccountId = entry.awsAccountId || entry.accountName || '';
    const email = entry.email || entry.accountId || '';
    if (!entry.access && !entry.refresh) continue;
    const token = {
      region: entry.region || 'us-east-1',
      issuerUrl: entry.issuerUrl || '',
      wsHost: entry.wsHost || '',
      clientId: entry.clientId || '',
      clientSecret: entry.clientSecret || '',
      refreshToken: entry.refresh || '',
      accessToken: entry.access || '',
      expiresAt: entry.expires || 0,
      accountId: awsAccountId,
      email,
    };
    credentials.push({
      accountId: awsAccountId,
      apiKey: `oauth:${Buffer.from(JSON.stringify(token), 'utf8').toString('base64')}`,
      email,
      provider: 'QuickSight',
      region: entry.region || 'us-east-1',
      status: 'success',
      ...(awsAccountId ? { workspaceUrl: `https://quick.aws.com/sn/account/${awsAccountId}/start` } : {}),
    });
  }
  return { version: 1, provider: 'aws-quick', credentials };
}

// ── 小浣熊（由保活模块统一处理） ────────────────────────────────────────────

function raccoonExport({ keeper, includePasswords = false }) {
  if (!keeper || typeof keeper.exportRows !== 'function') throw new Error('保活模块不可用，无法导出小浣熊账号');
  return { version: 1, provider: 'raccoon', accounts: keeper.exportRows({ includePasswords: !!includePasswords }) };
}

// ── 对外入口 ────────────────────────────────────────────────────────────────

async function importAccounts({ provider, text, magpieDir, keeper }) {
  const id = normalizeProvider(provider);
  if (id === 'raccoon') {
    if (!keeper) throw new Error('保活模块不可用，无法导入小浣熊账号');
    return keeper.importText(text);
  }
  const imported = importAwsQuick({ text, magpieDir });
  return { ok: true, imported };
}

function exportAccounts({ provider, magpieDir, keeper, includePasswords = false }) {
  const id = normalizeProvider(provider);
  if (id === 'raccoon') return raccoonExport({ keeper, includePasswords });
  return exportAwsQuick({ magpieDir });
}

module.exports = {
  SUPPORTED,
  normalizeProvider,
  importAccounts,
  exportAccounts,
  parseAwsQuickText,
  exportAwsQuick,
  importAwsQuick,
  raccoonExport,
};