'use strict';
// 领取页回归：上游账号被禁用（403 COMMON_USER_DISABLED / 200009）时
// 必须显示明确提示并自动关窗，不能把窗口留在屏上。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { claimPageHtml } = require('../src/raccoon-claim-page');

async function main() {
  const html = claimPageHtml({ token: 't'.repeat(40) });
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(inline.length, '领取页应包含内联脚本');

  const status = { textContent: '', style: {} };
  const busy = { style: {} };
  const button = { style: {}, click() {} };
  let closed = false;
  const windowObj = {
    initAliyunCaptcha() {},
    close() { closed = true; },
    __claimDone() {},
  };
  const context = {
    window: windowObj,
    document: {
      title: '',
      getElementById(id) {
        if (id === 'status') return status;
        if (id === 'busy') return busy;
        if (id === 'claim-btn') return button;
        return null;
      },
    },
    fetch: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({
        code: 200009,
        biz_code: 'COMMON_USER_DISABLED',
        message: 'user_disabled_error',
      }),
    }),
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.runInNewContext(inline.at(-1), context, { filename: 'raccoon-claim-page.js' });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.match(status.textContent, /账号已被上游禁用/, '应给出账号被禁用的明确提示');
  assert.equal(closed, true, '禁用是终态，必须自动关闭领取窗');
  console.log('PASS 小浣熊领取页：账号被上游禁用时明确提示并自动关窗');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
