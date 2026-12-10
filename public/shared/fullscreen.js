/* 全屏开关：四个前端共用一套逻辑。
 *
 * 用法：
 *   var fs = window.FullscreenToggle.create({
 *     host: '.top-right',       // 按钮挂载点（元素或选择器）
 *     t: window.I18N.t,         // 文案函数，需提供 fsEnter/fsExit/fsUnsupported/fsFailed
 *     onLayout: relayout        // 可选：进入/退出后需要重算几何的页面（bigscreen）
 *   });
 *   // 语言切换后：if (fs) fs.update();
 *
 * 要点：
 *   1. requestFullscreen 必须在点击手势里同步调用，安卓 Chrome 才放行；
 *   2. 标准 API 优先，旧 WebView 走 webkit 前缀；
 *   3. 不支持 / 被拒绝 / 抛异常都在页脚或顶栏给一句可读提示，不产生未处理异常；
 *   4. fullscreenchange 统一刷按钮状态并回调 onLayout；安卓地址栏收起后再补一帧。
 */
(function () {
  'use strict';

  var ICON_IN = '<svg class="fs-ico fs-in" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>';
  var ICON_OUT = '<svg class="fs-ico fs-out" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M9 4v5H4M15 4v5h5M20 15h-5v5M9 20v-5H4"/></svg>';

  function create(opts) {
    opts = opts || {};
    var host = typeof opts.host === 'string' ? document.querySelector(opts.host) : opts.host;
    if (!host) return null;

    var t = typeof opts.t === 'function' ? opts.t : function (k) { return k; };
    var onLayout = typeof opts.onLayout === 'function' ? opts.onLayout : function () {};

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fs-btn';
    btn.id = opts.buttonId || 'fsBtn';
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = ICON_IN + ICON_OUT;

    var tip = document.createElement('span');
    tip.className = 'fs-tip';
    tip.id = opts.tipId || 'fsTip';
    tip.setAttribute('role', 'status');
    tip.setAttribute('aria-live', 'polite');
    tip.hidden = true;

    host.appendChild(btn);
    host.appendChild(tip);

    var d = document;
    var root = d.documentElement;
    var req = root.requestFullscreen || root.webkitRequestFullscreen || null;
    var exit = d.exitFullscreen || d.webkitExitFullscreen || null;
    var tipTimer = 0;

    function asPromise(fn, ctx, args) {
      try {
        var p = fn.apply(ctx, args);
        return (p && typeof p.then === 'function') ? p : Promise.resolve();
      } catch (e) { return Promise.reject(e); }
    }

    function active() { return !!(d.fullscreenElement || d.webkitFullscreenElement); }

    function showTip(key) {
      tip.textContent = t(key);
      tip.dataset.i18n = key;
      tip.hidden = false;
      clearTimeout(tipTimer);
      tipTimer = setTimeout(function () { tip.hidden = true; }, 3200);
    }

    function update() {
      var on = active();
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      var key = on ? 'fsExit' : 'fsEnter';
      btn.setAttribute('aria-label', t(key));
      btn.title = t(key);
      if (!req || (d.fullscreenEnabled === false && !root.webkitRequestFullscreen)) {
        btn.setAttribute('aria-disabled', 'true');
        btn.title = t('fsUnsupported');
      } else {
        btn.removeAttribute('aria-disabled');
      }
      root.classList.toggle('fs-on', on);
      // 语言可能在提示可见时切换，顺手把提示也翻过来
      if (!tip.hidden && tip.dataset.i18n) tip.textContent = t(tip.dataset.i18n);
    }

    btn.addEventListener('click', function () {
      if (!req || (d.fullscreenEnabled === false && !root.webkitRequestFullscreen)) {
        showTip('fsUnsupported');
        return;
      }
      var p;
      if (active()) {
        p = exit ? asPromise(exit, d, []) : Promise.reject(new Error('unsupported'));
      } else {
        // navigationUI:'hide' 让 Android Chrome 连系统导航条一起收起；
        // 不认这个字典的浏览器按标准会忽略它，抛错时退回无参调用（仍在同一次手势内）。
        p = asPromise(req, root, [{ navigationUI: 'hide' }]).catch(function () {
          return asPromise(req, root, []);
        });
      }
      Promise.resolve(p).catch(function () { showTip('fsFailed'); });
    });

    function onChange() {
      update();
      onLayout();
      // 安卓 Chrome 地址栏收起会再改一次可视高度，补一帧保证几何跟上
      setTimeout(onLayout, 250);
    }
    d.addEventListener('fullscreenchange', onChange);
    d.addEventListener('webkitfullscreenchange', onChange);
    d.addEventListener('fullscreenerror', function () { showTip('fsFailed'); });

    update();
    return { update: update, active: active, button: btn, tip: tip };
  }

  window.FullscreenToggle = { create: create };
})();
