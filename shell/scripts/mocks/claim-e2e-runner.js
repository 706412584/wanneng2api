'use strict';
// claim-e2e-runner.js — Electron 端到端最小宿主：复用壳 main.js 的
// 同源拦截 + 领取页，跑完自动关窗退出。窗口保留 150s 上限。
const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const { claimPageHtml } = require('../../src/raccoon-claim-page');

const TOKEN = process.argv[2] || '';
const ORIGIN = 'https://xiaohuanxiong.com';
const PAGE_PATH = '/__wanneng-claim';

app.whenReady().then(() => {
  const { net } = require('electron');
  const part = 'raccoon-claim-e2e-' + Date.now();
  const ses = session.fromPartition(part);
  const html = claimPageHtml({ token: TOKEN });
  ses.protocol.handle('https', (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'xiaohuanxiong.com' && url.pathname === PAGE_PATH) {
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return net.fetch(request);
  });
  const win = new BrowserWindow({
    width: 470, height: 600, show: true,
    webPreferences: { partition: part, nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  const started = Date.now();
  const finish = (why) => { console.log('RUNNER DONE:', why); app.exit(0); };
  win.webContents.on('page-title-update', (_e, title) => {
    console.log('TITLE:', title);
    if (/已领取|已领取过|处理中|失败|过期|忙碌/.test(String(title))) finish('title:' + title);
  });
  win.on('closed', () => finish('closed'));
  win.loadURL(ORIGIN + PAGE_PATH).catch((e) => { console.log('LOAD ERR', e.message); app.exit(1); });
  setTimeout(() => finish('timeout-150s'), 150000);
});
