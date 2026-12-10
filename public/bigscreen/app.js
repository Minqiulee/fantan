/* bigscreen 页面逻辑
 *
 * 数据流（公开访问，无登录门）：
 *   打开即连 → /api/sessions 取进行中场次 → SSE /api/stream?view=bigscreen
 * 服务端每次状态变更都用同一套 commitSession 广播全量快照（带场次版本号），
 * 这里按 version 丢弃过期帧、按 pid 做增量 diff，所以不会出现重复卡片或陈旧选项。
 *
 * 渲染只有两块：沿环形铺开的投注盘（.seat > .pc）与弧心的本场结果（.plaque）。
 * 布局分两套（见 layout）：能铺开时走环形，窄屏 / 竖屏改网格。
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'oe_bigscreen_token';   // 仅存放从管理界面带来的员工令牌
  var SID_KEY = 'oe_bigscreen_sid';

  var token = '';
  var sid = '';
  var sessions = [];
  var es = null;
  var streamClosed = false;
  var errCount = 0;

  /* 静默断链看门狗。
   *
   * 大屏是现场唯一的展示面，断了没人会去刷新页面 —— 而链路被黑洞化时（切网、代理挂掉、
   * 隧道断）服务端心跳只是单向写、浏览器收不到任何字节也不会触发 onerror，画面会一直
   * 停在旧状态上，看起来「还在跑」。这里以「最后一次收到事件的时刻」为准，超过
   * STREAM_IDLE_MS 没有任何事件（含 ping 心跳）就主动 close 重建。
   */
  var STREAM_IDLE_MS = 25000;  // 服务端每 15s 一个 ping
  var STREAM_WATCH_MS = 5000;
  var streamWatchdog = null;
  var lastEventAt = 0;

  /** 收包即续命：任何事件（state / draft / session_closed / ping）都算链路活着。 */
  function noteStreamAlive() { lastEventAt = Date.now(); }

  function armWatchdog() {
    if (streamWatchdog) clearInterval(streamWatchdog);
    streamWatchdog = setInterval(function () {
      if (streamClosed || !es) return;
      if (Date.now() - lastEventAt < STREAM_IDLE_MS) return;
      startStream();  // 内部先 closeStream 再建新连接，onopen 会拉一次全量对齐
      poll();
    }, STREAM_WATCH_MS);
  }

  var lastVersion = -1;   // 已应用的最新场次版本号（小于它的帧直接丢弃）
  var curRound = null;    // 当前轮次（变化即视为新一轮，整屏清空重来）

  var cards = new Map();  // pid -> 该玩家所在的盘面 { el, refs, sig, locked }
  var slots = [];         // 铺开的席位（按席号升序）{ el, tag, card, pid, no }
  var seatKey = '';       // 当前铺开的号段（"1,2,3,5,6,8"），变了才重建
  var fsHandle = null;    // 全屏开关（shared/fullscreen.js）

  var t = window.I18N.t;
  var $ = function (id) { return document.getElementById(id); };
  var seatsEl = $('seats');
  var stageEl = $('stage');
  var boardEl = document.querySelector('.board');
  var drawBox = $('drawBox');
  var drawNum = $('drawNum');

  /* ---------- 语言：大屏只提供繁体 / 简体两种中文 ----------
   * locales 白名单交给 init：页面上不会出现第三种语言，历史存档过 en-US 也会被拉回中文。
   * 两种语言用页脚那枚胶囊按钮互切：nextLocale 只在白名单内循环，两项即互为「另一个」。 */
  window.I18N.init({ storageKey: 'oe_i18n_locale', locales: ['zh-HK', 'zh-CN'] });

  var LANG_LABEL = { 'zh-HK': '繁體', 'zh-CN': '简体' };

  function updateLangButton() {
    var cur = window.I18N.getLocale();
    var next = window.I18N.nextLocale();
    var code = $('langCode');
    if (code) code.textContent = LANG_LABEL[cur] || cur;
    var btn = $('langBtn');
    if (btn) {
      var tip = t('bs_langSwitch', { lang: LANG_LABEL[next] || next });
      btn.setAttribute('title', tip);
      btn.setAttribute('aria-label', tip);
    }
  }

  $('langBtn').addEventListener('click', function () {
    // setLocale 内部派发 locale-change，整屏重绘统一走下面那个监听
    window.I18N.setLocale(window.I18N.nextLocale());
  });

  function applyStaticI18n() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-aria]'), function (el) {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
    });
    document.title = t('brand') + ' · ' + t('bs_tag');
    updateLangButton();
    if (fsHandle) fsHandle.update();
  }

  var lastPayload = null;

  // 切换语言后重绘所有动态文本（牌面 / 席位 / 状态行全部由 t() 生成）
  document.documentElement.addEventListener('locale-change', function () {
    applyStaticI18n();
    refreshSeatTags();
    renderSessions();
    if (lastPayload) applyState(lastPayload, true);
    else setEmpty(stageEmptyOn(), null);
    // 空席不在 cards 里，applyState 的强制重绘扫不到它们，牌面那两行得自己补一遍
    slots.forEach(function (s) { if (s.pid == null) paintEmpty(s.card); });
  });

  /* ---------- 小工具 ---------- */
  function hhmmss(ms) {
    var d = new Date(ms);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function save(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式忽略 */ } }
  function load(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function clampNum(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  /* ---------- 默认席位（没有场次时摆什么） ----------
   * 没有进行中的场次时，桌面不该收起来：空盘本身就是「待开场」的样子，也是现场核对
   * 号位的参照。号段由 /shared/seat-config.js 下发（服务端 lib/seats.js 是唯一真源，
   * 现场号位并不连续，所以不能自己拼 1…N）。 */
  var DEFAULT_SEAT_NOS = (function () {
    var cfg = window.SEAT_CONFIG || {};
    if (cfg.nos && cfg.nos.length) return cfg.nos.slice();
    // 脚本没加载时的兜底：席位已固定为这六个（与 lib/seats.js 的 SEAT_NOS 一致）
    return [1, 2, 3, 5, 6, 8];
  })();

  /* ---------- 弧下提示 ----------
   * 「等待玩家扫码…」和「当前没有进行中的场次」既是状态也是文案：这里记住用的是哪个 key，
   * 切语言时按当前语言重写，而不是照搬上一次渲染出来的那句话。
   * 切换只换字、不动显隐——否则会把「有场次但还没人」错画成「没有场次」。 */
  var emptyKey = 'bs_waiting';

  function stageEmptyOn() { return $('empty').classList.contains('on'); }

  function setEmpty(on, key) {
    if (key) emptyKey = key;
    var el = $('empty');
    el.textContent = t(emptyKey);
    el.classList.toggle('on', !!on);
  }

  setInterval(function () { $('clock').textContent = hhmmss(Date.now()); }, 1000);
  $('clock').textContent = hhmmss(Date.now());

  /* ---------- 场次 ---------- */
  /** 公开场次列表（/api/sessions 不带 token）只含进行中的场次且不带 status，按 open 处理 */
  function isOpenSession(s) { return s.status ? s.status === 'open' : true; }

  function pickSession(preferred) {
    var i;
    if (preferred) {
      for (i = 0; i < sessions.length; i++) if (sessions[i].id === preferred && isOpenSession(sessions[i])) return preferred;
    }
    for (i = 0; i < sessions.length; i++) if (sessions[i].id === sid && isOpenSession(sessions[i])) return sid;
    for (i = 0; i < sessions.length; i++) if (isOpenSession(sessions[i])) return sessions[i].id;
    return '';
  }

  function renderSessions() {
    var open = sessions.filter(isOpenSession);
    var sel = $('sessSel');
    sel.classList.toggle('hidden', open.length < 2);
    sel.innerHTML = '';
    open.forEach(function (s) {
      var o = document.createElement('option');
      o.value = s.id;
      o.textContent = s.name + ' · ' + t('bs_round', { n: s.round });
      if (s.id === sid) o.selected = true;
      sel.appendChild(o);
    });
  }

  $('sessSel').addEventListener('change', function () {
    var next = this.value;
    if (next && next !== sid) switchTo(next);
  });

  function refreshSessions() {
    return fetch('/api/sessions', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok && d.sessions) { sessions = d.sessions; renderSessions(); return sessions; }
        return [];
      })
      .catch(function () { return []; });
  }

  /** 切场次：重置本地 diff 状态并重连，避免把上一场的卡片带进来 */
  function switchTo(next) {
    if (!next) { showNoSession(); return; }
    sid = next;
    save(SID_KEY, sid);
    resetBoard();
    renderSessions();
    startStream();
    poll();
  }

  function showNoSession() {
    closeStream();
    $('sessName').textContent = '—';
    $('sessMeta').textContent = '';
    resetBoard();
    ensureSeats(DEFAULT_SEAT_NOS);   // 没有场次也保留默认桌面：席位不收起，只是全空盘
    setEmpty(true, 'bs_noSession');
  }

  function resetBoard() {
    cards.clear();
    clearPrizes();     // 換場第一件事：把上一場的獎品幕全部拆掉，別等重繪
    slots.forEach(function (s) { s.pid = null; paintEmpty(s.card); });
    lastVersion = -1;
    curRound = null;
    lastPayload = null;
    drawBox.classList.add('idle');
    drawNum.textContent = t('bs_drawing');
  }

  /* ---------- 渲染：页脚状态 + 本场结果 ---------- */
  function renderBar(d) {
    var s = d.session || {};
    $('sessName').textContent = s.name || '—';

    var meta = $('sessMeta');
    meta.innerHTML = '';
    meta.className = 'bar-meta' + (d.locked ? ' locked' : '');
    var dot = document.createElement('i');
    dot.className = 'dot';
    var txt = document.createElement('span');
    txt.textContent = t(d.locked ? 'bs_locked' : 'bs_live') + ' · ' + t('bs_round', { n: d.round });
    meta.appendChild(dot);
    meta.appendChild(txt);

    if (d.locked && d.number != null) {
      drawBox.classList.remove('idle');
      drawNum.textContent = d.number;
      drawNum.removeAttribute('data-i18n');   // 数字不该被切语言刷掉
    } else {
      drawBox.classList.add('idle');
      drawNum.textContent = t('bs_drawing');
    }
  }

  /* ---------- 布局：环形（桌面） / 网格（窄屏） ----------
   * 六张盘沿桌沿围下半圈，桌心上沿挂本场结果。
   *   0. 桌沿是**整圈椭圆**：长轴 = 视口宽（trxK .5，两端正好落在屏幕左右边缘），
   *      短轴 = 视口高的 1.6 倍（tryK .80），**底沿钉死在 .9146H**，圆心由底沿反推：
   *      cy = .9146H − ry。
   *      这条单向关系就是"seats 与 rim 是同一个整体"的保证：短轴每加长 Δ，圆心同步
   *      上移 Δ，底沿原地不动 —— 想动整体只能动底沿这一个数，两者不会各自漂移。
   *      长出去的那一截全在屏幕上方：椭圆顶端 −.685H，可见的只剩下部
   *      0.9146H / 1.6H ≈ 4/7（上面 3/7 在画面外）；顶边切到的是金条断面，
   *      视觉上就是"桌面一直延伸到画面外"。
   *      16:9 下：椭圆盒 1920 × 1728，横竖比 960 : 864 ≈ 1.11 : 1。
   *      代价（已量化，别再指望两边都要）：椭圆越接近正圆，端部那张盘的切线角越陡 ——
   *      span 80° 时端部盘转到 ±79°，基本是"横躺"（扁椭圆时代是 ±51°）。这不是失误，
   *      是"盘要够大"换来的：盘只认弧长，弧长只认 span。
   *      铜条本身只占半径的 91.3%–97.0%（CSS 那串 stop），竖向 48px、横向 53px ——
   *      比"圆环占十分之一半径"那版薄了 45%，画面里桌沿的分量压下去，盘才抬得起来。
   *   1. 席位环不是另立一条椭圆，而是**桌沿金线那条椭圆往里缩一档**：
   *      圆心、rx、ry 全部由 tableGeom() 那一套参数（trxK / tryK / bottomK）算出来，
   *      所以窗口缩放、换分辨率、浏览器缩放时，席位与桌沿永远同一弧度、同一条线。
   *      盘心到金线的法向距离 = 半个盘宽 + 缺口；缺口按该点的曲率现算（见 layoutRing），
   *      保证盘底边与切线平行的同时，两个下角不会啃进金边。
   *   2. 盘面按该点的**外法线**转角（不打折、不封顶）：盘的下沿朝外、底边与桌沿切线平行，
   *      盘才像"搁在沿上"而不是斜插进去。span 80° 下端部两张转到 79° —— 已经横躺，
   *      这是贴切线 + 大盘的必然结果；要它们立起来只能收 span，收了盘就小。
   *   3. 盘宽由弧长反推：相邻盘的弧长必须大于盘宽，席位再多也不会叠。
   *      这也意味着「盘更大」和「缝更宽」是同一笔预算的两头：弧长不变时，缝多给 20%，
   *      盘就少 20%。实测 66°→80° 把盘从 249 拉到 283（+14%），代价是端部盘从 64° 躺到 79°、
   *      端部盘顶边从 244 爬到 62（再推 span 就顶到屏幕上沿，86° 时只剩 3px）。
   *      把椭圆压扁（tryK 调低）**不会**让盘变大 —— 同样 span 下扁椭圆的弧更短，
   *      只有端部盘立得直一些、位置更低。要更大只能再给 span，或者减席数。
   *   4. 桌沿铜条由 --tbl-* 画出，和席位环同一套几何 —— 别在这里另写一套百分比。
   */
  var GEO = {
    span: 80,        // 席位弧的半角（度），从正下方沿金线量起；下半圈是 ±90°
    gap: .24,        // 相邻盘之间的缝（相对盘宽）：盘是斜着的，包围盒比盘宽大不少
    cardW: .18,      // 盘宽上限（视口宽的比例）
    cardH: .30,      // 盘宽上限（视口高的比例）
    rimK: .913,      // 席位基准线 = 桌沿铜条的**内沿**（CSS 里那条硬边起于 91.3%）
    seatInset: .66,  // 第二遍估弧长时的内缩量（盘宽的倍数）；最终内缩按各盘的转角现算
    rimGap: .10,     // 盘外角到铜条内沿的缺口（盘宽的倍数）
    trxK: .50,       // 桌沿椭圆长半轴（视口宽的倍数）：两端正好落在左右边缘
    tryK: .80,       // 大屏短半轴（视口高的倍数）：椭圆的 4/7 留在画面里
    tryShort: .485,  // 矮屏短半轴：整张桌子都留在画面里
    cropMinH: 600,   // 能上 4/7 裁切的最小视口高
    bottomK: .9146   // 桌沿盒的**底沿**：短轴怎么长，它都不动
  };

  /** 桌沿椭圆的视口坐标。底沿钉死、短轴只往上长，圆心因此是被算出来的：
   *  cy = bottomK·H − ry。改短轴就是在"往上长"，seats 与 rim 天然同步，不会散开。
   *
   *  两道兜底，都是为了别长成不该有的形状：
   *   1. 短轴封顶在长半轴 —— 4:3 那类窄屏上再长就是竖着的水桶，形状优先于 4/7；
   *   2. 矮屏（H < cropMinH，手机横屏）退回整张桌子 —— 4/7 的裁切要吃 .315H 的纵向
   *      余量，375px 高的屏上没有这块余量：实测盘阵的牌位被顶到匾下 −40px，
   *      跟"當前沒有進行中的場次"那行字压在一起。宁可桌子小一圈，也不要打架。 */
  function tableGeom(W, H) {
    var rx = W * GEO.trxK;
    var k = H >= GEO.cropMinH ? GEO.tryK : GEO.tryShort;
    var ry = Math.min(H * k, rx * .98);
    return { cx: W * .5, cy: H * GEO.bottomK - ry, rx: rx, ry: ry };
  }

  /** 桌沿铜条内沿的椭圆：与 pushTableVars 写进 --tbl-* 的是同一个盒子，半径按内沿收一档。
   *  席位环就挂在这条线上 —— 只要 --tbl-* 变，席位跟着变，不会有第二处写死的坐标。
   *  注意：这条线是铜条的**内沿**（91.3%），不是亮芯（91.42%）。盘要落在这条线的里面，
   *  才不会啃到铜条的暗槽和红绒包边。 */
  function rimEllipse(W, H) {
    var t = tableGeom(W, H);
    return {
      cx: t.cx,
      cy: t.cy,
      rx: t.rx * GEO.rimK,
      ry: t.ry * GEO.rimK
    };
  }

  /** 从正下方起、单侧 deg 度所对应的弧长（在累计表里按角度插值取） */
  function arcAt(ring, deg) {
    var t = clampNum(deg, 0, 180) / 180 * ring.step;
    var i = Math.floor(t), f = t - i, j = Math.min(i + 1, ring.step);
    return ring.cum[i] + (ring.cum[j] - ring.cum[i]) * f;
  }

  /** 参数角 → 席位环上的点（相对椭圆中心）。
   *  inset 沿法线往里推，所以整条环与金线的距离处处相等 —— 这就是「曲率一致」。 */
  function ringPoint(ang, rx, ry, inset) {
    var nx = Math.sin(ang) / rx, ny = Math.cos(ang) / ry;
    var nl = Math.hypot(nx, ny) || 1;
    return {
      x: rx * Math.sin(ang) - inset * nx / nl,
      y: ry * Math.cos(ang) - inset * ny / nl
    };
  }

  /** 椭圆（可按法线内缩 inset）的累计弧长表（正下方 0 → 正上方 π）：把「等弧长」反查回角度。
   *  按等弧长排，扁椭圆上两端的盘间距才不会挤在一起；inset 用的是同一条法线，
   *  所以表里的点就是席位环上的点，和 ringPoint 完全重合。 */
  function arcTable(rx, ry, inset) {
    var STEP = 360, cum = new Float64Array(STEP + 1), i;
    var px = 0, py = 0;
    for (i = 0; i <= STEP; i++) {
      var a = (i / STEP) * Math.PI;
      var nx = Math.sin(a) / rx, ny = Math.cos(a) / ry;
      var nl = Math.hypot(nx, ny);
      var x = rx * Math.sin(a) - inset * nx / nl;
      var y = ry * Math.cos(a) - inset * ny / nl;
      if (i) cum[i] = cum[i - 1] + Math.hypot(x - px, y - py);
      px = x; py = y;
    }
    return { cum: cum, step: STEP };
  }

  /** 弧长（带符号，正=右半圈）反查极角 */
  function angAtArc(ring, s) {
    var sign = s < 0 ? -1 : 1, tt = Math.abs(s);
    var cum = ring.cum, STEP = ring.step;
    if (tt >= cum[STEP]) return sign * Math.PI;
    var lo = 1, hi = STEP;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (cum[mid] < tt) lo = mid + 1; else hi = mid;
    }
    var seg = cum[lo] - cum[lo - 1];
    var frac = seg > 1e-6 ? (tt - cum[lo - 1]) / seg : 0;
    return sign * ((lo - 1 + frac) / STEP) * Math.PI;
  }

  /** 盘面转角 = 椭圆在这一点上的外法线方向（下沿朝外，牌位朝桌心）。
   *  不打折、不封顶：盘底边必须与桌沿切线**严格平行**，盘才像"搁在沿上"而不是斜插进去。
   *  代价是端部两张会跟着弧线转到 60° 上下 —— 这是"贴切线"这件事本身的代价。 */
  function normalDeg(ang, rx, ry) {
    return -Math.atan2(Math.sin(ang) / rx, Math.cos(ang) / ry) * 180 / Math.PI;
  }

  /** 该点处椭圆的曲率半径（用来算方盘两角会往曲率外侧翘多少） */
  function curveRadius(ang, rx, ry) {
    var dx = rx * Math.cos(ang), dy = -ry * Math.sin(ang);
    return Math.pow(dx * dx + dy * dy, 1.5) / (rx * ry);
  }

  /** 桌面（桌沿铜条）跟着视口走：宽度、圆心、半径都写进 --tbl-* */
  function pushTableVars(W, H) {
    var t = tableGeom(W, H);
    stageEl.style.setProperty('--tbl-cy', t.cy.toFixed(0) + 'px');
    stageEl.style.setProperty('--tbl-w', (t.rx * 2).toFixed(0) + 'px');
    stageEl.style.setProperty('--tbl-h', (t.ry * 2).toFixed(0) + 'px');
  }

  /** 能否铺环形：桌面 / 投屏直接铺；手机横屏虽然矮，但比两列网格更像那张桌子，也给环形；
   *  只有竖屏和窄窗走网格（盘小到看不清时，环形就只剩一堆斜着的方块）。
   *  竖屏必须先判掉：iPad 竖握宽度就过 820，会让下面那条「大屏」判据误判成环形，
   *  椭圆被拉成长条、六个盘缩到四个角上，中间空一大片还出血。 */
  function isRing() {
    var w = window.innerWidth, h = window.innerHeight;
    if (w < 600) return false;
    if (h > w) return false;
    if (w >= 820 && h >= 460) return true;
    return h >= 300 && w / h >= 1.6;
  }

  function layout() {
    var ring = isRing();
    boardEl.classList.toggle('is-grid', !ring);
    if (ring) layoutRing(); else layoutGrid();
  }

  function layoutRing() {
    var n = slots.length;
    var W = stageEl.clientWidth || 1280;
    var H = stageEl.clientHeight || 620;
    pushTableVars(W, H);
    if (!n) return;

    // 桌沿金线 = 席位的基准曲线；下面所有坐标都从它推，没有写死的像素
    var rim = rimEllipse(W, H);

    /* 盘宽与内缩互相咬着：内缩量按盘宽给，盘宽又按（内缩后的）弧长给。
       先按金线本身量一遍拿到盘宽，再按盘宽回缩一档；两遍即收敛
       （第二遍弧长变化不到 3%，肉眼看不出来，也不必迭代到死）。 */
    var inset = 0, ring = null, avail = 0, sw = 0, pitch = 0;
    for (var pass = 0; pass < 2; pass++) {
      ring = arcTable(rim.rx, rim.ry, inset);
      avail = arcAt(ring, GEO.span) * 2;
      var swFit = n > 1 ? avail / (n - 1) / (1 + GEO.gap) : Math.min(W, H) * .46;
      sw = Math.max(40, Math.min(W * GEO.cardW, H * GEO.cardH, swFit));
      pitch = n > 1 ? Math.max(sw * (1 + GEO.gap), avail / (n - 1)) : 0;
      // 内缩也封顶：矮屏上桌沿本来就很扁，再往里推就翻到圆心另一侧了
      inset = Math.min(sw * GEO.seatInset, rim.rx * .55, rim.ry * .55);
    }

    /* 盘底边是与切线平行的直线，桌沿是弯的 —— 直边贴到弧上，两个角必然往曲率外侧翘
       （翘起量 = (sw/2)² / 2R，端部 R 最小、翘得最多）。所以缺口按各自的曲率现算：
       底边始终与切线平行，缺口取"刚好让两角不进金边"的最小值。 */
    var gapPx = sw * GEO.rimGap;

    seatsEl.style.setProperty('--sw', sw.toFixed(1) + 'px');

    for (var i = 0; i < n; i++) {
      // 等弧长落位：相邻两盘的弧线距离相同，扁椭圆两端也不会挤
      var ang = n === 1 ? 0 : angAtArc(ring, (i - (n - 1) / 2) * pitch);
      var rot = normalDeg(ang, rim.rx, rim.ry);
      var hs = sw * .5, rad = curveRadius(ang, rim.rx, rim.ry);
      // 直边压到圆弧上，两角会比底边中点更靠近圆心：翘起量 = R − √(R² − (sw/2)²)
      var sag = rad > hs ? rad - Math.sqrt(rad * rad - hs * hs) : hs;
      var off = hs + Math.max(gapPx, sag + 4);
      /* 上面是解析近似；扁椭圆端部的曲率变化太陡，会差 1–2px。
         这里再量一次两个下角在"内沿椭圆"里的归一化半径，超了就往外让 ——
         保证任何视口比例下，盘角都不会啃进金边的内沿。 */
      for (var k = 0; k < 3; k++) {
        var tx = rim.rx * Math.cos(ang), ty = -rim.ry * Math.sin(ang);
        var tl = Math.hypot(tx, ty) || 1;
        var nx = Math.sin(ang) / rim.rx, ny = Math.cos(ang) / rim.ry;
        var nl = Math.hypot(nx, ny) || 1;
        nx /= nl; ny /= nl;
        var px0 = rim.rx * Math.sin(ang) - off * nx, py0 = rim.ry * Math.cos(ang) - off * ny;
        var worst = 0;
        for (var e = -1; e <= 1; e += 2) {
          var qx = px0 + e * hs * tx / tl, qy = py0 + e * hs * ty / tl;
          worst = Math.max(worst, Math.hypot(qx / rim.rx, qy / rim.ry));
        }
        if (worst <= 0.998) break;
        off += (worst - 0.998) * Math.min(rim.rx, rim.ry);
      }
      var p = ringPoint(ang, rim.rx, rim.ry, off);
      var s = slots[i];
      s.el.style.left = (rim.cx + p.x).toFixed(1) + 'px';
      s.el.style.top = (rim.cy + p.y).toFixed(1) + 'px';
      // --pc-rot 是整块盘（盘体 / 牌面 / 键区 / 牌位）唯一的角度来源：
      // 只写这一个变量，四层由 .pc 统一旋转，谁都不再自己算角度
      s.el.style.setProperty('--pc-rot', rot.toFixed(2) + 'deg');
    }
  }

  function layoutGrid() {
    slots.forEach(function (s) {
      s.el.style.left = '';
      s.el.style.top = '';
      s.el.style.removeProperty('--pc-rot');
    });
    // 网格里盘宽由列宽决定：等浏览器排完再量一次，字号（按 --sw 算）才跟得上
    requestAnimationFrame(function () {
      var w = slots[0] && slots[0].el.clientWidth;
      if (w) seatsEl.style.setProperty('--sw', w.toFixed(1) + 'px');
    });
  }

  /** 铺开给定的席位号（如 1,2,3,5,6,8——现场桌位的编号本来就不连续）。
   *  号段变了才重建：只换人不换号时，盘面原地更新，不会整桌闪一下。 */
  function ensureSeats(nums) {
    var key = nums.join(',');
    if (key === seatKey) return;
    seatKey = key;
    cards.clear();
    slots.forEach(function (s) { s.el.remove(); });
    slots = nums.slice(0, 64).map(function (no) { return makeSeat(no); });
    layout();
  }

  /** 席位号从负载里取：优先用服务端 seats 的原编号（可能不连续），没有就 1…seatCount */
  function seatNumbersOf(d) {
    var out = [];
    if (d && d.seats && d.seats.length) {
      d.seats.forEach(function (s) { if (s && s.no != null) out.push(Number(s.no)); });
    } else {
      var n = Number(d && d.seatCount) || 0;
      for (var i = 1; i <= n; i++) out.push(i);
    }
    out.sort(function (a, b) { return a - b; });
    return out;
  }

  function refreshSeatTags() {
    slots.forEach(function (s) { s.tag.textContent = t('bs_seat', { n: s.no }); });
  }

  /* ---------- 盘面：一块盘 ----------
   * 盘体直接用 assets/pad.webp：外圈金框、两块米色牌面（单/双）、下半的深色键区都在图上。
   * 我们只在图上"贴"两层可变的层：
   *   1. 单双牌面（.pc-plate）——选中 / 命中；
   *   2. 键区 1–8 八格（.pc-key），按参考盘那 8 个固定键位摆，键面写「N羊」。
   * 位置全部用百分比贴在图上，所以盘面尺寸怎么变都对得上。
   */
  function makeBoard() {
    var el = document.createElement('article');
    el.className = 'pc';

    var pad = document.createElement('div');
    pad.className = 'pc-pad';

    var oeWrap = document.createElement('div');
    oeWrap.className = 'pc-oe';
    var oeRefs = [];
    ['单', '双'].forEach(function (v) {
      var plate = document.createElement('div');
      plate.className = 'pc-plate';
      plate.setAttribute('data-oe', v);
      var lab = document.createElement('span');
      lab.className = 'pl-lab';
      var nums = document.createElement('span');
      nums.className = 'pl-num';
      var veil = document.createElement('span');
      veil.className = 'pl-veil';
      plate.appendChild(lab);
      plate.appendChild(nums);
      plate.appendChild(veil);
      oeWrap.appendChild(plate);
      oeRefs.push({ root: plate, lab: lab, nums: nums });
    });

    var key = document.createElement('div');
    key.className = 'pc-key';
    var numWrap = document.createElement('div');
    numWrap.className = 'numgrid pc-numgrid';
    var cellRefs = [];
    for (var i = 1; i <= 8; i++) {
      var c = document.createElement('span');
      c.setAttribute('data-n', String(i));
      /* 键面上的「1羊…8羊」是 pad.webp 印在图上的，这里不再写任何文字：
         格子只剩「压筹码 / 描边 / 打勾」三层可变标记，位置由 CSS 对齐到图上键位。
         .kn / .ku 两个节点保留（结构不动、字号等 CSS 数值不动），只是空的。 */
      var cn = document.createElement('b');
      cn.className = 'kn';
      var cu = document.createElement('i');
      cu.className = 'ku';
      cn.appendChild(cu);
      c.appendChild(cn);
      numWrap.appendChild(c);
      cellRefs.push(c);
    }
    key.appendChild(numWrap);

    el.appendChild(pad);
    el.appendChild(oeWrap);
    el.appendChild(key);

    // main 重构后盘面不再有 top / id / vet / st 这几个节点（姓名牌已移到席位头部），
    // 这里只保留实际存在的节点；奖品幕挂在 oeWrap 上。
    return {
      el: el,
      refs: { pad: pad, oe: oeRefs, oeWrap: oeWrap, cells: cellRefs },
      sig: '', locked: false
    };
  }

  /** 空席 = 一张没人动过的盘：整块压暗，不留提示文字
   *  （牌面那两行「单数羊/双数羊」仍要跟着语言走——空席也在盘面上摆着；键面文字由贴图自带） */
  function paintEmpty(card) {
    card.el.setAttribute('data-state', 'empty');
    // 空席没有会员号，牌位只留贵宾号
    card.refs.mask.textContent = '';
    card.refs.mask.classList.remove('on');
    card.refs.oe.forEach(function (o) {
      o.root.classList.remove('sel', 'hit', 'mk');
      var odd = o.root.getAttribute('data-oe') === '单';
      o.lab.textContent = t(odd ? 'oeOddName' : 'oeEvenName');
      o.nums.textContent = t(odd ? 'oeOddNums' : 'oeEvenNums');
    });
    card.refs.cells.forEach(function (el) { el.classList.remove('sel', 'hit', 'mk'); });
    card.sig = '';
    card.locked = false;
  }

  function makeSeat(no) {
    var el = document.createElement('div');
    el.className = 'seat';
    el.setAttribute('data-seat', no);

    /* 盘面上沿的两行：贵宾号在上，脱敏会员号在下。
       整组挂在盘面里一起转，但只反着转掉一半角度 —— 盘可以斜，字不能躺。 */
    var head = document.createElement('div');
    head.className = 'seat-head';

    var tag = document.createElement('div');
    tag.className = 'seat-tag';
    tag.textContent = t('bs_seat', { n: no });

    var mask = document.createElement('div');
    mask.className = 'seat-mask';
    mask.setAttribute('aria-hidden', 'true');   // 脱敏号是给人扫一眼的，读屏不重复念

    head.appendChild(tag);
    head.appendChild(mask);

    var card = makeBoard();
    card.refs.mask = mask;
    paintEmpty(card);
    card.el.appendChild(head);
    el.appendChild(card.el);
    seatsEl.appendChild(el);

    return { el: el, tag: tag, card: card, pid: null, ang: 0, no: no, prizeEl: null, prizeSig: '' };
  }

  /** 把一份玩家数据画到盘面上（d = 当前状态负载，含 locked / number 用于命中标记）
   *  选择结果全部用图示表达：单双两枚 + 1–8 八格，筹码压在选中的那格/那块牌面上。
   *  三个状态类各管一件事，别混：
   *    .mk  —— 这是他押的（筹码就压在这儿；开奖前后都在，用来读「押了哪个」）
   *    .sel —— 高亮（未开奖时等于 .mk；开奖后只有命中的那个才留 .sel）
   *    .hit —— 开奖后命中，唯一带「正确」对勾的标记 */
  function paintCard(card, p, d) {
    card.el.setAttribute('data-state', stateOf(p));

    // 脱敏会员号：夹在贵宾牌和盘面之间，只做「这一桌坐的是谁」的核对，不参与押注表达
    var mask = p.maskedId || '';
    card.refs.mask.textContent = mask;
    card.refs.mask.classList.toggle('on', !!mask);

    // oe/num 是「当前显示值」：已确认取提交值，未确认取草稿值（服务端算好，前端不猜）
    var oe = (p.oe === '单' || p.oe === '双') ? p.oe : null;
    var num = (p.num == null || p.num === '') ? null : Number(p.num);
    var locked = !!(d && d.locked && d.number != null);
    var judged = locked && !!p.submitted;   // 只有已确认的提交才判命中，草稿不判
    var oeWin = locked ? (d.number % 2 === 1 ? '单' : '双') : null;
    var oeHit = judged && oe !== null && oe === oeWin;
    var numHit = judged && num !== null && num === d.number;

    // 单双两块牌面：开奖前选中即高亮；开奖后只有命中的那块继续高亮并打勾，
    // 其余牌面一律退回未选中样式——筹码留着当「押过这边」的记号，但不点亮。
    card.refs.oe.forEach(function (o) {
      var mine = oe !== null && o.root.getAttribute('data-oe') === oe;
      var hit = mine && oeHit;
      o.root.classList.toggle('mk', mine);
      o.root.classList.toggle('sel', mine && (!locked || hit));
      o.root.classList.toggle('hit', hit);
      var odd = o.root.getAttribute('data-oe') === '单';
      o.lab.textContent = t(odd ? 'oeOddName' : 'oeEvenName');
      o.nums.textContent = t(odd ? 'oeOddNums' : 'oeEvenNums');
    });

    // 数字八格：同一套规则（.mk 压筹码 / .sel 高亮 / .hit 打勾）
    card.refs.cells.forEach(function (el) {
      var nn = Number(el.getAttribute('data-n'));
      var mine = num !== null && nn === num;
      var hit = mine && judged && d.number === nn;
      el.classList.toggle('mk', mine);
      el.classList.toggle('sel', mine && (!locked || hit));
      el.classList.toggle('hit', hit);
    });

    card.sig = sigOf(p);
    card.locked = locked;
  }

  function flash(el, cls) {
    el.classList.remove(cls);
    void el.offsetWidth;   // 强制回流，让同一张卡片连续两次变化也能重新播放
    el.classList.add(cls);
    setTimeout(function () { el.classList.remove(cls); }, 950);
  }

  function stateOf(p) {
    if (p.submitted) return 'picked';
    return p.status === 'draft' ? 'draft' : 'unpicked';
  }

  function sigOf(p) {
    return [p.status || '', p.oe || '', p.num == null ? '' : p.num].join('|');
  }

  /* ---------- 本局獎品：蓋在盤面上的織錦幕 ----------
   * 開獎後（d.locked）給每個拿到獎品的席位蓋一層幕，本局結束期間一直留著；
   * 換場 / 開下一輪 / 撤銷開獎一律先清再畫，不允許舊幕跨局殘留。
   *
   * 兩個「一對一」是結構保證的，不靠肉眼對：
   *   1. 座席認 seatNo（席號本來就不連續，1,2,3,5,6,8），不認數組下標；
   *   2. 幕只掛在該席位自己的 .pc-oe 裡，刪也只刪這一個節點。
   */
  var PRIZE_LOCALES = ['zh-CN', 'zh-HK', 'en-US'];

  /** 三語字段取當前語言的文案：先當前語言，再按固定順序回退（某種語言漏填也不顯示空白） */
  function prizeText(field) {
    if (!field) return '';
    if (typeof field === 'string') return String(field).trim();
    var order = [window.I18N.getLocale()].concat(PRIZE_LOCALES);
    for (var i = 0; i < order.length; i += 1) {
      var v = field[order[i]];
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return '';
  }

  /** 這一檔配了獎品沒有：名稱有內容才算（只有說明沒有名稱 = 沒配） */
  function hasPrize(cfg) { return !!cfg && typeof cfg === 'object' && !!prizeText(cfg.title); }

  /** 這個人這一輪拿到哪一檔：單雙、數字兩次獨立猜測，四種組合互斥（與玩家端同一口徑） */
  function tierOfPlayer(p, d) {
    if (!p || !p.submitted || d.number == null) return '';
    var oe = p.oddEven != null ? p.oddEven : p.oe;      // 大屏負載兩個字段都有，舊幀只有 oe
    var num = p.number != null ? Number(p.number) : Number(p.num);
    var oeHit = (oe === '单') === (d.number % 2 === 1);
    var numHit = num === d.number;
    return numHit ? (oeHit ? 'both' : 'number') : (oeHit ? 'oddeven' : 'miss');
  }

  function dropPrize(slot) {
    if (slot.prizeEl && slot.prizeEl.parentNode) slot.prizeEl.parentNode.removeChild(slot.prizeEl);
    slot.prizeEl = null;
    slot.prizeSig = '';
  }

  function clearPrizes() {
    for (var i = 0; i < slots.length; i++) dropPrize(slots[i]);
  }

  /** 蓋一層幕。文本 / 檔位沒變就原地不動——否則每次快照都會把入場動畫重播一遍 */
  function paintPrize(slot, sig, name, bonusLabel, bonusName, delay, instant) {
    if (slot.prizeEl && slot.prizeSig === sig) return;
    dropPrize(slot);

    var wrap = document.createElement('div');
    wrap.className = 'pc-prize' + (instant ? ' pz-now' : '');
    wrap.style.setProperty('--pz-delay', delay + 'ms');
    wrap.setAttribute('data-seat', String(slot.no));

    var cloth = document.createElement('div');
    cloth.className = 'pz-cloth';

    var rod = document.createElement('i');
    rod.className = 'pz-rod';
    var nm = document.createElement('div');
    // 字號按字數分檔：4 字以內最大，5–7 字收一檔，再長再收一檔（幕布寬度有限，靠降档保证完整显示）
    nm.className = 'pz-name' + (name.length > 7 ? ' sm' : (name.length > 4 ? ' md' : ''));
    nm.textContent = name;

    cloth.appendChild(rod);
    cloth.appendChild(nm);

    if (bonusLabel) {
      var pill = document.createElement('div');
      pill.className = 'pz-bonus';
      var bt = document.createElement('b');
      bt.textContent = bonusLabel;
      pill.appendChild(bt);
      if (bonusName) {
        var bn = document.createElement('span');
        bn.textContent = bonusName;
        pill.appendChild(bn);
      }
      cloth.appendChild(pill);
    }

    var cord = document.createElement('i');
    cord.className = 'pz-cord';
    cloth.appendChild(cord);

    wrap.appendChild(cloth);
    wrap.setAttribute('role', 'img');
    // 幕布上不再渲染席号（盘面上方 .seat-head 已有），读屏仍保留，凭 aria-label 定位这一席
    wrap.setAttribute('aria-label', name + ' · ' + t('bs_seat', { n: slot.no }) +
      (bonusLabel ? ' · ' + bonusLabel + (bonusName ? ' ' + bonusName : '') : ''));

    slot.card.refs.oeWrap.appendChild(wrap);
    slot.prizeEl = wrap;
    slot.prizeSig = sig;
  }

  /** 按當前快照重算每一席該不該有幕、幕上寫什麼。instant = 強制重繪（切語言）不重播動畫 */
  function syncPrizes(d, instant) {
    if (!d || !d.locked || d.number == null) { clearPrizes(); return; }

    var bySeat = Object.create(null);
    (d.players || []).forEach(function (p) {
      if (p && p.submitted && p.seatNo != null) bySeat[Number(p.seatNo)] = p;
    });

    var bonusOn = !!(d.bonus && d.bonus.triggered);
    var bonusName = bonusOn ? prizeText(d.bonus.title) : '';
    var locale = window.I18N.getLocale();

    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      var p = bySeat[slot.no];
      // 空席 / 只留了草稿的人：这一局他没拿到任何东西，不能有幕
      // （全员加奖只发给人，不发给定席位——否则空盘上会挂出一份没人领的奖品）
      var tier = p ? tierOfPlayer(p, d) : '';
      if (!tier) { dropPrize(slot); continue; }

      var cfg = d.prizes ? d.prizes[tier] : null;
      var name = hasPrize(cfg) ? prizeText(cfg.title) : '';

      // 檔位沒配獎品、本輪也沒觸發加獎：這一席不該有幕（不留空幕，也不寫「未中」佔位）
      if (!name && !bonusOn) { dropPrize(slot); continue; }

      // 檔位沒配但觸發了加獎：幕上直接寫加獎品，不另掛標籤（避免出現「未猜中 + 加獎」的怪組合）
      var label = bonusOn ? t('bs_prizeBonus') : '';
      if (!name) { name = bonusName || label; label = ''; }

      var sig = [tier, name, bonusOn ? 1 : 0, bonusOn ? bonusName : '', locale].join('|');
      paintPrize(slot, sig, name, label, bonusName, i * 42, instant);
    }
  }

  /** 玩家落到哪个席位：认席号，不认下标（席号可能不连续）；对不上（理论上不会）就补第一个空位 */
  function seatIndex(p, want) {
    var no = Number(p.seatNo);
    if (Number.isInteger(no)) {
      for (var k = 0; k < slots.length; k++) {
        if (slots[k].no === no) return want[k] ? -1 : k;
      }
    }
    for (var i = 0; i < slots.length; i++) if (!want[i]) return i;
    return -1;
  }

  function syncCards(list, d) {
    var seen = Object.create(null);
    var want = new Array(slots.length);
    var i;
    for (i = 0; i < slots.length; i++) want[i] = null;

    list.forEach(function (p) {
      seen[p.id] = 1;
      var idx = seatIndex(p, want);
      if (idx >= 0) want[idx] = p;
    });

    slots.forEach(function (slot, idx) {
      var p = want[idx];
      var card = slot.card;
      var prev = slot.pid;

      if (!p) {
        // 这个人走了：席位退回空盘（不留空、不留占位字样）
        if (prev) {
          cards.delete(prev);
          slot.pid = null;
          paintEmpty(card);
        }
        return;
      }

      var known = cards.get(p.id);
      if (!known || known.el !== card.el) {
        // 新面孔落座（同一席位换人时，上一位的盘面直接被覆盖）
        if (prev && prev !== p.id) cards.delete(prev);
        slot.pid = p.id;
        paintCard(card, p, d);
        cards.set(p.id, card);
        flash(slot.el, 'enter');
        return;
      }

      // 开奖/撤销开奖不改变选择签名，但要让命中标记重新画一遍，所以单列一个判断
      var lockedChanged = (d && d.locked ? 1 : 0) !== (card.locked ? 1 : 0);
      if (card.sig === sigOf(p) && !lockedChanged) return;
      paintCard(card, p, d);
      flash(slot.el, 'change');
    });

    // 不在本帧里的：本轮已重置或玩家被移除，连记录一起清掉，避免残留过期数据
    cards.forEach(function (card, pid) { if (!seen[pid]) cards.delete(pid); });

    setEmpty(list.length === 0, list.length === 0 ? 'bs_waiting' : null);
  }

  /* ---------- 草稿补丁 ----------
   * 草稿只存服务端内存、不推进 version，走不了全量快照。服务端按 500ms 窗口把
   * 变化的玩家攒成一条 draft 事件，这里按 pid 就地改 lastPayload 再走同一套 diff。
   * 已确认的玩家忽略补丁：确认值一旦落库就不会再被草稿覆盖。 */
  function applyDraftPatch(items) {
    if (!lastPayload || !lastPayload.players) return;
    var byId = Object.create(null);
    lastPayload.players.forEach(function (p) { byId[p.id] = p; });
    var touched = 0;
    items.forEach(function (it) {
      var p = byId[it && it.pid];
      if (!p || p.submitted) return;
      if (it.draft) {
        p.status = 'draft';
        p.oe = it.draft.oe;
        p.num = it.draft.num;
      } else {
        p.status = 'none';
        p.oe = null;
        p.num = null;
      }
      touched += 1;
    });
    if (!touched) return;
    syncCards(lastPayload.players, lastPayload);
  }

  /* ---------- 状态应用 ---------- */
  function applyState(d, force) {
    if (!d || !d.ok) return;
    // 员工 token 能读已关闭场次的历史快照，但大屏只跟进行中的场次
    if (d.session && d.session.status === 'closed') { onSessionClosed(); return; }
    lastPayload = d;

    if (d.session && d.session.id && d.session.id !== sid) {
      sid = d.session.id;
      save(SID_KEY, sid);
      renderSessions();
    }

    if (d.version != null) {
      // 过期帧（重连补发、并发请求乱序）一律丢弃，避免把旧选项盖回新选项
      if (!force && lastVersion >= 0 && d.version < lastVersion) return;
      if (d.version > lastVersion) lastVersion = d.version;
    }

    if (curRound != null && d.round !== curRound) {
      // 新一轮：整块桌面清回默认棋盘，只留一条「第 N 轮开始」
      // 奖品格也在这一帧拆掉——ensureSeats 有号段缓存、不重建 DOM，
      // 不显式删的话上一局的幕会原样挂到下一局的盘面上（层叠累积 / 串座都从这里来）。
      clearPrizes();
      cards.clear();
      slots.forEach(function (s) { s.pid = null; paintEmpty(s.card); });
    }
    curRound = d.round;

    // 席位以服务端为准（空席也要摆出来，整张桌子才是完整的）；号段可能不连续
    ensureSeats(seatNumbersOf(d));

    renderBar(d);
    syncCards(d.players || [], d);
    syncPrizes(d, !!force);   // 開獎後蓋幕；未開獎 / 撤銷開獎 → 清空
    if (force) {
      // 切语言后重绘（选择没变，diff 不会触发），让「单数羊 / 双数羊 / 羊」跟上
      var byId = Object.create(null);
      (d.players || []).forEach(function (p) { byId[p.id] = p; });
      cards.forEach(function (c, pid) { if (byId[pid]) paintCard(c, byId[pid], d); });
    }
    $('connTip').classList.remove('on');
  }

  /* ---------- 网络：SSE + 快照对齐 ---------- */
  function closeStream() {
    streamClosed = true;
    if (streamWatchdog) { clearInterval(streamWatchdog); streamWatchdog = null; }
    if (es) { es.close(); es = null; }
  }

  /* token 只在两个场合有用：从管理界面跳转过来（带 ?token=），或部署时关掉了
     BIGSCREEN_PUBLIC（此时 view=bigscreen 要员工 token）。公开模式下它一路为空，
     请求里就不带这个参数。 */
  function boardQuery(withSid) {
    var qs = (withSid && sid ? 'sid=' + encodeURIComponent(sid) + '&' : '') + 'view=bigscreen';
    return token ? qs + '&token=' + encodeURIComponent(token) : qs;
  }

  function startStream() {
    closeStream();
    if (!sid) return;
    streamClosed = false;
    errCount = 0;
    es = new EventSource('/api/stream?' + boardQuery(true));
    noteStreamAlive();   // 以建连时刻为看门狗起点
    armWatchdog();

    es.onopen = function () {
      errCount = 0;
      noteStreamAlive();
      $('connTip').classList.remove('on');
      poll();   // 重连成功：补一次全量快照，消除断线期间错过的变更
    };

    es.addEventListener('state', function (ev) {
      noteStreamAlive();
      try { applyState(JSON.parse(ev.data)); } catch (e) { /* 忽略坏帧 */ }
    });

    // 心跳：内容无用，只用来证明链路还活着（看门狗据此续命）
    es.addEventListener('ping', noteStreamAlive);

    es.addEventListener('draft', function (ev) {
      noteStreamAlive();
      var d = {};
      try { d = JSON.parse(ev.data) || {}; } catch (e) { return; }
      if (d.sid && d.sid !== sid) return;
      applyDraftPatch(d.items || []);
    });

    es.addEventListener('session_closed', function (ev) {
      noteStreamAlive();
      var d = {};
      try { d = JSON.parse(ev.data) || {}; } catch (e) { /* 忽略坏帧 */ }
      if (d.sid && d.sid !== sid) return;
      onSessionClosed();
    });

    es.onerror = function () {
      if (streamClosed) return;
      if (es && es.readyState === EventSource.CONNECTING) $('connTip').classList.add('on');
      // 连续失败后主动核对一次：场次被关、公开访问被关都会在这里暴露出来
      if (++errCount >= 3) { errCount = 0; poll(); }
    };
  }

  /** 拉一次全量快照（首连、重连、回到前台都走这里，保证与服务端版本对齐） */
  function poll() {
    if (!sid) return;
    fetch('/api/state?' + boardQuery(true), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) { applyState(d); return; }
        var code = d && d.code;
        if (code === 'session_closed' || code === 'session_not_found') { onSessionClosed(); return; }
        if (code === 'bigscreen_unauthorized' || code === 'session_need_unlock' || code === 'session_locked') {
          // 公开模式被关掉 / 场次口径不一致：丢掉过期令牌，重新找当前进行中的场次，不弹任何输入框
          if (code === 'bigscreen_unauthorized') { token = ''; try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* 忽略 */ } }
          refreshSessions().then(function () {
            var next = pickSession('');
            if (next && next !== sid) { switchTo(next); return; }
            if (next) { startStream(); return; }
            $('connTip').classList.add('on');
          });
          return;
        }
        $('connTip').classList.add('on');
      })
      .catch(function () { $('connTip').classList.add('on'); });
  }

  function onSessionClosed() {
    closeStream();
    resetBoard();
    ensureSeats(DEFAULT_SEAT_NOS);
    $('sessName').textContent = '—';
    $('sessMeta').textContent = '';
    setEmpty(true, 'bs_noSession');
    refreshSessions().then(function () {
      var next = pickSession('');
      if (next && next !== sid) { switchTo(next); return; }
      if (next) { startStream(); return; }
      // 没有可看的场次：挂机重试，等工作人员开出新场次后自动接上
      setTimeout(onSessionClosed, 5000);
    });
  }

  /* ---------- 启动（公开：打开即连，不弹登录） ---------- */
  function bootstrap() {
    var q = {};
    try {
      var sp = new URLSearchParams(location.search);
      q.sid = sp.get('sid') || '';
      q.token = sp.get('token') || '';
    } catch (e) { q.sid = ''; q.token = ''; }

    // 从工作人员端跳过来会带 token：只存本地并立刻从地址栏抹掉（避免留在历史记录里）
    if (q.token) {
      token = q.token;
      save(TOKEN_KEY, token);
      try {
        history.replaceState(null, '', location.pathname + (q.sid ? '?sid=' + encodeURIComponent(q.sid) : ''));
      } catch (e) { /* 忽略 */ }
    } else {
      token = load(TOKEN_KEY);
    }

    if (q.sid) { sid = q.sid; save(SID_KEY, sid); }
    else sid = load(SID_KEY);

    refreshSessions().then(function () {
      var next = pickSession(sid);
      if (!next) { showNoSession(); scheduleIdleRetry(); return; }
      if (next !== sid) { switchTo(next); return; }
      startStream();
      poll();
    });
  }

  /** 没有任何进行中场次时：每 5 秒查一次，等工作人员开场后自动接上 */
  function scheduleIdleRetry() {
    setTimeout(function () {
      refreshSessions().then(function () {
        var next = pickSession('');
        if (next) { switchTo(next); return; }
        scheduleIdleRetry();
      });
    }, 5000);
  }

  /* 尺寸变了（投屏缩放 / 换分辨率 / 转屏）就重排：环形与网格的切换也在这里 */
  var rafId = 0;
  function relayout() {
    if (rafId) return;
    rafId = requestAnimationFrame(function () { rafId = 0; layout(); });
  }

  if (window.ResizeObserver) new ResizeObserver(relayout).observe(stageEl);
  else window.addEventListener('resize', relayout);
  window.addEventListener('orientationchange', relayout);

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && sid) { startStream(); poll(); }
  });

  // 全屏入口与状态同步交给共享模块；盘面几何在进出全屏时重算
  if (window.FullscreenToggle) {
    fsHandle = window.FullscreenToggle.create({ host: '.bar-r', t: t, onLayout: relayout });
  }

  applyStaticI18n();
  layout();
  bootstrap();
})();
