'use strict';
// test-raccoon-claim-e2e.js — 开发模式壳的端到端验证（真实 Electron + 真实账号）
// 判定标准：领取窗跑完后，积分流水出现今日 daily_grant。
// 运行：node scripts/test-raccoon-claim-e2e.js <accountId或home>
//   需要桌面环境（Electron 需要显示器）；CI 里跳过。

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

async function billsToday(token) {
  const res = await fetch('https://xiaohuanxiong.com/api/web/points/v2/bills?paging.limit=20&type=income', {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Client-Platform': 'desktop-windows-x64',
      'X-Client-Version': 'v1.0.0',
      'X-Raccoon-Language': 'zh',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(20000),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload.code !== 0) throw new Error(`读流水失败 HTTP ${res.status} code=${payload.code}`);
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const rows = (payload.data && payload.data.items || []).filter((x) => String(x.biz_type) === 'daily_grant');
  return { today, rows: rows.map((x) => ({ day: (x.grant_at || x.created_at || '').slice(0, 10), points: x.points, expire: x.expire_at })) };
}

async function main() {
  const magpieDir = path.join(os.homedir(), '.config', 'magpie');
  const auths = JSON.parse(fs.readFileSync(path.join(magpieDir, 'plugin-auth.json'), 'utf8'));
  const needle = process.argv[2] || '01a26909-a83b';
  const hit = Object.entries(auths).find(([home, e]) => home.startsWith('raccoon')
    && (String(e.uid || '').includes(needle) || String(e.accountId || '').includes(needle)));
  if (!hit) throw new Error(`未找到账号：${needle}`);
  const [, entry] = hit;
  const before = await billsToday(entry.access);
  console.log('BEFORE', JSON.stringify(before));
  const hadToday = before.rows.some((r) => r.day === before.today);
  if (hadToday) {
    console.log('今日已有 daily_grant，无法用这个账号验证“从无到有”');
    process.exit(0);
  }

  // 直接用 Electron 主进程代码路径：不起整个壳，单独起一个最小 Electron
  // 脚本，复用 openRaccoonClaimWindow 的同源拦截与页面逻辑。
  const electronBin = path.join(path.dirname(require.resolve('electron')), 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
  const script = path.join(__dirname, 'mocks', 'claim-e2e-runner.js');
  const out = execFileSync(electronBin, [script, entry.access], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  console.log('---- electron output ----');
  console.log(out);

  const after = await billsToday(entry.access);
  console.log('AFTER', JSON.stringify(after));
  const ok = after.rows.some((r) => r.day === after.today);
  console.log(ok ? 'PASS 每日积分领取端到端（流水出现今日 daily_grant）'
    : 'FAIL 未在流水中看到今日 daily_grant');
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });