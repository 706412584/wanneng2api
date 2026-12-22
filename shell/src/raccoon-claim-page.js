'use strict';
/**
 * raccoon-claim-page.js — 小浣熊每日积分自动领取页（注入 BrowserWindow 的 HTML）
 *
 * 纯 Node 模块，导出一个函数生成页面。页面自己完成整条官方流程：
 *   1. prepare（POST /points/v2/daily-claim/prepare）拿 claim_token
 *   2. 加载阿里云滑块 SDK（官方 /work 页同款 scene/prefix）
 *   3. 验证码回调里拿到 captcha_param，页面自己调 claim
 *   4. 结果通过 title 或 window.__claimResult 通知壳
 *
 * 壳只注入登录 token（Authorization Bearer），不代答验证码：
 * 滑块由阿里云 SDK 在页面里自行完成（多数情况无感通过）。
 */

function claimPageHtml({ token, origin = 'https://xiaohuanxiong.com', captcha = {} }) {
  const sceneId = captcha.sceneId || '1pkmy0x3';
  const prefix = captcha.prefix || 'hk1r5l';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>raccoon-claim</title>
<style>
  body{font-family:"Segoe UI",sans-serif;background:#f6f7fb;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;color:#1c2333}
  .card{background:#fff;border:1px solid #e3e6ef;border-radius:14px;padding:22px 26px;max-width:420px;width:92%;box-shadow:0 6px 24px rgba(20,30,60,.06)}
  h1{font-size:15px;margin:0 0 6px}
  p{font-size:12.5px;color:#66708a;margin:4px 0;line-height:1.6}
  #status{font-weight:600}
  .bar{height:4px;background:#e8ebf3;border-radius:2px;overflow:hidden;margin-top:10px}
  .bar>i{display:block;height:100%;width:30%;background:linear-gradient(90deg,#6ea8ff,#8de3ff);transition:width .4s;animation:slide 1.2s infinite}
  @keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(330%)}}
  #captcha-element{margin-top:8px}
</style></head>
<body><div class="card">
  <h1>小浣熊 · 每日积分自动领取</h1>
  <p>正在通过官方滑块验证并领取，通常几秒完成。若出现滑块，请拖动完成。</p>
  <p id="status">正在准备…</p>
  <div class="bar" id="busy"><i></i></div>
  <div id="captcha-element"></div>
  <button id="claim-btn" type="button" style="display:none;margin-top:12px;width:100%;padding:10px 0;border:0;border-radius:8px;background:#4a6cf7;color:#fff;font-size:14px;cursor:pointer">领取积分</button>
</div>
<script src="https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"></script>
<script>
(function () {
  'use strict';
  var ORIGIN = ${JSON.stringify(origin)};
  var TOKEN = ${JSON.stringify(token)};
  var SCENE_ID = ${JSON.stringify(sceneId)};
  var PREFIX = ${JSON.stringify(prefix)};
  var statusEl = document.getElementById('status');

  function say(text, keepBusy) {
    statusEl.textContent = text;
    document.title = 'raccoon-claim:' + text;
    if (!keepBusy) document.getElementById('busy').style.display = 'none';
    try { window.__claimDone(text); } catch (e) { /* preload 未注入时忽略 */ }
  }

  function api(path, body, timeoutMs) {
    return fetch(ORIGIN + path, {
      method: 'POST',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + TOKEN,
      },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs || 20000),
    }).then(function (res) {
      return res.text().then(function (text) {
        var payload = {};
        try { payload = JSON.parse(text) || {}; } catch (e) { /* 非 JSON */ }
        if (!res.ok || (typeof payload.code === 'number' && payload.code !== 0)) {
          var err = new Error(payload.message || ('HTTP ' + res.status));
          err.code = payload.code;
          err.bizCode = payload.biz_code || '';
          err.status = res.status;
          throw err;
        }
        return payload.data || payload;
      });
    });
  }

  var claimToken = null;
  var claimTimer = null;

  function start() {
    api('/api/web/points/v2/daily-claim/prepare', {})
      .then(function (data) {
        claimToken = data.claim_token;
        if (!claimToken) throw new Error('未返回 claim_token');
        say('正在完成验证…', true);
        // popup 模式：SDK 绑定到 button，点击它触发验证（无感直接通过，
        // 需要滑块时弹出）。页面就绪后自动点一次，等于官方页用户点「领取」。
        var btn = document.getElementById('claim-btn');
        btn.style.display = 'block';
        window.initAliyunCaptcha({
          SceneId: SCENE_ID,
          prefix: PREFIX,
          mode: 'popup',
          element: '#captcha-element',
          button: '#claim-btn',
          language: 'cn',
          slideStyle: { width: 320, height: 40 },
          captchaVerifyCallback: function (captchaParam) {
            if (typeof captchaParam !== 'string' || !captchaParam) {
              return Promise.resolve({ captchaResult: false, bizResult: false });
            }
            claimTimer = setTimeout(function () {
              say('领取确认超时，可稍后在签到页重试');
            }, 30000);
            return api('/api/web/points/v2/daily-claim', {
              claim_token: claimToken,
              captcha_param: captchaParam,
            }, 15000)
              .then(function (data) {
                clearTimeout(claimTimer);
                // 官方要求 status=claimed 才算到账
                if (data.status !== 'claimed') {
                  throw new Error('领取未确认：status=' + data.status);
                }
                say('已领取 +' + (data.granted_points || 0) + ' 分');
                setTimeout(function () { try { window.close(); } catch (e) { /* 用户关 */ } }, 250);
                return { captchaResult: true, bizResult: true };
              })
              .catch(function (err) {
                clearTimeout(claimTimer);
                // 终态：提示后立即关窗，别让窗口留在屏上
                if (err.code === 1000204) {
                  say('今日积分已领取过');
                  setTimeout(function () { try { window.close(); } catch (e) { /* 用户关 */ } }, 250);
                  return { captchaResult: true, bizResult: false };
                }
                if (err.code === 1000205) {
                  say('领取处理中，稍后可在积分明细确认');
                  setTimeout(function () { try { window.close(); } catch (e) { /* 用户关 */ } }, 250);
                  return { captchaResult: true, bizResult: false };
                }
                if (err.code === 1000203) { say('领取凭证已失效，请重试'); return { captchaResult: false, bizResult: false }; }
                // 滑块没过（1000201 等）：把状态亮出来并留在屏上等用户拖动；
                // SDK 在 popup 里仍可用，用户拖完会再次触发本回调。
                say('需要拖动滑块完成验证，完成后自动领取', true);
                return { captchaResult: false, bizResult: false };
              });
          },
          onBizResultCallback: function () { /* claim 由上面自己完成 */ },
          getInstance: function (instance) {
            if (instance && typeof instance.show === 'function') {
              try { instance.show(); } catch (e) { /* popup 模式自动弹出 */ }
            }
          },
          onError: function () {
            say('验证码加载失败，请稍后重试');
          },
        });
        // SDK 绑定后自动触发一次验证；弹出滑块时用户在可见窗口里完成。
        setTimeout(function () { btn.click(); }, 400);
      })
      .catch(function (err) {
        if (err.code === 1000204 || /已领取/.test(err.message || '')) {
          say('今日积分已领取过');
          setTimeout(function () { try { window.close(); } catch (e) { /* 用户关 */ } }, 250);
          return;
        }
        if (err.code === 1000208 || /busy/i.test(err.message || '')) {
          say('领取通道忙碌，60 秒后自动重试…', true);
          setTimeout(start, 60000);
          return;
        }
        if (err.status === 401) { say('登录已过期，请先到保活页续期或重新登录'); return; }
        // 上游账号被禁用（403 COMMON_USER_DISABLED / code 200009）。
        // 这是终态，留窗没有意义：明确提示后自动关窗，让按钮立刻释放。
        if (err.code === 200009 || err.bizCode === 'COMMON_USER_DISABLED'
          || /user_disabled_error|user disabled/i.test(err.message || '')) {
          say('账号已被上游禁用，无法领取');
          setTimeout(function () { try { window.close(); } catch (e) { /* 用户关 */ } }, 1200);
          return;
        }
        say('准备领取失败：' + err.message);
      });
  }

  if (typeof window.initAliyunCaptcha !== 'function') {
    window.AliyunCaptchaConfig = { region: 'cn', prefix: PREFIX };
    // SDK 加载有竞态：等 script onload 再启动
    var timer = setInterval(function () {
      if (typeof window.initAliyunCaptcha === 'function') { clearInterval(timer); start(); }
    }, 300);
    setTimeout(function () {
      if (typeof window.initAliyunCaptcha !== 'function') {
        clearInterval(timer);
        say('验证码组件加载失败，请检查网络');
      }
    }, 20000);
  } else {
    start();
  }
})();
</script>
</body></html>`;
}

module.exports = { claimPageHtml };