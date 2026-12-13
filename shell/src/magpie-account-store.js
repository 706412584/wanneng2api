'use strict';
/**
 * magpie-account-store.js — magpie 账号数据文件的读写（纯 Node 模块）
 *
 * magpie 的插件账号保存在它自己的配置目录：
 *   plugin-auth.json  账号凭据（键形如 raccoon、raccoon#xxxxxx）
 *   logins.json       账号列表（agent / user / home）
 *
 * 壳只在「用户明确导入或保活续期」时更新这两份文件，不修改 magpie
 * 程序或插件。写入前把上一版留成 .bak-wanneng，先写临时文件再原子改名。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const authFile = (dir) => path.join(dir, 'plugin-auth.json');
const loginFile = (dir) => path.join(dir, 'logins.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonSafe(file, value, mode = 0o600) {
  try {
    const before = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(`${file}.bak-wanneng`, before, { mode });
  } catch { /* 首次创建没有旧内容 */ }
  const tmp = `${file}.wanneng-tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

/** 读取 plugin-auth.json；结构不兼容时抛错，避免把账号文件写坏 */
function readAuths(dir) {
  const data = readJson(authFile(dir), null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`magpie 账号文件不可读或格式不兼容：${authFile(dir)}`);
  }
  return data;
}

const writeAuths = (dir, auths) => writeJsonSafe(authFile(dir), auths);
const readLogins = (dir) => {
  const data = readJson(loginFile(dir), null);
  return Array.isArray(data) ? data : null;
};
const writeLogins = (dir, logins) => writeJsonSafe(loginFile(dir), logins);

/** 为某插件分配一个不冲突的账号键（如 raccoon#a1b2c3） */
function newHome(prefix, existing) {
  for (let i = 0; i < 200; i++) {
    const home = `${prefix}#${crypto.randomBytes(3).toString('hex')}`;
    if (!existing[home]) return home;
  }
  throw new Error(`无法分配 ${prefix} 账号标识`);
}

/** 在 logins.json 里补一条账号记录；已有同 home 或同 user 时不重复 */
function ensureLogin(dir, { agent, user, home, plan = 'Free' }) {
  const logins = readLogins(dir);
  if (!logins) return false;
  const exists = logins.some((row) => row && row.agent === agent
    && (row.home === home || row.user === user));
  if (exists) return false;
  logins.push({
    id: crypto.randomBytes(8).toString('hex'),
    agent,
    user,
    plan,
    seen: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    on: true,
    auth: null,
    home,
  });
  writeLogins(dir, logins);
  return true;
}

module.exports = {
  authFile,
  loginFile,
  readJson,
  writeJsonSafe,
  readAuths,
  writeAuths,
  readLogins,
  writeLogins,
  newHome,
  ensureLogin,
};