'use strict';
/**
 * raccoon-keeper.js — 商汤小浣熊账号保活（纯 Node 模块）
 *
 * 背景：小浣熊插件的 access token 只有 30 天，刷新接口只原样返回同一张
 * 令牌，不会延长。带手机号+密码的账号可以定期用密码重新登录，换一张新的
 * 30 天通行证。
 *
 * 存储：dataDir/raccoon-keeper.json（密码 AES-256-GCM 加密），密钥放
 * dataDir/raccoon-keeper.key（0600；也可用 WANNENG_KEEPER_KEY 提供）。
 *
 * 边界：不修改 magpie 程序/插件/设置，只在续期成功后更新 magpie 自己
 * 读取的账号数据文件（plugin-auth.json / logins.json），与手工重新登录
 * 的结果一致。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const magpieStore = require('./magpie-account-store');

const AUTH_BASE = (process.env.RACCOON_AUTH_BASE || 'https://xiaohuanxiong.com/api/iam/v1').replace(/\/+$/, '');
// 小浣熊网页登录用它加密手机号与密码（AES-128-CFB，官方登录页的
// config.publicKey）。站点改配置时可用 RACCOON_CREDENTIAL_KEY 覆盖。
const CREDENTIAL_KEY = process.env.RACCOON_CREDENTIAL_KEY || 'senseraccoon2023';
const NATION_CODE = '+86';

const REFRESH_WINDOW_MS = 7 * 24 * 3600 * 1000; // 剩余不足 7 天就续期
const CHECK_INTERVAL_MS = 6 * 3600 * 1000;      // 每 6 小时巡检一次
const LOGIN_TIMEOUT_MS = 30_000;

function beijingDay(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function todayGrant(items) {
  const today = beijingDay();
  return items.find((x) => x?.biz_type === 'daily_grant'
    && String(x.grant_at || x.created_at || '').slice(0, 10) === today);
}

const MASK = (phone) => {
  const s = String(phone || '');
  if (s.length < 7) return s;
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
};

/** 与网页登录一致的凭据加密：AES-<key bits>-CFB，iv 前置，Base64 */
function encryptCredential(text) {
  const key = Buffer.from(CREDENTIAL_KEY, 'utf8');
  if (![16, 24, 32].includes(key.length)) throw new Error('小浣熊凭据加密密钥长度无效');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(`aes-${key.length * 8}-cfb`, key, iv);
  return Buffer.concat([iv, cipher.update(Buffer.from(String(text), 'utf8')), cipher.final()]).toString('base64');
}

function decodeJwt(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

function jwtExpiry(token) {
  const claims = decodeJwt(token);
  const exp = Number(claims && claims.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

function jwtUid(token) {
  const claims = decodeJwt(token);
  return String((claims && claims.sub) || '').trim();
}

/** 从导出 JSON 里取出账号；支持单对象、数组、{credentials}/{accounts} */
function parseCredentialText(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch (e) { throw new Error(`凭证文件不是合法 JSON：${e.message}`); }
  const items = [];
  const pushOne = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    // 有的导出把同一份字段同时放在顶层和 account 里；顶层优先
    const acc = raw.account && typeof raw.account === 'object' ? { ...raw.account, ...raw } : raw;
    const phone = String(acc.login_account || acc.phone || '').replace(/\D/g, '');
    const password = String(acc.password || '');
    const access = String(acc.access_token || acc.at || acc.token || '').trim();
    const uid = String(acc.uid || acc.user_id || acc.userId || jwtUid(access) || '').trim();
    const expiresRaw = Number(acc.expires_at || 0);
    const expires = Number.isFinite(expiresRaw) && expiresRaw > 0 ? expiresRaw * 1000 : jwtExpiry(access);
    if (!phone && !uid) return;
    if (!password && !access) return;
    items.push({ phone, password, access, uid, expires });
  };
  if (Array.isArray(data)) data.forEach(pushOne);
  else if (data && Array.isArray(data.credentials)) data.credentials.forEach(pushOne);
  else if (data && Array.isArray(data.accounts)) data.accounts.forEach(pushOne);
  else pushOne(data);
  if (!items.length) throw new Error('没有找到可导入的小浣熊账号（需要手机号/密码或 token）');
  return items;
}

class RaccoonKeeper {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir      壳的数据目录
   * @param {string} [opts.magpieDir]  magpie 配置目录（测试用；默认自动探测）
   * @param {Function} [opts.fetchImpl] 测试注入
   * @param {object} [opts.logger]
   */
  constructor({ dataDir, magpieDir = '', fetchImpl = null, logger = null } = {}) {
    this.dataDir = dataDir;
    this.magpieDir = magpieDir;
    this.fetchImpl = fetchImpl;
    this.log = logger || { info: () => {}, warn: () => {}, error: () => {} };
    this.timer = null;
    this.running = null;
  }

  get file() { return path.join(this.dataDir, 'raccoon-keeper.json'); }
  get keyFile() { return path.join(this.dataDir, 'raccoon-keeper.key'); }

  _fetch(url, init) {
    const impl = this.fetchImpl || globalThis.fetch;
    if (typeof impl !== 'function') throw new Error('运行时没有 fetch，无法登录小浣熊');
    return impl(url, init);
  }

  // ── 本地密钥与加解密 ──
  _key() {
    const envKey = String(process.env.WANNENG_KEEPER_KEY || '').trim();
    if (envKey) {
      const buf = Buffer.from(envKey, 'base64');
      if (buf.length === 32) return buf;
      throw new Error('WANNENG_KEEPER_KEY 必须是 32 字节的 Base64');
    }
    try {
      const saved = fs.readFileSync(this.keyFile);
      if (saved.length === 32) return saved;
    } catch { /* 首次使用 */ }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key, { mode: 0o600, flag: 'wx' });
    return key;
  }

  _encryptSecret(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._key(), iv);
    const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.');
  }

  _decryptSecret(blob) {
    const [v, ivB64, tagB64, dataB64] = String(blob || '').split('.');
    if (v !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new Error('保存的密码格式不可识别');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this._key(), Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  }

  // ── 状态文件 ──
  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { version: 1, accounts: Array.isArray(data && data.accounts) ? data.accounts : [] };
    } catch {
      return { version: 1, accounts: [] };
    }
  }

  _write(data) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return data;
  }

  // ── magpie 账号数据（只读写它自己会读的文件） ──
  _magpieDir() {
    if (this.magpieDir) return this.magpieDir;
    return require('./magpie-adapter').magpieConfigDir();
  }

  /** 当前使用的 magpie 配置目录（导入/导出共用） */
  configDir() { return this._magpieDir(); }

  _findMagpieEntryIn(auths, { uid, accountId, phone }) {
    for (const [home, entry] of Object.entries(auths)) {
      if (!home.startsWith('raccoon') || !entry || typeof entry !== 'object') continue;
      if (uid && entry.uid === uid) return { home, entry };
      if (accountId && entry.accountId === accountId) return { home, entry };
      if (phone && entry.phone === MASK(phone)) return { home, entry };
    }
    return null;
  }

  _applyToMagpie({ uid, phone, accountId, access, expires }) {
    const dir = this._magpieDir();
    const auths = magpieStore.readAuths(dir);
    const found = this._findMagpieEntryIn(auths, { uid, accountId, phone });
    const home = found ? found.home : magpieStore.newHome('raccoon', auths);
    const entry = {
      ...(found ? found.entry : {}),
      type: 'oauth',
      access,
      // 小浣熊的刷新接口原样返回同一张令牌；刷新字段与 access 保持一致，
      // 让 magpie 在到期前调用 refresh 时至少不会空着。
      refresh: access,
      expires,
      accountId: accountId || (uid ? `Raccoon-${uid}` : (found && found.entry.accountId) || 'Raccoon'),
      ...(phone ? { phone: MASK(phone), cardName: MASK(phone) } : {}),
      ...(uid ? { uid } : {}),
      onboardingSettled: found ? !!found.entry.onboardingSettled : true,
    };
    auths[home] = entry;
    magpieStore.writeAuths(dir, auths);
    magpieStore.ensureLogin(dir, { agent: 'plugin:raccoon', user: entry.accountId, home });
    return { home, created: !found, accountId: entry.accountId };
  }

  // ── 密码登录 ──
  async _passwordLogin(phone, password) {
    const res = await this._fetch(`${AUTH_BASE}/auth/login/password/phone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        nation_code: NATION_CODE,
        phone: encryptCredential(phone),
        password: encryptCredential(password),
      }),
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    });
    const text = await res.text();
    let payload = {};
    try { payload = JSON.parse(text) || {}; } catch { /* 非 JSON */ }
    const data = payload.data || {};
    const access = String(data.access_token || '').replace(/^Bearer\s+/i, '');
    if (!res.ok || payload.code !== 'OK' || !access) {
      const code = String(payload.code || `HTTP ${res.status}`);
      const why = {
        AUTH_ACCOUNT_OR_PASSWORD_INVALID: '账号或密码错误',
        COMMON_RATE_LIMITED: '请求过于频繁，请稍后再试',
        AUTH_ACCOUNT_NOT_FOUND: '账号不存在',
      }[code] || (payload.message || payload.msg || text.slice(0, 160) || `HTTP ${res.status}`);
      throw new Error(`小浣熊密码登录失败：${why}`);
    }
    const expires = Number(data.expires_at) > 0 ? Number(data.expires_at) * 1000 : jwtExpiry(access);
    return { access, expires, uid: jwtUid(access) };
  }

  // ── 对外操作 ──
  list() {
    const data = this._read();
    return {
      accounts: data.accounts.map((row) => ({
        id: row.id,
        phone: row.phone,
        accountId: row.accountId,
        home: row.home,
        enabled: row.enabled !== false,
        expiresAt: row.lastTokenExpires || 0,
        daysLeft: row.lastTokenExpires ? Math.ceil((row.lastTokenExpires - Date.now()) / 86400000) : null,
        lastLoginAt: row.lastLoginAt || 0,
        lastError: row.lastError || '',
      })),
      magpieDir: this._magpieDir(),
    };
  }

  /**
   * 导出账号（供账号导入/导出使用）。
   * 默认不带密码；显式要求时才解密写入导出内容。
   */
  exportRows({ includePasswords = false } = {}) {
    const dir = this._magpieDir();
    const auths = magpieStore.readAuths(dir);
    const records = this._read().accounts;
    const rows = [];
    for (const [home, entry] of Object.entries(auths)) {
      if (!home.startsWith('raccoon') || !entry || typeof entry !== 'object') continue;
      const record = records.find((row) => row.home === home || (entry.uid && row.uid === entry.uid));
      rows.push({
        phone: record ? record.loginPhone : (entry.phone || ''),
        ...(includePasswords && record ? { password: this._decryptSecret(record.passwordEnc) } : {}),
        uid: entry.uid || (record && record.uid) || '',
        account_id: entry.accountId || '',
        access_token: entry.access || '',
        refresh_token: entry.refresh || '',
        expires_at: entry.expires ? Math.floor(entry.expires / 1000) : 0,
      });
    }
    return rows;
  }

  /**
   * 取某账号当前可用的 access token（自动领取窗用）。
   * id 可以是保活记录 id，也可以是 magpie 的 home / accountId。
   * 令牌已过期时返回 null——领取页拿死钥匙没有意义，前端应先续期。
   */
  claimTokenFor(id) {
    const records = this._read().accounts;
    const row = records.find((item) => item.id === id || item.home === id
      || (id && item.accountId === id) || (id && item.uid === id));
    const dir = this._magpieDir();
    const auths = magpieStore.readAuths(dir);
    let entry = null;
    if (row && row.home && auths[row.home]) entry = auths[row.home];
    if (!entry) {
      // 允许只存在于 magpie（未入保活）的账号
      const hit = this._findMagpieEntryIn(auths, { uid: row && row.uid, accountId: id, phone: row && row.loginPhone });
      if (hit) entry = hit.entry;
    }
    if (!entry || typeof entry.access !== 'string' || !entry.access) return null;
    const expires = Number(entry.expires) || 0;
    if (expires && expires <= Date.now() + 60_000) return null;
    return { token: entry.access, phone: (row && row.phone) || entry.phone || '', accountId: entry.accountId || '' };
  }

  /** 只采信北京时间当天的明确状态，缺失、未知或过期时改查入账流水。 */
  async claimedToday(id) {
    const today = beijingDay();
    // 判据零（本地账本）：领取页拿到上游 status=claimed 后由前端回写。
    // setting_info / bills 都可能被 WAF 403，不能因为查不到就抹掉已领取事实。
    const local = this._read().accounts.find((row) => row.id === id || row.home === id
      || (id && row.accountId === id) || (id && row.uid === id));
    if (local && local.lastClaimDate === today) {
      return { state: 'claimed', points: Math.floor(Number(local.lastClaimPoints) || 0), source: 'local' };
    }
    const account = this.claimTokenFor(id);
    if (!account) return null;
    try {
      const claim = (await this._fetchSettingInfo(account.token)).daily_point_claim;
      const stamp = Number(claim?.business_date_timestamp);
      if (Number.isFinite(stamp) && beijingDay(stamp) === beijingDay()) {
        if (claim.status === 'claimed') return { state: 'claimed', points: Math.floor(Number(claim.points) || 0) };
        if (claim.status === 'claimable') return { state: 'claimable' };
      }
    } catch { /* 继续查账单 */ }
    try {
      const grant = todayGrant(await this._incomeBills(account.token));
      return grant
        ? { state: 'claimed', points: Math.floor(Number(grant.points) || 0), expireAt: grant.expire_at || '' }
        : { state: 'claimable' };
    } catch (e) {
      return { state: 'unknown', reason: e.message };
    }
  }

  /** 账单接口基址：默认裸域（本机网络下 www 的 bills 路径被 WAF 拦）。 */
  _claimApiBase() {
    return String(process.env.RACCOON_BILLS_BASE || 'https://xiaohuanxiong.com').replace(/\/+$/, '');
  }

  /**
   * 读某账号的收入账单（原始行）。claimedToday 与额度兜底共用。
   * opts.timeoutMs / opts.deadline：额度兜底的性能红线——面板打开不能
   * 被慢账单拖死，默认 20s（签到核对），兜底路径传 5s。
   */
  async _incomeBills(token, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20_000;
    const deadline = Number(opts.deadline) > 0 ? Number(opts.deadline) : 0;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (deadline) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('额度兜底总预算已用完');
      signals.push(AbortSignal.timeout(left));
    }
    const res = await this._fetch(
      `${this._claimApiBase()}/api/web/points/v2/bills?type=income&paging.limit=100&paging.offset=0`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Client-Platform': 'desktop-windows-x64',
          'X-Client-Version': 'v1.0.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.any(signals),
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json().catch(() => null);
    const items = payload && payload.data && Array.isArray(payload.data.items) ? payload.data.items : null;
    if (!items) throw new Error('账单格式不兼容');
    return items;
  }

  /** 优先显示剩余余额，无法读取时仅报告今日入账，不将两者当成已用量。 */
  async raccoonQuotaWindows(id, opts = {}) {
    const account = this.claimTokenFor(id);
    if (!account || (opts.deadline && Date.now() >= opts.deadline)) return null;
    let points, source, resetsAt = '';
    try {
      points = await this._balanceDailyPoints(account.token, opts);
      source = 'balance-fallback';
    } catch {
      try {
        const grant = todayGrant(await this._incomeBills(account.token, opts));
        points = Number(grant?.points) || 0;
        resetsAt = String(grant?.expire_at || '');
        source = 'bills-fallback';
      } catch {
        return null;
      }
    }
    const amount = Math.max(0, Math.floor(points));
    return [{
      name: '每日积分', amount, limit: 300, used: null, percent: null,
      display: `${amount} / 300 credits`, unit: 'credits', resetsAt, source,
    }];
  }

  /** /points/v1/balance 的 daily_points（官方维护的每日池余额）。 */
  async _balanceDailyPoints(token, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 5_000;
    const deadline = Number(opts.deadline) > 0 ? Number(opts.deadline) : 0;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (deadline) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('额度兜底总预算已用完');
      signals.push(AbortSignal.timeout(left));
    }
    const res = await this._fetch(
      `${this._claimApiBase()}/api/web/points/v1/balance`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Client-Platform': 'desktop-windows-x64',
          'X-Client-Version': 'v1.0.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.any(signals),
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json().catch(() => null);
    const value = payload?.data?.daily_points;
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isFinite(n)) throw new Error('balance 格式不兼容');
    return n;
  }

  /** setting_info 完整负载（签到核对用），带超时预算。 */
  async _fetchSettingInfo(token, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10_000;
    const res = await this._fetch(
      `${this._claimApiBase()}/api/web/office/v3/setting_info`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Client-Platform': 'desktop-windows-x64',
          'X-Client-Version': 'v1.0.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== 'object' || !payload.data) throw new Error('setting_info 格式不兼容');
    return payload.data;
  }

  async _loginAndApply(row) {
    const password = this._decryptSecret(row.passwordEnc);
    const login = await this._passwordLogin(row.loginPhone, password);
    const applied = this._applyToMagpie({
      uid: row.uid || login.uid,
      phone: row.loginPhone,
      accountId: row.accountId,
      access: login.access,
      expires: login.expires,
    });
    row.uid = row.uid || login.uid;
    row.accountId = applied.accountId || row.accountId;
    row.home = applied.home;
    row.lastLoginAt = Date.now();
    row.lastTokenExpires = login.expires;
    row.lastError = '';
    row.updatedAt = Date.now();
    return { row, applied };
  }

  async renew(id) {
    const data = this._read();
    const row = data.accounts.find((item) => item.id === id);
    if (!row) throw new Error('未知的保活账号');
    try {
      const { row: next } = await this._loginAndApply(row);
      Object.assign(row, next);
      this._write(data);
      this.log.info(`[raccoon-keeper] ${row.phone} 续期成功，到期 ${new Date(row.lastTokenExpires).toISOString()}`);
      return { ok: true, account: this.list().accounts.find((a) => a.id === id) };
    } catch (e) {
      row.lastError = e.message;
      row.updatedAt = Date.now();
      this._write(data);
      this.log.warn(`[raccoon-keeper] ${row.phone} 续期失败: ${e.message}`);
      throw e;
    }
  }

  async importText(text) {
    const items = parseCredentialText(text);
    const data = this._read();
    const imported = [];
    for (const item of items) {
      // 有密码才做保活；只有 token 的账号仍然导入 magpie，但无法自动续期
      if (!item.access && !item.password) {
        throw new Error('账号既没有可用 token 也没有密码，无法导入');
      }
      if (item.password && !item.phone) {
        throw new Error('带密码的账号需要手机号才能自动保活');
      }
      let access = item.access;
      let expires = item.expires;
      let uid = item.uid;
      if (!access || (expires && expires <= Date.now() + 60_000)) {
        if (!item.password) throw new Error('token 已过期，且没有密码可用于重新登录');
        const login = await this._passwordLogin(item.phone, item.password);
        access = login.access;
        expires = login.expires;
        uid = uid || login.uid;
      }
      const applied = this._applyToMagpie({
        uid,
        phone: item.phone,
        accountId: uid ? `Raccoon-${uid}` : undefined,
        access,
        expires: expires || jwtExpiry(access),
      });
      let phoneMask = item.phone ? MASK(item.phone) : '';
      if (item.password) {
        const existing = data.accounts.find((row) => (uid && row.uid === uid)
          || row.home === applied.home
          || (item.phone && row.loginPhone === item.phone));
        const row = existing || { id: `rk_${crypto.randomBytes(8).toString('hex')}`, createdAt: Date.now() };
        Object.assign(row, {
          uid: uid || row.uid || '',
          accountId: applied.accountId,
          home: applied.home,
          phone: phoneMask,
          loginPhone: item.phone,
          passwordEnc: this._encryptSecret(item.password),
          enabled: row.enabled !== false,
          lastLoginAt: row.lastLoginAt || Date.now(),
          lastTokenExpires: expires || jwtExpiry(access),
          lastError: '',
          updatedAt: Date.now(),
        });
        if (!existing) data.accounts.push(row);
        phoneMask = row.phone;
      }
      imported.push({
        phone: phoneMask || applied.accountId,
        accountId: applied.accountId,
        created: applied.created,
        keepalive: !!item.password,
      });
    }
    this._write(data);
    this.log.info(`[raccoon-keeper] 导入 ${imported.length} 个账号（${imported.filter((x) => x.keepalive).length} 个可保活）`);
    return { ok: true, imported, ...this.list() };
  }

  remove(id) {
    const data = this._read();
    const before = data.accounts.length;
    data.accounts = data.accounts.filter((row) => row.id !== id);
    if (data.accounts.length === before) throw new Error('未知的保活账号');
    this._write(data);
    return { ok: true, ...this.list() };
  }

  /** 记录领取页确认过的当日领取结果（本地账本，跨页面/重启保留）。 */
  recordClaim(id, { date, points } = {}) {
    const day = String(date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('领取日期无效');
    const data = this._read();
    const row = data.accounts.find((item) => item.id === id || item.home === id
      || (id && item.accountId === id) || (id && item.uid === id));
    if (!row) throw new Error('未知的保活账号');
    row.lastClaimDate = day;
    row.lastClaimPoints = Math.max(0, Math.floor(Number(points) || 0));
    row.lastClaimAt = Date.now();
    row.updatedAt = Date.now();
    this._write(data);
    return { ok: true, id: row.id, date: row.lastClaimDate, points: row.lastClaimPoints };
  }

  setEnabled(id, enabled) {
    const data = this._read();
    const row = data.accounts.find((item) => item.id === id);
    if (!row) throw new Error('未知的保活账号');
    row.enabled = !!enabled;
    row.updatedAt = Date.now();
    this._write(data);
    return { ok: true, ...this.list() };
  }

  async setPassword(id, password) {
    const text = String(password || '');
    if (text.length < 6) throw new Error('密码至少 6 位');
    const data = this._read();
    const row = data.accounts.find((item) => item.id === id);
    if (!row) throw new Error('未知的保活账号');
    row.passwordEnc = this._encryptSecret(text);
    row.lastError = '';
    row.updatedAt = Date.now();
    this._write(data);
    return { ok: true, ...this.list() };
  }

  /** 巡检：只处理启用且剩余不足 7 天的账号 */
  async _tick() {
    if (this.running) return this.running;
    this.running = (async () => {
      const data = this._read();
      for (const row of data.accounts) {
        if (row.enabled === false) continue;
        const left = (row.lastTokenExpires || 0) - Date.now();
        if (left > REFRESH_WINDOW_MS) continue;
        try { await this.renew(row.id); }
        catch { /* 失败已写进 lastError，下一轮再试 */ }
      }
    })().finally(() => { this.running = null; });
    return this.running;
  }

  start() {
    if (this.timer) return;
    const run = () => { this._tick().catch((e) => this.log.warn(`[raccoon-keeper] 巡检失败: ${e.message}`)); };
    // 启动后 20 秒再跑，避免和壳启动/平台拉起抢资源
    const first = setTimeout(run, 20_000);
    if (first.unref) first.unref();
    this.timer = setInterval(run, CHECK_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

module.exports = { RaccoonKeeper, parseCredentialText, encryptCredential, MASK, REFRESH_WINDOW_MS };