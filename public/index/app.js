/* index 页面逻辑 —— 自原 index.html 内联 <script> 原样抽出 */
(function () {
  'use strict';
  /* 场次绑定：验证口令后由服务端签发令牌，本地只保存 { sid, ut, exp }。
     口令本身从不落地（不写 localStorage、不进 URL、不回显）。 */
  var BIND_KEY = 'oe_bind';
  var PID_PREFIX = 'oe_pid:';    // 每个场次独立记住自己的身份：oe_pid:<sid>
  /* 连点合并窗口：停手 250ms 后才上报，只发最后一次。
     注意与服务端 server.js 的 DRAFT_BCAST_MS（广播合并窗口）是两回事，不要合并成一个值。 */
  var DRAFT_DEBOUNCE_MS = 250;
  var fsHandle = null;    // 全屏开关（shared/fullscreen.js）

  /** 读取本地绑定，过期或结构不对一律视为无绑定 */
  function loadBind() {
    try {
      var raw = localStorage.getItem(BIND_KEY);
      if (!raw) return null;
      var b = JSON.parse(raw);
      if (!b || !b.sid || !b.ut) return null;
      if (b.exp && Number(b.exp) <= Date.now()) { localStorage.removeItem(BIND_KEY); return null; }
      return { sid: String(b.sid), ut: String(b.ut), exp: Number(b.exp) || 0 };
    } catch (e) { return null; }
  }

  var bind = loadBind();
  var sid = bind ? bind.sid : '';
  var ut = bind ? bind.ut : '';
  var pid = '';

  /* ---------- 设备与席位 ----------
   * 设备标识：本机随机串（localStorage 长期保存），服务端把它与「场次 + 席位号」绑定。
   * 席位绑定按场次单独记忆：oe_seat:<sid> = { no, dev }。
   * 换轮次（/api/reset）不会清掉它 —— 玩家不需要重新选座；
   * 只有换场次 / 服务端明确说这个席位已不属于本机时才重新选。
   */
  var DEVICE_KEY = 'oe_device';
  var SEAT_PREFIX = 'oe_seat:';
  var SEAT_RE = /^[A-Za-z0-9_-]{8,64}$/;

  function ensureDeviceId() {
    var v = '';
    try { v = localStorage.getItem(DEVICE_KEY) || ''; } catch (e) { v = ''; }
    if (SEAT_RE.test(v)) return v;
    // 不用 crypto.randomUUID：老浏览器 / 非安全上下文下可能没有
    v = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10) +
      Math.random().toString(36).slice(2, 10);
    v = v.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!SEAT_RE.test(v)) v = 'd' + v;
    try { localStorage.setItem(DEVICE_KEY, v); } catch (e) { /* 隐私模式忽略 */ }
    return v;
  }

  var deviceId = ensureDeviceId();

  function seatKey(s) { return SEAT_PREFIX + (s || ''); }

  function loadSeat(s) {
    if (!s) return null;
    try {
      var raw = localStorage.getItem(seatKey(s));
      if (!raw) return null;
      var b = JSON.parse(raw);
      if (!b || !b.no || Number(b.no) < 1) return null;
      if (b.dev && b.dev !== deviceId) return null;          // 换了设备（清过浏览器数据）就不认
      return { no: Number(b.no), dev: deviceId };
    } catch (e) { return null; }
  }

  function saveSeat(d) {
    if (!d || !d.ok || !d.seatNo) return;
    seat = { no: Number(d.seatNo), dev: deviceId };
    try { localStorage.setItem(seatKey(sid), JSON.stringify(seat)); } catch (e) { /* 忽略 */ }
  }

  function clearSeat() {
    seat = null;
    try { localStorage.removeItem(seatKey(sid)); } catch (e) { /* 忽略 */ }
  }

  var seat = loadSeat(sid);
  var seatList = [];             // [{ no, occupied }]：服务端返回的席位占用
  var seatBusy = false;

  var sessList = [];             // 服务端返回的进行中场次
  var state = null;
  var picking = false;           // 是否正在展开场次选择（切换时不打断当前场次）
  var selOE = null, selNum = null, submitting = false;

  /* ---------- 临时选择（草稿）的本地状态 ----------
   * 点选即上报给服务端（大屏实时看到），但「点选」不等于参赛，必须按按钮确认提交。
   * 草稿服务端只存内存，所以本地必须留一份：刷新/断线/换网后靠它把最后的选择补发上去，
   * 保证「最终一致」而不是「每次点击都必达」。
   */
  var draftTimer = 0;          // 500ms 合并窗口
  var draftConfirmed = null;   // 服务端已确认收到的 { oe, num }
  var draftSending = false;    // 串行化，避免两个请求在途互相覆盖

  function draftStoreKey() { return 'oe_draft:' + sid; }
  function seqStoreKey() { return 'oe_seq:' + sid; }
  function idemStoreKey() { return 'oe_idem:' + sid; }

  function readLocalDraft() {
    try {
      var raw = localStorage.getItem(draftStoreKey());
      if (!raw) return null;
      var d = JSON.parse(raw);
      if (!d) return null;
      // 部分选择合法：只选单双、只选数字都能存；两项都没有才算没有草稿
      var oe = d.oe === '单' || d.oe === '双' ? d.oe : null;
      var num = d.num == null || d.num === '' ? null : Number(d.num);
      if (oe == null && num == null) return null;
      return { oe: oe, num: num, seq: Number(d.seq) || 0, round: Number(d.round) || 0 };
    } catch (e) { return null; }
  }

  function writeLocalDraft(d) {
    try { localStorage.setItem(draftStoreKey(), JSON.stringify(d)); } catch (e) { /* 隐私模式忽略 */ }
  }

  function dropLocalDraft() {
    draftConfirmed = null;
    try { localStorage.removeItem(draftStoreKey()); } catch (e) { /* 忽略 */ }
  }

  /** 单调序号：跨刷新只增不减，服务端据此丢弃乱序/重发的旧值 */
  function nextDraftSeq() {
    var n = 0;
    try { n = parseInt(localStorage.getItem(seqStoreKey()), 10) || 0; } catch (e) { n = 0; }
    n += 1;
    try { localStorage.setItem(seqStoreKey(), String(n)); } catch (e) { /* 忽略 */ }
    return n;
  }

  function ensureIdemKey() {
    var k = '';
    try { k = localStorage.getItem(idemStoreKey()) || ''; } catch (e) { k = ''; }
    if (k) return k;
    k = 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    try { localStorage.setItem(idemStoreKey(), k); } catch (e) { /* 忽略 */ }
    return k;
  }

  function clearIdemKey() {
    try { localStorage.removeItem(idemStoreKey()); } catch (e) { /* 忽略 */ }
  }

  /** 某场次下本机保存的玩家身份 key */
  function pidKey(s) { return PID_PREFIX + (s || ''); }

  window.I18N.init({ storageKey: 'oe_lang' });
  var t = window.I18N.t;

  // 全屏按钮挂在顶栏右侧；文案与其余静态文案一样随 I18N 切换
  if (window.FullscreenToggle) {
    fsHandle = window.FullscreenToggle.create({ host: '.top-right', t: t });
  }

  var $ = function (id) { return document.getElementById(id); };

  /* ---------- i18n ---------- */
  /* 语言码 → 按钮短标签 */
  var LANG_LABEL = { 'zh-HK': '繁體', 'zh-CN': '简体', 'en-US': 'EN' };

  /* 静态文案应用 + 语言按钮标签 + 单双选项文字 + 动态区重渲染 */
  function applyI18n() {
    var lang = window.I18N.getLocale();
    document.documentElement.lang = lang;

    // 语言按钮上的短标签
    var code = $('langCode');
    if (code) code.textContent = LANG_LABEL[lang] || lang;

    // data-i18n 文本
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      // 若元素内部含 <b> 或嵌套标签，用 innerHTML 保留结构
      var val = t(key);
      if (/<[a-z][\s\S]*>/i.test(val)) el.innerHTML = val;
      else el.textContent = val;
    });

    // data-i18n-ph 占位符
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      el.placeholder = t(el.getAttribute('data-i18n-ph'));
    });

    // 单双选项按钮文字：主标「单数羊 / 双数羊」，副标是四注点数
    Array.prototype.forEach.call(document.querySelectorAll('.pair .opt'), function (b) {
      var oe = b.getAttribute('data-oe');
      var main = b.querySelector('.oe-main');
      if (main) main.textContent = t(oe === '单' ? 'oeOddName' : 'oeEvenName');
      var sub = b.querySelector('small');
      if (sub) sub.textContent = t(oe === '单' ? 'oeOddNums' : 'oeEvenNums');
    });

    // 数字键的单位后缀（1羊 2羊 …）：英文下为空，只留数字
    var unit = t('sheepUnit');
    Array.prototype.forEach.call(document.querySelectorAll('#numGrid .u'), function (el) {
      el.textContent = unit;
    });

    // 页面标题
    document.title = t('p_title') + ' · ' + t('p_tag');

    // 动态区重新渲染
    render();

    // 规则层正在展示时，语言切换后立刻重绘倒计时文案（不等下一帧）
    if (rulesOpen()) { rulesLastSec = -1; paintRules(rulesEndAt - Date.now()); }

    // 切换摄像头按钮的 aria/title 也随语言更新
    updateCamSwitchUI();

    // 相机状态行文案随语言重算（该行由脚本维护，无 data-i18n）
    paintCamState();

    if (fsHandle) fsHandle.update();
  }

  /* ---------- Toast ---------- */
  var toastTimer = null;
  function toast(msg, type) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'show ' + (type || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = ''; }, 2600);
  }

  function esc(x) {
    return String(x).replace(/[&<>"']/g, function (c) {
      return { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c];
    });
  }

  /* ---------- 玩家端规则介绍（登录成功后自动展示 10 秒） ----------
     流程：登录 → 规则层 → 奖品页（等员工端「开始本局」）→ 提交预测。
     规则期间的背景卡片就是奖品页：规则一关，玩家自然落在奖品页等待，不需要额外跳转。
     同一身份在本次页面里最多展示一次；刷新页面（已有本地身份）不会重放。
     关闭方式：点击任意区域立即关闭，或倒计时结束自动关闭。
     关闭后遮罩从布局与点击链路中彻底移除，不影响后续扫码/预测/语言切换。 */
  var RULES_MS = 10000;
  var rulesEndAt = 0;        // 本轮展示的结束时间戳（ms）
  var rulesRemain = 0;       // 切到后台时暂存的剩余毫秒
  var rulesRaf = 0;          // rAF 句柄
  var rulesLastSec = -1;     // 上次渲染的秒数（避免每帧重写文本）
  var rulesPaused = false;   // 页面隐藏时暂停倒计时
  var rulesClosing = false;  // 正在淡出
  var rulesShownFor = '';    // 已展示过规则的身份，防止重复触发
  var rulesSeq = 0;          // 展示序号：用于丢弃上一次淡出的延迟收尾

  function rulesEl() { return $('rulesMask'); }

  function rulesOpen() {
    var m = rulesEl();
    return !!m && !m.classList.contains('hidden') && !rulesClosing;
  }

  /** 渲染倒计时文案与底部细条宽度 */
  function paintRules(remain) {
    var ms = Math.max(0, remain);
    var sec = Math.ceil(ms / 1000);
    if (sec !== rulesLastSec) {
      rulesLastSec = sec;
      $('rulesTime').textContent = t('p_rulesCountdown', { n: sec });
    }
    $('rulesBarFill').style.transform = 'scaleX(' + (ms / RULES_MS).toFixed(4) + ')';
  }

  function rulesTick() {
    rulesRaf = 0;
    if (!rulesOpen() || rulesPaused) return;
    var remain = rulesEndAt - Date.now();
    if (remain <= 0) { closeRules(); return; }
    paintRules(remain);
    rulesRaf = requestAnimationFrame(rulesTick);
  }

  function scheduleRules() {
    if (rulesRaf) cancelAnimationFrame(rulesRaf);
    rulesRaf = requestAnimationFrame(rulesTick);
  }

  /** 展示规则：pidForRules 变化才会再展示一次。返回 true 表示确实展示了 */
  function startRules(pidForRules) {
    if (!pidForRules) return false;
    if (rulesShownFor === pidForRules) return false;
    if (rulesOpen()) return false;
    rulesShownFor = pidForRules;

    var m = rulesEl();
    rulesSeq++;
    rulesClosing = false;
    rulesPaused = false;
    rulesLastSec = -1;
    rulesEndAt = Date.now() + RULES_MS;
    paintRules(RULES_MS);

    m.classList.remove('hidden', 'out');
    void m.offsetWidth;              // 强制回流，保证淡入过渡生效
    m.classList.add('show');
    m.removeAttribute('aria-hidden');
    scheduleRules();
    return true;
  }

  /** 关闭规则（点击或倒计时结束共用）：先解除点击拦截，再淡出并隐藏 */
  function closeRules() {
    var m = rulesEl();
    if (!m || m.classList.contains('hidden') || rulesClosing) return;
    rulesClosing = true;
    var seq = ++rulesSeq;
    if (rulesRaf) { cancelAnimationFrame(rulesRaf); rulesRaf = 0; }
    m.classList.remove('show');
    m.classList.add('out');          // out 带 pointer-events:none，立刻不再拦截点击
    m.setAttribute('aria-hidden', 'true');
    setTimeout(function () {
      if (seq !== rulesSeq) return;  // 期间又重新展示过，交给新一轮管理
      m.classList.add('hidden');
      m.classList.remove('out');
      rulesClosing = false;
    }, 220);
  }

  /** 页面隐藏/恢复时暂停与续算倒计时，避免玩家没看到就被关掉 */
  function pauseRules() {
    if (!rulesOpen() || rulesPaused) return;
    rulesPaused = true;
    rulesRemain = Math.max(0, rulesEndAt - Date.now());
    if (rulesRaf) { cancelAnimationFrame(rulesRaf); rulesRaf = 0; }
  }

  function resumeRules() {
    if (!rulesOpen() || !rulesPaused) return;
    rulesPaused = false;
    rulesEndAt = Date.now() + rulesRemain;
    scheduleRules();
  }

  rulesEl().addEventListener('click', function () { closeRules(); });

  /* ---------- 状态判定 ---------- */
  /* prize：已登录、本局还没开始（员工端未点「开始本局」）→ 停在奖品页等待。
     这是「登录 → 规则 → 奖品 → 等待开始 → 提交预测」里那个等待态，
     由服务端 started 决定，玩家端自己不能越过。

     ready 的终点只有两个，且都通向 wait（没有第三条「停在原地」的分支）：
       1. 提交成功（含服务端到期自动提交）→ me.submitted；
       2. 提交截止且玩家端没有可提交内容（一项都没选）→ 到点后本地即可判定，
          服务端同时落 expiredAt 作为终态。
     超时不等于留在提交页：截止后再留在 ready 只会让按钮永远禁用、页面永远等下去。 */

  /** 本轮提交是否已经落定（提交成功 / 超时关闭），与服务端 betSettled 同口径 */
  function settled(s) {
    if (!s || !s.me) return false;
    return !!s.me.submitted || !!s.me.expiredAt;
  }

  function phase(s) {
    if (!sid) return 'pick';                   // 还没选场次（或本场已结束被清空）
    if (!seat) return 'seat';                  // 本机还没加入本场次（需选席位）
    if (!s || !s.me) return 'unreg';           // 未扫码（或新一轮）
    if (!s.started) return 'prize';            // 已登录、本局未开始
    if (!settled(s) && !betExpired()) return 'ready';   // 已登记待预测（部分选择也算已提交，见 settled）
    if (!s.locked) return 'wait';              // 已预测 / 已超时关闭，等待开奖
    return 'done';                             // 已出结果
  }

  /** 当前是否「超时进入等待」：等待页据此换一套文案（未参赛，不展示预测）
   *  只认服务端落库的超时终态，本地倒计时归零不算 —— 那一刻服务端可能正准备
   *  自动提交该玩家的选择，先把预测藏起来再冒出来会闪。 */
  function waitByTimeout() {
    return !!(state && state.me && !state.me.submitted && state.me.expiredAt);
  }

  var PHASE_META = {
    pick:  { cls: 'st-unreg', text: function () { return t('p_pickTitle'); } },
    seat:  { cls: 'st-unreg', text: function () { return t('p_st_seat'); } },
    unreg: { cls: 'st-unreg', text: function () { return t('p_st_unreg'); } },
    prize: { cls: 'st-ready', text: function () { return t('p_st_prize'); } },
    ready: { cls: 'st-ready', text: function () { return t('p_st_ready'); } },
    wait:  { cls: 'st-wait',  text: function () { return t('p_st_wait'); } },
    done:  { cls: 'st-done',  text: function () { return t('p_st_done'); } }
  };

  /* ---------- 下注倒计时（顶部） ----------
   * 起点由服务端给（me.bet：登记那一刻 + 窗口长度），本地只负责按秒画出来。
   * 时钟用快照里的 serverTime 校准一次偏移，手机时间不准也不影响剩余秒数。
   * 归零且还没提交 → 立刻把当前选择提交一次；服务端同一时刻也会兜底自动提交，
   * 两边都有「已提交」保护，谁先到都只落一次。 */
  var BET_TICK_MS = 200;
  var betTimerId = 0;
  var betClockSkew = 0;        // 服务端时间 - 本地时间
  var betAutoKey = '';         // 已经为哪一轮做过「到点自动提交」

  function betInfo() { return (state && state.me && state.me.bet) || null; }

  function betRemainMs() {
    var b = betInfo();
    if (!b) return -1;
    return Number(b.endsAt) - (Date.now() + betClockSkew);
  }

  /** 没有下注窗口（历史登记 / 未登记）不算截止：按老行为不限时 */
  function betExpired() {
    if (!betInfo()) return false;
    return betRemainMs() <= 0;
  }

  function betReady() { return !!state && !state.locked && phase(state) === 'ready'; }

  /** 顶部倒计时：只在「本轮已登记且还没开奖」时显示；提交后继续走，开奖后收起 */
  function paintBetTimer() {
    var box = $('betTimer');
    if (!box) return;
    var ph = phase(state);
    var show = !!betInfo() && !(state && state.locked) && (ph === 'ready' || ph === 'wait');
    box.classList.toggle('hidden', !show);
    if (!show) { stopBetTick(); return; }
    tickBetTimer();
    if (!betTimerId) betTimerId = setInterval(tickBetTimer, BET_TICK_MS);
  }

  function stopBetTick() {
    if (betTimerId) { clearInterval(betTimerId); betTimerId = 0; }
  }

  /** 玩家「主动提交」的前置条件：单双与数字必须都选了。
   *  只约束人工点按钮；倒计时到点的自动提交不受此限制（按当前已选内容照发）。 */
  function pickComplete() { return !!selOE && selNum != null; }

  /** 提交按钮的可用态：截止 + 选项不齐 都不可点，每次选择变化都要重算。
   *  必须在计时器里也调一次 —— 到点那一刻不一定会来 state（没有提交就没有落库变更），
   *  只靠 render 恢复不了按钮状态。
   *
   *  ready 时按截止态 / 选项完整性设；不在 ready（奖品页 / 等待 / 结果）时显式放开：
   *  render 每帧都会调用它，不重置就会把上一轮遗留的 disabled 带进新一轮。 */
  function applyBetLockedUI() {
    var ph = phase(state);
    var closed = betExpired();
    var incomplete = !pickComplete();
    var btn = $('predBtn');
    if (btn) btn.disabled = ph === 'ready' ? (closed || incomplete) : false;
    var hint = $('predClosed');
    if (hint) hint.classList.toggle('hidden', !(ph === 'ready' && closed));
    var need = $('predIncomplete');
    if (need) need.classList.toggle('hidden', !(ph === 'ready' && !closed && incomplete));
  }

  function tickBetTimer() {
    var b = betInfo();
    if (!b) return;
    var remain = Math.max(0, betRemainMs());
    var sec = Math.ceil(remain / 1000);

    var num = $('betTimerNum');
    if (num && num.textContent !== String(sec)) num.textContent = String(sec);

    var fill = $('betTimerBar');
    if (fill) {
      var ratio = Math.max(0, Math.min(1, remain / (Number(b.windowMs) || 1)));
      fill.style.transform = 'scaleX(' + ratio.toFixed(4) + ')';
    }

    var box = $('betTimer');
    if (box) {
      box.classList.toggle('expired', remain <= 0);
      box.classList.toggle('urgent', remain > 0 && remain <= 10000);
    }
    var tag = $('betTimerTag');
    if (tag) tag.classList.toggle('hidden', remain > 0);

    if (remain <= 0) {
      // 到点：先尽力把当前选择交上去（多一层兜底，服务端扫描是权威）。
      if (betReady() && autoSubmitOnTimeout()) return;   // 已发出：等服务端落库后由 state 推进
      // 没有可提交的内容（一项都没选）：本轮不会再有提交，直接进等待开奖页。
      // 这是本次修复的关键 —— 旧实现在这里什么都不做，页面就停在提交页不动了。
      if (state && phase(state) === 'ready') render();
    }
  }

  /** 归零：把界面上当前的（可能只是部分的）选择交上去
   *
   *  返回是否真的发出了请求。调用方用它决定要不要立刻重画界面：
   *  - 发出了：等服务端落库后再靠 state 推进（本地不抢跑，避免预测卡片闪现）；
   *  - 没发出（一项都没选）：本地已经能确定「本轮不会再提交了」，直接进等待页。 */
  function autoSubmitOnTimeout() {
    if (!state || !state.me || !sid || !pid) return false;
    var key = sid + '|' + state.round + '|' + state.me.id;
    if (betAutoKey === key) return false;
    var oe = selOE, n = selNum;
    if (!oe && n == null) {          // 界面还没恢复（例如刚刷新），用本地草稿兜底
      var d = readLocalDraft();
      if (d) { oe = d.oe; n = d.num; }
    }
    if (!oe && n == null) return false;   // 一项都没选：没有可自动提交的内容
    betAutoKey = key;
    submitPrediction(oe || null, n == null ? null : n, true);
    return true;
  }

  /* ---------- 渲染 ---------- */
  function render() {
    var s = state;

    // 身份有效性判定：唯一权威信号是服务端 players 里是否还有这个 pid（s.me 是否非空）。
    // 服务端 /api/reset 开始新一轮时会清空 players，此时 s.me 变 null，即为「身份失效，需重新扫码」。
    // 注意必须是 `s && !s.me`：首帧还没到时 s 是 null，那不是「身份失效」，清掉 pid 会让
    // 刷新页面 = 被登出（草稿也一起丢）。等服务端明确说「本轮没这个人」再清。
    if (sid && pid && s && !s.me) { pid = ''; localStorage.removeItem(pidKey(sid)); }

    var ph = phase(s);
    var meta = PHASE_META[ph];
    $('statusPill').className = 'status-pill ' + meta.cls;
    // 超时进入等待的玩家改口径：他没「预测」，只是等结果，状态条不能写成「已预测」
    $('statusText').textContent = (ph === 'wait' && waitByTimeout()) ? t('p_st_expired') : meta.text();

    $('cardSession').classList.toggle('hidden', !(picking || ph === 'pick'));
    $('cardSeat').classList.toggle('hidden', picking || ph !== 'seat');
    $('cardScan').classList.toggle('hidden', picking || ph !== 'unreg');
    $('cardPrize').classList.toggle('hidden', picking || ph !== 'prize');
    $('cardPred').classList.toggle('hidden', picking || ph !== 'ready');
    $('cardWait').classList.toggle('hidden', picking || ph !== 'wait');
    $('cardResult').classList.toggle('hidden', picking || ph !== 'done');

    // 奖品页：四档全部展示，等员工端开本局
    if (ph === 'prize') renderPrizePage(s);

    // 扫码页一出现就自动取权限并开相机（不依赖任何按钮）；离开该阶段立刻释放摄像头
    if (!picking && ph === 'unreg') {
      autoStartCamera();
    } else {
      camAutoStarted = false;
      if (camActive || camStarting) stopCamera();
    }

    if (ph === 'seat') renderSeatPicker();

    // 提交成功后按钮会保持 disabled 防重复提交；下一轮重新登记时必须恢复可点，
    // 否则同一页面连玩多轮的玩家会卡在「选项都选了但按钮点不动」。
    // 倒计时结束（服务端已关闭提交）则保持不可点：此时只剩自动提交。
    applyBetLockedUI();

    // 切换态下给出「取消」出口，避免卡在选择界面
    var cancel = $('sessCancel');
    if (cancel) cancel.classList.toggle('hidden', !(picking && sid));

    // 顶栏按钮：选了场次才能切换；有本地身份才能登出
    $('switchSessBtn').classList.toggle('hidden', !sid || picking);
    $('logoutBtn').classList.toggle('hidden', !pid || picking);

    if (ph === 'wait') {
      // 部分提交：没选的那一项显示「未选」，不要输出 null / undefined
      var oeTxt = s.me.oddEven == null ? t('p_notSelected') : oeText(s.me.oddEven);
      var numTxt = s.me.number == null ? t('p_notSelected') : s.me.number;
      $('myPred').innerHTML =
        '<div class="chip">' + esc(t('p_oeCol')) + ' <b>' + esc(oeTxt) + '</b></div>' +
        '<div class="chip">' + esc(t('p_numCol')) + ' <b>' + esc(numTxt) + '</b></div>';
      // 超时进入等待的人，本轮没有可展示的预测：换成「已截止 · 未参赛」的说法，
      // 否则会出现一张全是「未选」的预测卡，像是在说自己选了还是没选清楚。
      var timeoutWait = waitByTimeout();
      $('myPred').classList.toggle('hidden', timeoutWait);
      $('waitTitle').textContent = t(timeoutWait ? 'p_waitExpiredTitle' : 'p_waitTitle');
      $('waitHint').textContent = t(timeoutWait ? 'p_waitExpiredHint' : 'p_waitHint');
    }

    if (ph === 'done') renderResult(s);

    paintBetTimer();
  }

  /* ---------- 席位选择（本机第一次加入本场次） ---------- */

  /** 可用于渲染的席位列表：state（SSE 实时）与接口返回都写进 seatList，界面只认这一份 */
  function seatData() {
    var list = seatList || [];
    return list.slice().sort(function (a, b) { return a.no - b.no; });
  }

  function renderSeatPicker() {
    var box = $('seatGrid');
    if (!box) return;
    var seats = seatData();
    if (!seats.length) {
      box.innerHTML = '<div class="hint" style="margin:0">' + esc(t('p_seatLoading')) + '</div>';
      return;
    }
    box.innerHTML = seats.map(function (x) {
      var mine = !!seat && seat.no === x.no;
      var taken = !!x.occupied && !mine;
      var cls = 'seat-opt' + (taken ? ' taken' : '') + (mine ? ' mine' : '');
      var tag = mine ? t('p_seatMine') : (taken ? t('p_seatOccupied') : t('p_seatFree'));
      return '<button class="' + cls + '" type="button" data-no="' + x.no + '"'
        + (taken ? ' disabled' : '') + '>' + x.no + '<small>' + esc(tag) + '</small></button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.seat-opt'), function (b) {
      b.addEventListener('click', function () {
        if (b.disabled) return;
        chooseSeat(Number(b.getAttribute('data-no')));
      });
    });
  }

  function joinSeatReq(no) {
    return fetch('/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: sid, ut: ut, deviceId: deviceId, seatNo: no })
    }).then(function (r) { return r.json(); });
  }

  /** 拉一次席位占用（未选座时渲染选座界面；选座冲突后刷新可用性） */
  function refreshSeats() {
    if (!sid) return Promise.resolve();
    var q = '/api/seats?sid=' + encodeURIComponent(sid) +
      '&ut=' + encodeURIComponent(ut) +
      '&deviceId=' + encodeURIComponent(deviceId);
    return fetch(q, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) return;
        seatList = d.seats || [];
        // 服务端已不认这条绑定（场次重建 / 席位被调整）：清掉本地，回到选座
        if (seat && d.mySeat == null) clearSeat();
        render();
      })
      .catch(function () { /* 断网时保留本地状态 */ });
  }

  /**
   * 已选过席位的设备：进页面时做一次幂等重签。
   *   - 服务端按 deviceId 找回原席位，不需要重新选
   *   - 只有「席位被别人占了 / 号段被缩掉」才清本地绑定，退回选座
   */
  function ensureSeatBinding() {
    if (!sid) return Promise.resolve();
    if (!seat) { refreshSeats(); return Promise.resolve(); }
    return joinSeatReq(seat.no).then(function (d) {
      if (d && d.ok) {
        saveSeat(d);
        seatList = d.seats || seatList;
      } else if (d && (d.code === 'seat_taken' || d.code === 'seat_out_of_range' || d.code === 'seat_required')) {
        clearSeat();
      }
      render();
      if (!seat) refreshSeats();
    }).catch(function () { /* 断网：保留本地绑定，下次操作再对齐 */ });
  }

  function chooseSeat(no) {
    if (seatBusy || !sid) return;
    seatBusy = true;
    $('seatErr').textContent = '';
    joinSeatReq(no).then(function (d) {
      seatBusy = false;
      if (!d || !d.ok) {
        $('seatErr').textContent = window.I18N.errCode(d && d.code, d, 'p_err_') || t('p_seatFail');
        if (d && (d.code === 'seat_taken' || d.code === 'seat_out_of_range') && d.seats) {
          seatList = d.seats;
          render();
        }
        return;
      }
      saveSeat(d);
      seatList = d.seats || seatList;
      clearPredSelection();
      render();
      startStream();
      poll();
      toast(t('p_seatJoined', { n: d.seatNo }), 'ok');
    }).catch(function () {
      seatBusy = false;
      $('seatErr').textContent = t('p_scanNetErr');
    });
  }

  function renderResult(s) {
    var n = s.number;
    $('resultNum').textContent = n;

    var me = s.me;
    // 命中判定逐项独立：没选的那一项（部分提交/未提交）直接按未中处理，
    // 不能影响已经选对的那一项 —— 只选单双猜对就该拿到「只中单双」那一档。
    var oeHit = me.oddEven != null && (me.oddEven === '单') === (n % 2 === 1);
    var numHit = me.number != null && Number(me.number) === n;
    $('vOE').className = 'v ' + (oeHit ? 'hit' : 'miss');
    $('vOEd').innerHTML = verdictHtml(me.oddEven == null ? t('p_notSelected') : oeText(me.oddEven), oeHit);
    $('vNum').className = 'v ' + (numHit ? 'hit' : 'miss');
    $('vNumd').innerHTML = verdictHtml(me.number == null ? t('p_notSelected') : me.number, numHit);

    // 奖品档位按「两种猜测的命中组合」判定，四种情况一一对应（互斥、无优先级歧义）：
    //   都中 → both ｜ 只中数字 → number ｜ 只中单双 → oddeven ｜ 都没中 → miss
    // 单双与数字是两次独立猜测，猜「单」+ 数字 8 可以数字中而单双错，所以必须分开判。
    renderPrize(s, numHit ? (oeHit ? 'both' : 'number') : (oeHit ? 'oddeven' : 'miss'));
    renderBonus(s);
  }

  /**
   * 渲染全员额外奖励。触发条件来自服务端快照（s.bonus.triggered 表示本轮开奖命中特殊数字），
   * 与个人档位无关：无论是否猜中，只要本轮触发了就显示。文案取 s.bonus 的 title/desc（三语对象），
   * 按玩家当前语言取对应那一份，留空时回落内置文案。
   */
  function renderBonus(s) {
    var box = $('bonusBox');
    if (!box) return;
    var b = s.bonus || {};
    var triggered = !!b.triggered;
    box.classList.toggle('hidden', !triggered);
    if (!triggered) return;
    var title = localizedText(b.title) || t('p_bonusDefTitle');
    var desc = localizedText(b.desc);
    $('bonusTitle').textContent = title;
    $('bonusDesc').textContent = desc;
    $('bonusDesc').classList.toggle('hidden', !desc);
  }

  /* 存储值为中文「单/双」，显示时按当前语言翻译（简：单/双，繁：單/雙，英：Odd/Even） */
  function oeText(oe) {
    return oe === '单' ? t('odd') : (oe === '双' ? t('even') : String(oe));
  }

  /* 单项预测的两行结构：上面是猜的值，下面是命中结论（✓ 命中 / ✗ 未中） */
  function verdictHtml(value, hit) {
    return '<span class="pval">' + esc(String(value == null ? '—' : value)) + '</span>' +
           '<span class="pres">' + esc(hit ? t('p_hitYes') : t('p_hitNo')) + '</span>';
  }

  /* 奖品档位 → 档位标签（文案由 i18n 提供，三语各一份） */
  var PRIZE_LABEL = {
    both: 'p_prizeTierBoth',
    number: 'p_prizeTierNumber',
    oddeven: 'p_prizeTierOddeven',
    miss: 'p_prizeTierMiss'
  };

  /* 奖品文案的三语字段：服务端存 { 'zh-CN': '', 'zh-HK': '', 'en-US': '' }，
   * 这里按玩家当前语言取对应那一份。 */
  var PRIZE_LOCALES = ['zh-CN', 'zh-HK', 'en-US'];

  /**
   * 取某个奖品字段在当前语言下的文案。
   * 先取玩家选的语言，没有就按固定顺序回退（简 → 繁 → 英）——后台某一种语言漏填时
   * 玩家看到的是别的语言的同一条奖品，而不是空白。旧版单语字符串同样兼容。
   */
  function localizedText(field) {
    if (!field) return '';
    if (typeof field === 'string') return String(field).trim();   // 旧版单语数据
    var cur = window.I18N.getLocale();
    var order = [cur].concat(PRIZE_LOCALES);
    for (var i = 0; i < order.length; i += 1) {
      var v = field[order[i]];
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return '';
  }

  /**
   * 判断某一档奖品是否「有效配置」：必须是对象，且奖品名称有内容（任一语言非空）。
   * 空配置、结构异常（非对象/数组/字段类型不对）、只有说明没有名称，一律视为未配置。
   */
  function hasValidPrize(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    return !!localizedText(cfg.title);
  }

  /**
   * 渲染结果奖品。prizes 来自服务端快照（管理界面保存后随 SSE 即时下发）。
   * 只有该档奖品确实配置了有效内容才显示 prizeBox；未配置/为空/结构异常时
   * 整个卡片隐藏（连带清空残留文案），其余结果信息照常展示。
   */
  function renderPrize(s, tier) {
    var box = $('prizeBox');
    if (!box) return;
    var cfg = (s && s.prizes && s.prizes[tier]) || null;

    // 非法/空配置：隐藏卡片并清空上一次渲染的文本，避免残留可见
    if (!hasValidPrize(cfg)) {
      box.classList.add('hidden');
      $('prizeTier').textContent = '';
      $('prizeTitle').textContent = '';
      $('prizeDesc').textContent = '';
      $('prizeDesc').classList.add('hidden');
      return;
    }

    var title = localizedText(cfg.title);
    var desc = localizedText(cfg.desc);
    $('prizeTier').textContent = t(PRIZE_LABEL[tier]);
    $('prizeTitle').textContent = title;
    $('prizeDesc').textContent = desc;
    $('prizeDesc').classList.toggle('hidden', !desc);
    box.className = 'prize' + (tier === 'miss' ? ' miss' : '');
  }

  /* ---------- 奖品页（本局开始前） ----------
   * 玩家登录后先看规则、再看本场奖品，然后停在这里等员工端「开始本局」。
   * 四档全部列出（不是结果页那种只显示命中的一档），空档位自动跳过；
   * 一档都没配时退回一句提示，不让玩家对着一张空卡片等。
   */
  var PRIZE_TIER_ORDER = ['both', 'number', 'oddeven', 'miss'];

  /**
   * 把带占位符的文案填进元素：占位符替换出来的片段用 <b> 标金色，其余按纯文本节点插入。
   * 不用 innerHTML 拼后台文案，避免奖品/说明里的尖括号被当成标签。
   */
  function fillTemplate(el, tpl, vals, boldKeys) {
    while (el.firstChild) el.removeChild(el.firstChild);
    String(tpl).split(/(\{\w+\})/).forEach(function (part) {
      var hit = /^\{(\w+)\}$/.exec(part);
      if (!hit) { if (part) el.appendChild(document.createTextNode(part)); return; }
      var k = hit[1];
      var v = vals[k];
      if (v == null || v === '') { el.appendChild(document.createTextNode(part)); return; }
      if (!boldKeys || boldKeys.indexOf(k) < 0) {
        el.appendChild(document.createTextNode(String(v)));
        return;
      }
      var b = document.createElement('b');
      b.textContent = String(v);
      el.appendChild(b);
    });
  }

  /**
   * 限时条：秒数取服务端 betWindowMs（窗口长度是部署级配置，不能在前端写死 30）。
   * 老服务端没有这个字段、玩家又还没开局（me.bet 为 null）时宁可整条不展示，也不猜一个数字。
   */
  function renderPrizeLimit(s) {
    var band = $('prizeLimit');
    var text = $('prizeLimitText');
    if (!band || !text) return;
    var ms = (s && s.betWindowMs) || (s && s.me && s.me.bet && s.me.bet.windowMs) || 0;
    if (!ms) { band.classList.add('hidden'); return; }
    band.classList.remove('hidden');
    text.textContent = t('p_prizeLimit', { n: Math.round(ms / 1000) });
  }

  /**
   * 全员额外奖励提示：特殊数字与文案都来自 bonus 配置（三语对象），未启用（number=null）整块隐藏。
   * 只配了数字没写文案时用内置文案兜底，与结果页保持一致。
   */
  function renderPrizeBonusHint(s) {
    var box = $('prizeBonus');
    var text = $('prizeBonusText');
    if (!box || !text) return;
    var b = (s && s.bonus) || {};
    if (b.number == null) {
      box.classList.add('hidden');
      text.textContent = '';
      return;
    }
    // 说明写的是「谁能领、领什么」的完整一句（设计稿也是这句），优先用它；
    // 只填了名称的场次就用名称，两样都空时回落到内置文案（与结果页一致）。
    var prize = localizedText(b.desc) || localizedText(b.title) || t('p_bonusDefTitle');
    box.classList.remove('hidden');
    // 只把特殊数字标金色：奖品那句是后台整段文案，整句标金会比设计稿重得多
    fillTemplate(text, t('p_prizeBonusHint'), { n: b.number, prize: prize }, ['n']);
  }

  function renderPrizePage(s) {
    var box = $('prizeList');
    if (!box) return;
    var prizes = (s && s.prizes) || {};
    var html = PRIZE_TIER_ORDER.filter(function (tier) {
      return hasValidPrize(prizes[tier]);
    }).map(function (tier) {
      var cfg = prizes[tier];
      var desc = localizedText(cfg.desc);
      return '<div class="prize-item' + (tier === 'miss' ? ' miss' : '') + '">' +
        '<div class="pi-tier">' + esc(t(PRIZE_LABEL[tier])) + '</div>' +
        '<div class="pi-title">' + esc(localizedText(cfg.title)) + '</div>' +
        (desc ? '<div class="pi-desc">' + esc(desc) + '</div>' : '') +
        '</div>';
    }).join('');
    box.innerHTML = html || '<div class="hint" style="margin:0;text-align:center">' + esc(t('p_prizeEmpty')) + '</div>';
    renderPrizeLimit(s);
    renderPrizeBonusHint(s);
  }

  /* ---------- 网络（SSE 实时推送 + 断线重连） ---------- */
  var es = null;          // EventSource 实例
  var streamClosed = false; // 手动关闭标记（登出/页面隐藏时置 true，避免误判为断线）
  var streamErrs = 0;     // 连续连接失败次数（用于触发准入复核）

  /* 静默断链看门狗。
   *
   * 服务端心跳是单向写：数据写进内核缓冲就算「发过了」，链路被黑洞化（切网、隧道断、
   * 代理挂掉）时既不会报错，浏览器也收不到任何字节，onerror 永远不来 —— 连接会一直
   * 挂着，页面看上去还在线，实际早就收不到任何更新。
   *
   * 所以客户端自己记「最后一次收到事件的时刻」：超过 STREAM_IDLE_MS 没收到任何事件
   * （含 ping 心跳）就主动 close 重建。close 会发 FIN，服务端立刻清组，新连接首帧
   * 就是当前全量快照，断线期间的变化不会丢。
   */
  var STREAM_IDLE_MS = 25000;  // 服务端每 15s 一个 ping，容忍 1.7 个心跳周期
  var STREAM_WATCH_MS = 5000;  // 巡检间隔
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

  function fetchState() {
    if (!sid) return Promise.resolve({ ok: false });
    var url = '/api/state?sid=' + encodeURIComponent(sid) +
      (ut ? '&ut=' + encodeURIComponent(ut) : '') +
      (pid ? '&pid=' + encodeURIComponent(pid) : '');
    return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); });
  }

  /* ---------- 绑定令牌续期 ----------
   * 服务端 12 小时签发一次，正常活动用不满，但「页面挂着过夜再回来」「手机休眠很久」
   * 都会撞上到期，那一下会把玩家直接踢回选场次并要求重输口令。
   * 这里在剩余有效期低于阈值时静默换一张，失败就什么都不做（下次 state 再试）。
   * 用 refreshing 去重：applyState 每帧都会调，没有闸门就会一秒发一次续期请求。 */
  var BIND_REFRESH_AT = 30 * 60 * 1000;   // 剩余不足 30 分钟就续
  var refreshingBind = false;

  function maybeRefreshBind(expiresAt) {
    if (!expiresAt || !ut || !sid || refreshingBind) return;
    if (Number(expiresAt) - Date.now() > BIND_REFRESH_AT) return;
    refreshingBind = true;
    fetch('/api/session-refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ut: ut })
    }).then(function (r) { return r.json(); }).then(function (d) {
      refreshingBind = false;
      if (!d || !d.ok) return;             // 场次已关闭 / 令牌已失效：交给既有流程处理
      ut = d.ut;
      bind = { sid: d.sid, ut: d.ut, exp: Number(d.expiresAt) || 0 };
      try { localStorage.setItem(BIND_KEY, JSON.stringify(bind)); } catch (e) { /* 忽略 */ }
    }).catch(function () { refreshingBind = false; });
  }

  function applyState(s) {
    if (!s || !s.ok) return;
    // 场次已被关闭：退回场次选择（正常情况下服务端会先推 session_closed 事件）
    if (s.session && s.session.status === 'closed') { onSessionClosed(); return; }
    // 令牌快到期就静默续：不续的话玩到一半会被弹回选场次（现场最难受的中断）
    maybeRefreshBind(s.bindExpiresAt);
    $('connLost').classList.add('hidden');
    if (s.seats) seatList = s.seats;   // 席位占用随状态一起刷新（选座界面实时可见）
    // 倒计时按服务端时钟算：校准本地偏移，避免手机时间不准导致秒数提前/滞后归零
    if (s.serverTime) betClockSkew = Number(s.serverTime) - Date.now();
    var prevPh = state ? phase(state) : null;
    var prevRound = state ? state.round : null;
    state = s;
    render();
    resumeDraft(s);
    if (prevPh === 'wait' && phase(s) === 'done') toast(t('p_resultLab') + ' 🎉', 'ok');
    // 员工端点了「开始本局」：所有停在奖品页的玩家统一被切到提交预测，
    // 给一声提示 + 轻震动，避免玩家没注意到页面变了、白等一轮。
    if (prevPh === 'prize' && phase(s) === 'ready' && prevRound === s.round) {
      toast(t('p_roundStarted'), 'ok');
      try { if (navigator.vibrate) navigator.vibrate(60); } catch (e) { /* 忽略 */ }
    }
  }

  /** 关闭当前 SSE 连接（手动/重连前统一走这里，避免遗留连接）。 */
  function closeStream() {
    streamClosed = true;
    if (streamWatchdog) { clearInterval(streamWatchdog); streamWatchdog = null; }
    if (es) { es.close(); es = null; }
  }

  /** 建立 SSE 连接：订阅当前场次，pid 变化或切换场次时重连。
   *  连接同样要带绑定令牌，否则服务端拒连——避免有人手工拼 URL 偷看别场。 */
  function startStream() {
    closeStream();
    if (!sid) return;
    streamClosed = false;
    var url = '/api/stream?sid=' + encodeURIComponent(sid) +
      (ut ? '&ut=' + encodeURIComponent(ut) : '') +
      (pid ? '&pid=' + encodeURIComponent(pid) : '');
    es = new EventSource(url);
    noteStreamAlive();   // 以建连时刻为看门狗起点：还没收到首帧就开始计时
    armWatchdog();

    // 连接建立（含自动重连成功）：立即拉一次全量状态对齐，消除断线期间错过的变更
    es.onopen = function () {
      streamErrs = 0;
      noteStreamAlive();
      $('connLost').classList.add('hidden');
      fetchState().then(function (d) {
        if (handleAuthFail(d)) return;
        applyState(d);
      }).catch(function () {});
    };

    // 服务端推送的本场次状态快照（事件名 state）
    es.addEventListener('state', function (ev) {
      noteStreamAlive();
      try { applyState(JSON.parse(ev.data)); } catch (e) { /* 忽略坏帧 */ }
    });

    // 场次被工作人员关闭：提示并退回场次选择
    es.addEventListener('session_closed', function (ev) {
      noteStreamAlive();
      var d = {};
      try { d = JSON.parse(ev.data) || {}; } catch (e) { /* 忽略坏帧 */ }
      if (d.sid && d.sid !== sid) return;
      onSessionClosed();
    });

    // 心跳事件：内容无用，但它是「链路还活着」的唯一凭据（看门狗据此续命）
    es.addEventListener('ping', noteStreamAlive);

    // 连接出错/中断：显示提示；EventSource 会按服务端 retry 间隔自动重连，
    // 重连成功后 onopen 再次触发并全量对齐
    es.onerror = function () {
      if (streamClosed) return; // 手动关闭导致的 error 不提示
      streamErrs++;
      // readyState 为 CONNECTING 表示正在重连；CLOSED 才彻底失败
      if (es && es.readyState === EventSource.CONNECTING) {
        $('connLost').classList.remove('hidden');
      }
      // 连续失败若干次后主动核对一次准入结果：
      // 若绑定已失效（令牌过期/场次关闭），服务端会返回 403/409，这里据此退回选择界面，
      // 避免对着一个永远连不上的场次无限重连。
      if (streamErrs >= 3) { streamErrs = 0; poll(); }
    };
  }

  /** 拉取一次全量状态快照，用于对齐 SSE 断线/回到前台期间错过的变更。 */
  function poll() {
    if (!sid) return;
    fetchState().then(function (d) {
      if (handleAuthFail(d)) return;
      applyState(d);
    }).catch(function () {
      $('connLost').classList.remove('hidden');
    });
  }

  /** 统一的准入失败处理：绑定失效 / 场次关闭 → 清掉本地绑定并回到选择界面。
   *  返回 true 表示已经处理（调用方不要再渲染状态）。 */
  function handleAuthFail(d) {
    if (!d || d.ok !== false) return false;
    if (d.code === 'session_closed') { onSessionClosed(); return true; }
    if (d.code === 'session_need_unlock' || d.code === 'session_locked' || d.code === 'session_not_found') {
      requirePick('p_err_need_unlock');
      return true;
    }
    return false;
  }

  /* ---------- 场次（口令验证 / 选择 / 切换 / 关闭后的回退） ---------- */

  var sessNeedPassword = false;   // 服务端告知：当前是否需要口令才能入场

  /** 拉取进行中的场次列表，并渲染选择卡 */
  function loadSessions() {
    return fetch('/api/sessions', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        sessList = (d && d.sessions) || [];
        sessNeedPassword = !!(d && d.needPassword);
        renderSessionPick();
        return sessList;
      })
      .catch(function () {
        sessList = [];
        renderSessionPick();
        return sessList;
      });
  }

  function renderSessionPick() {
    var box = $('sessPick');
    if (!sessList.length) {
      box.innerHTML = '<div class="hint" style="margin:0">' + esc(t('p_noSession')) + '</div>';
      return;
    }
    box.innerHTML = sessList.map(function (s) {
      var meta = t('p_round', { n: s.round }) + (s.locked ? t('p_locked') : t('p_inProgress'));
      var cur = s.id === sid ? ' cur' : '';
      return '<button class="sess-opt' + cur + '" type="button" data-sid="' + esc(s.id) + '">' +
        '<span class="so-main">' + esc(s.name) +
        '<span class="so-meta">' + esc(meta) + '</span></span>' +
        '<span class="so-go">' + (cur ? '✓' : '›') + '</span></button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.sess-opt'), function (b) {
      b.addEventListener('click', function () { chooseSession(b.getAttribute('data-sid')); });
    });
  }

  /** 清空预测区的勾选（切换场次时避免把上一场的选项带过去） */
  function clearPredSelection() {
    Array.prototype.forEach.call(document.querySelectorAll('.pair .opt'), function (x) { x.classList.remove('sel'); });
    Array.prototype.forEach.call(document.querySelectorAll('#numGrid button'), function (x) { x.classList.remove('sel'); });
    $('predErr').textContent = '';
  }

  /** 清掉本地场次绑定（只清 sid/令牌，不碰各场次记住的身份） */
  function clearBind() {
    sid = '';
    ut = '';
    bind = null;
    pid = '';
    seat = null;
    seatList = [];
    state = null;
    try { localStorage.removeItem(BIND_KEY); } catch (e) { /* 隐私模式忽略 */ }
  }

  /** 点选某个场次：已绑定的同一场次直接收起；其他场次必须先过口令 */
  function chooseSession(id) {
    if (!id) return;
    if (id === sid && ut) { picking = false; render(); return; }
    openPwModal(id);
  }

  /* ----- 口令弹层 ----- */

  var pwTarget = '';   // 当前正在验证的场次

  function sessionName(id) {
    for (var i = 0; i < sessList.length; i++) if (sessList[i].id === id) return sessList[i].name;
    return id;
  }

  function openPwModal(id) {
    pwTarget = id;
    $('pwSess').textContent = sessionName(id);
    $('pwInput').value = '';
    $('pwErr').textContent = '';
    $('pwBtn').disabled = false;
    $('pwMask').classList.add('show');
    setTimeout(function () { try { $('pwInput').focus(); } catch (e) { /* 忽略 */ } }, 120);
  }

  function closePwModal() {
    $('pwMask').classList.remove('show');
    $('pwInput').value = '';
    $('pwErr').textContent = '';
    pwTarget = '';
  }

  /** 调服务端校验口令；成功返回绑定令牌（口令只在这次请求里出现，不落地） */
  function unlock(id, password) {
    var body = password ? { sid: id, password: password } : { sid: id, auto: true };
    return fetch('/api/session-unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json(); });
  }

  /** 应用绑定：本地只写 sid + 令牌 + 过期时间，然后复位界面、重连 */
  function applyBind(d) {
    sid = d.sid;
    ut = d.ut;
    bind = { sid: d.sid, ut: d.ut, exp: Number(d.expiresAt) || 0 };
    try { localStorage.setItem(BIND_KEY, JSON.stringify(bind)); } catch (e) { /* 忽略 */ }
    pid = localStorage.getItem(pidKey(sid)) || '';
    seat = loadSeat(sid);
    seatList = [];
    state = null;
    selOE = null; selNum = null;
    picking = false;
    clearPredSelection();
    $('scanErr').textContent = '';
    render();
    ensureSeatBinding();
    startStream();
    poll();
  }

  function submitPw() {
    if (!pwTarget) return;
    var pwd = $('pwInput').value;
    if (!pwd) { $('pwErr').textContent = t('p_err_pw_empty'); $('pwInput').focus(); return; }
    $('pwBtn').disabled = true;
    $('pwErr').textContent = '';
    unlock(pwTarget, pwd).then(function (d) {
      $('pwBtn').disabled = false;
      if (!d || !d.ok) {
        $('pwErr').textContent = window.I18N.errCode(d && d.code, d, 'p_err_') || t('p_err_pw_fail');
        try { $('pwInput').select(); } catch (e) { /* 忽略 */ }
        return;
      }
      var name = d.session && d.session.name ? d.session.name : sessionName(d.sid);
      closePwModal();
      applyBind(d);
      toast(t('p_toast_sessionIn', { name: name }), 'ok');
    }).catch(function () {
      $('pwBtn').disabled = false;
      $('pwErr').textContent = t('p_scanNetErr');
    });
  }

  /** 单场次场景：免口令自动绑定（服务端只在「唯一进行中」时允许） */
  function autoBind(id) {
    unlock(id, '').then(function (d) {
      if (d && d.ok) { applyBind(d); return; }
      // 期间又开出别的场次 → 转为要求输入口令
      clearBind();
      picking = false;
      render();
      loadSessions().then(function () { openPwModal(id); });
    }).catch(function () {
      clearBind();
      render();
    });
  }

  /** 绑定失效 / 需要重新验证：清绑定并回到选择界面 */
  function requirePick(msgKey) {
    closeStream();
    clearBind();
    picking = false;
    render();
    loadSessions();
    if (msgKey) toast(t(msgKey), 'err');
  }

  /** 场次被关闭（或已失效）：回到场次选择 */
  function onSessionClosed() {
    if (!sid) return;
    closeStream();
    clearBind();
    picking = false;
    render();
    toast(t('p_sessionClosed'), 'err');
    loadSessions();
  }

  /** 启动时决定进入哪个场次：
   *  本地已有有效绑定 → 直接沿用（刷新 / 重开页面都不再询问，也不允许改场）；
   *  无绑定 → 唯一场次自动绑定，多场并行则要求先输口令。 */
  function bootstrap() {
    var urlSid = '';
    try { urlSid = new URLSearchParams(location.search).get('s') || ''; } catch (e) { urlSid = ''; }

    if (bind && bind.sid) {
      sid = bind.sid;
      ut = bind.ut;
      pid = localStorage.getItem(pidKey(sid)) || '';
      seat = loadSeat(sid);
      render();
      ensureSeatBinding();
      startStream();
      fetchState().then(function (d) {
        if (handleAuthFail(d)) return;
        applyState(d);
      }).catch(function () { /* 断网时由 SSE 重连兜底 */ });
      return;
    }

    loadSessions().then(function (list) {
      if (!list.length) { clearBind(); render(); return; }
      if (list.length === 1) { autoBind(list[0].id); return; }

      clearBind();
      render();
      if (urlSid && list.some(function (s) { return s.id === urlSid; })) {
        openPwModal(urlSid);          // 带 ?s= 的入口：直接对准该场次索要口令
      } else {
        toast(t('p_needPw'), 'err');
      }
    });
  }

  /* ---------- 扫码识别（相机识别与手动输入共用同一套校验/入库流程） ---------- */
  function handleScannedContent(content, fromCamera) {
    $('scanErr').textContent = '';
    if (!sid) { $('scanErr').textContent = t('p_pickHint'); if (fromCamera) resumeAutoScan(); return; }
    fetch('/api/scan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content, sid: sid, ut: ut, deviceId: deviceId })
    }).then(function (r) { return r.json(); })      .then(function (d) {
        if (!d.ok) {
          if (handleAuthFail(d)) return;
          // 席位失效（被清 / 场次重建）：退回选座，而不是让玩家对着扫码卡片反复失败
          if (d.code === 'seat_required') {
            clearSeat();
            refreshSeats();
            render();
          }
          // 本局还没开始（员工端未点「开始本局」）：扫码不算数。通常是旧页面/
          // 旧状态下的操作，直接拉一次全态把它带到奖品页等待，并给一句说明。
          if (d.code === 'round_not_started') {
            $('scanErr').textContent = t('p_err_round_not_started');
            poll();
            return;
          }
          $('scanErr').textContent = window.I18N.errCode(d.code, d, 'p_err_') || t('p_scanFail');
          if (fromCamera) resumeAutoScan();
          return;
        }
      pid = d.pid;
      localStorage.setItem(pidKey(sid), pid);
      // 登录成功 → 展示规则介绍（10 秒 / 点击即关）；规则层已占用全屏时不再叠 toast
      if (!startRules(pid)) toast(t('p_welcome', { n: d.maskedId || d.pid }), 'ok');
      startStream(); // pid 变化，重连以获取 me 视角
      poll();
    }).catch(function () {
      $('scanErr').textContent = t('p_scanNetErr');
      if (fromCamera) resumeAutoScan();
    });
  }

  /* ---------- 相机扫码 ---------- */
  // 默认后置（环境）摄像头：玩家扫的是工作人员出示的码，后置镜头对焦更快、画面更清晰
  var DEFAULT_FACING = 'environment';

  /* 手动选过的镜头记在本机（设备级，不按场次区分）：
     oe_cam = { id, facing }。只在玩家点「切换摄像头」且切换成功时写入。
     优先按 deviceId 精确恢复；deviceId 会随「换设备 / 清权限 / 换域名（http↔https）」
     轮换，那时退回按朝向（front/back）恢复，最后才是默认链。 */
  var CAM_PREF_KEY = 'oe_cam';

  function loadCamPref() {
    var raw = '';
    try { raw = localStorage.getItem(CAM_PREF_KEY) || ''; } catch (e) { raw = ''; }
    if (!raw) return null;
    // 兼容纯 deviceId 的写法（手工调试或早期版本留下的值）
    if (raw.charAt(0) !== '{') return { id: raw.slice(0, 256), facing: '' };
    try {
      var d = JSON.parse(raw);
      if (!d) return null;
      var id = typeof d.id === 'string' ? d.id.slice(0, 256) : '';
      var facing = d.facing === 'back' || d.facing === 'front' ? d.facing : '';
      if (!id && !facing) return null;
      return { id: id, facing: facing };
    } catch (e) { return null; }
  }

  function saveCamPref(id, facing) {
    if (!id && !facing) return;
    try {
      localStorage.setItem(CAM_PREF_KEY, JSON.stringify({ id: id || '', facing: facing || '' }));
    } catch (e) { /* 隐私模式忽略 */ }
  }

  function clearCamPref() {
    try { localStorage.removeItem(CAM_PREF_KEY); } catch (e) { /* 忽略 */ }
  }

  /** 朝向 → facingMode 取值；认不出返回空串 */
  function facingToMode(facing) {
    if (facing === 'back') return 'environment';
    if (facing === 'front') return 'user';
    return '';
  }

  /**
   * 扫描区边长占取景框的比例。**必须与页面上画的金框一致**：
   * `.stage-frame` 的 viewBox 是 0 0 100 100、四角描在 9 / 91，即占 82%。
   * 早先写的是 0.7 —— 金框与 91 之间那一段「看得见但扫不到」：实测把码移到
   * 画面 88% 位置就永远识别不了，用户却以为自己对准了。
   */
  var QRBOX_PCT = 0.82;

  /**
   * 只让解码器找二维码。默认走 MultiFormatReader，会把条形码 / Aztec / PDF417
   * 全试一遍 —— 既慢（每帧多几轮特征检测），又平白多出误读的可能。
   * 库没导出这个枚举时退回默认行为（不传该字段）。
   */
  var QR_FORMATS = (typeof Html5QrcodeSupportedFormats !== 'undefined'
    && Html5QrcodeSupportedFormats
    && typeof Html5QrcodeSupportedFormats.QR_CODE === 'number')
    ? [Html5QrcodeSupportedFormats.QR_CODE]
    : null;

  var html5Qr = null;       // 当前 Html5Qrcode 实例
  var camActive = false;    // 相机是否已启动
  var scanHandled = false;  // 本次启动后是否已处理过扫码结果（防重复触发）
  var camSeq = 0;           // 实例序号：停止/重启时递增，用于丢弃旧实例的迟到回调
  var camSwitching = false; // 是否正在切换摄像头
  var camList = [];         // 系统可用摄像头 [{ id, label }]
  var camIndex = -1;        // 当前使用的摄像头在 camList 中的下标
  var camDeviceId = '';     // 当前摄像头设备 id（浏览器可能不返回，为空时按朝向兜底）
  var camHinted = false;    // 「无可切换摄像头」提示是否已展示过
  var camStarting = false;  // 已发起请求、尚未出画面（权限弹窗等待中 / 初始化中）
  var camAutoStarted = false; // 本个扫码阶段是否已自动启动过（失败后不自动重试，避免反复弹权限）
  var camStateKind = 'starting'; // starting | live | error
  var camErrRaw = null;     // 失败原始错误，用于切换语言后重算文案

  /** 相机状态行文案：语言切换 / 状态变化都从这里取，保证文本与状态一致 */
  function paintCamState() {
    var box = $('camState');
    if (!box) return;
    var text = '';
    if (camStateKind === 'live') text = t('p_camTip');
    else if (camStateKind === 'starting') text = t('p_camStarting');
    else if (camStateKind === 'error') text = camErrText(camErrRaw);
    box.setAttribute('data-state', camStateKind);
    var el = $('camStateText');
    if (el) el.textContent = text;
  }

  function setCamState(kind, err) {
    camStateKind = kind;
    camErrRaw = err || null;
    paintCamState();
  }

  var BACK_CAM_RE = /(back|rear|environment|後置|后置|背面)/i;
  var FRONT_CAM_RE = /(front|user|facetime|face|前置|前鏡|前镜|正面)/i;

  /** 相机异常 → 提示文案 */
  function camErrText(err) {
    var msg = (err && (err.message || err.name)) || String(err || '');
    if (/NotAllowedError|Permission|permission/i.test(msg)) return t('p_camDenied');
    if (/NotFoundError|DevicesNotFound|no.*camera|OverconstrainedError/i.test(msg)) return t('p_camNotFound');
    if (/NotReadableError|in use|busy|TrackStartError/i.test(msg)) return t('p_camBusy');
    return t('p_camUnavailable');
  }

  /** 枚举可用摄像头；枚举不可用或无权限时返回空数组（不影响主流程） */
  function listCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return Promise.resolve([]);
    return navigator.mediaDevices.enumerateDevices().then(function (list) {
      var arr = [], i;
      for (i = 0; i < list.length; i++) {
        if (list[i].kind === 'videoinput') {
          arr.push({ id: list[i].deviceId, label: list[i].label || ('Camera ' + (arr.length + 1)) });
        }
      }
      return arr;
    }).catch(function () { return []; });
  }

  /** 读取当前预览轨道真实使用的设备 id，用于把 camIndex 定位到实际镜头 */
  function activeTrackDeviceId() {
    try {
      var v = document.querySelector('#camReader video');
      var stream = v && v.srcObject;
      var track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
      var st = track && track.getSettings && track.getSettings();
      return (st && st.deviceId) || '';
    } catch (e) { return ''; }
  }

  /** 按标签猜朝向（仅用于优先切到相反镜头，猜不出就按顺序轮换） */
  function labelFacing(label) {
    if (BACK_CAM_RE.test(label || '')) return 'back';
    if (FRONT_CAM_RE.test(label || '')) return 'front';
    return '';
  }

  /** 同步「切换摄像头」按钮状态：仅在相机运行时出现，多摄像头才可点 */
  function updateCamSwitchUI() {
    var btn = $('camSwitchBtn');
    if (!btn) return;
    var multiple = camActive && camList.length >= 2;
    btn.classList.toggle('hidden', !camActive);
    btn.disabled = !multiple;
    var label = (!camActive || multiple) ? t('p_camSwitch') : t('p_camSwitchOnlyOne');
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
    btn.classList.toggle('busy', camSwitching);
  }

  /** 启动成功后探测摄像头列表，刷新按钮可用性 */
  function syncCameraList() {
    return listCameras().then(function (list) {
      camList = list;
      var id = activeTrackDeviceId();
      if (id) camDeviceId = id;
      camIndex = -1;
      for (var i = 0; i < camList.length; i++) {
        if (camList[i].id === camDeviceId) { camIndex = i; break; }
      }
      if (camIndex < 0 && camList.length === 1) camIndex = 0;
      // 玩家手动选过镜头：把记忆里的 id 刷成当前实际在用的那个（应对 deviceId 轮换），
      // 避免下次启动先白试一次已失效的 id
      var pref = loadCamPref();
      if (pref && id && id !== pref.id) {
        saveCamPref(id, pref.facing || labelFacing(camIndex >= 0 ? camList[camIndex].label : ''));
      }
      updateCamSwitchUI();
      // 单摄像头 / 无法枚举：给一次简洁提示，之后不再打扰
      if (camActive && !multipleCameras() && !camHinted) {
        camHinted = true;
        toast(t('p_camSwitchOnlyOne'));
      }
      return camList;
    });
  }

  function multipleCameras() { return camList.length >= 2; }

  /** 彻底失败：复位状态、关闭取景框并给出明确原因（不再回落成可点击按钮） */
  function failCamera(err) {
    camSeq++;
    var inst = html5Qr;
    html5Qr = null;
    camActive = false;
    camStarting = false;
    camSwitching = false;
    scanHandled = false;
    if (inst) {
      try { inst.stop(); } catch (e) { /* 忽略 */ }
      try { inst.clear(); } catch (e) { /* 忽略 */ }
    }
    $('camReader').innerHTML = '';
    $('camBox').classList.add('hidden');
    updateCamSwitchUI();
    // 原因只落在取景框下方，清掉手动输入区的旧错误，避免两处重复
    if ($('scanErr')) $('scanErr').textContent = '';
    setCamState('error', err || new Error('camera unavailable'));
  }

  /** 停止并释放当前实例（切换镜头时复用，不改变按钮文案） */
  function detachScanner() {
    camSeq++;
    var inst = html5Qr;
    html5Qr = null;
    camActive = false;
    scanHandled = false;
    if (!inst) { $('camReader').innerHTML = ''; return Promise.resolve(); }
    var p;
    try { p = inst.stop(); } catch (e) { p = null; }
    return Promise.resolve(p).catch(function () { /* 忽略 */ }).then(function () {
      try { inst.clear(); } catch (e) { /* 忽略 */ }
      $('camReader').innerHTML = '';
    });
  }

  function stopCamera() {
    camStarting = false;
    detachScanner().then(function () {
      $('camBox').classList.add('hidden');
      updateCamSwitchUI();
    });
  }

  /** 解码回调：只接受当前实例（token）的结果，切换期间的旧回调直接丢弃 */
  function onDecoded(token, text) {
    if (token !== camSeq) return;
    if (scanHandled) return;
    scanHandled = true;
    // 识别到内容先释放摄像头（省电、避免同一码被反复识别）；
    // 若这次内容校验/入库失败，resumeAutoScan() 会自动把取景拉回来
    stopCamera();
    handleScannedContent(text, true);
  }

  /** 启动相机：opts.deviceId 优先（切换镜头用），否则按 facingMode */
  function startScanner(opts) {
    opts = opts || {};
    if (typeof Html5Qrcode === 'undefined') {
      setCamState('error', new Error('Html5Qrcode not loaded'));
      return Promise.reject(new Error('Html5Qrcode not loaded'));
    }
    if (camActive) return Promise.resolve();

    camSeq++;
    var token = camSeq;
    var inst = new Html5Qrcode('camReader');
    html5Qr = inst;
    camActive = true;
    camStarting = true;
    scanHandled = false;
    // 仅记住「本次用的镜头」用于切换流程；重开相机时的首选由 startCamera 里的记忆决定
    camDeviceId = opts.deviceId || '';

    // 不在这里清 scanErr：自动重启若不慎把上一次识别失败的原因抹掉，玩家就不知道刚才发生了什么
    $('camBox').classList.remove('hidden');
    setCamState('starting');
    updateCamSwitchUI();

    var target = opts.deviceId
      ? { deviceId: { exact: opts.deviceId } }
      : { facingMode: opts.facingMode || DEFAULT_FACING };

    var scanCfg = {
      fps: 10,
      qrbox: function (vw, vh) {
        var s = Math.floor(Math.min(vw, vh) * QRBOX_PCT);
        return { width: s, height: s };
      },
      aspectRatio: 1,
      // 预览没有做镜像，每帧正反解两次纯属浪费一半算力
      disableFlip: true
    };
    if (QR_FORMATS) scanCfg.formatsToSupport = QR_FORMATS;

    return inst.start(
      target,
      scanCfg,
      function (decodedText) { onDecoded(token, decodedText); },
      function (err) {
        // 忽略每帧的常规解码失败（未对准/模糊等），只处理致命错误
      }
    ).then(function () {
      if (token !== camSeq) {           // 启动期间已被停止/替换
        try { inst.stop(); } catch (e) { /* 忽略 */ }
        return;
      }
      camStarting = false;
      // 出画面即进入扫描态：无需任何点击
      setCamState('live');
      return syncCameraList();
    }).catch(function (err) {
      // 本次启动失败：立即释放，交回调用方决定「换镜头 / 提示」
      if (token === camSeq) {
        var cur = html5Qr;
        html5Qr = null;
        camActive = false;
        camStarting = false;
        scanHandled = false;
        camSeq++;
        if (cur) {
          try { cur.stop(); } catch (e) { /* 忽略 */ }
          try { cur.clear(); } catch (e) { /* 忽略 */ }
        }
        $('camReader').innerHTML = '';
        updateCamSwitchUI();
      }
      throw err;
    });
  }

  /** 约束类失败：说明这台设备给不了这个镜头，值得换一个再试 */
  function isConstraintError(err) {
    var msg = (err && (err.name || err.message)) || String(err || '');
    return /OverconstrainedError|ConstraintNotSatisfied|NotFoundError|DevicesNotFound/i.test(msg);
  }

  /**
   * 启动相机（内部调用；界面无手动启动入口）。
   * 顺序：上次手动选的镜头（若有）→ 后置（默认）→ 前置 → 枚举到的第一个摄像头。
   * 只有「约束不满足 / 找不到设备」才继续降级；权限被拒、设备被占用这类错误
   * 换镜头也救不回来，直接给结论，避免反复弹权限框。
   */
  function startCamera() {
    if (camActive || camStarting) return;

    var steps = [];

    // 记忆里的镜头优先；取不到说明 deviceId 已失效（换设备 / 清权限 / 换域名），
    // 丢掉 id 但保留朝向，下一次尝试按朝向恢复
    var pref = loadCamPref();
    if (pref && pref.id) {
      steps.push(function () {
        return startScanner({ deviceId: pref.id }).catch(function (err) {
          if (isConstraintError(err)) {
            if (pref.facing) saveCamPref('', pref.facing);  // 留着朝向继续用
            else clearCamPref();
          }
          throw err;
        });
      });
    }
    var prefMode = pref ? facingToMode(pref.facing) : '';
    if (prefMode && prefMode !== DEFAULT_FACING) {
      steps.push(function () { return startScanner({ facingMode: prefMode }); });
    }

    steps.push(
      function () { return startScanner({ facingMode: DEFAULT_FACING }); },
      function () { return startScanner({ facingMode: 'user' }); },
      function () {
        return listCameras().then(function (list) {
          if (!list.length) throw new Error('NotFoundError: no video input');
          return startScanner({ deviceId: list[0].id });
        });
      }
    );

    var idx = 0;
    var lastErr = null;

    function tryNext() {
      if (idx >= steps.length) { failCamera(lastErr); return Promise.resolve(); }
      var step = steps[idx++];
      return Promise.resolve().then(step).catch(function (err) {
        lastErr = err;
        if (!isConstraintError(err)) { failCamera(err); return; }
        return tryNext();
      });
    }

    return tryNext();
  }

  /** 相机识别失败后自动恢复取景：仍在扫码阶段才重启，避免停在没有画面的死界面 */
  function resumeAutoScan() {
    if (picking || phase(state) !== 'unreg') return;
    camAutoStarted = false;
    autoStartCamera();
  }

  /**
   * 进入扫码页自动启动：唯一入口，由 render() 在扫码阶段调用。
   * camAutoStarted 保证失败后不会随着轮询反复弹权限；离开扫码阶段或回到前台时才重置。
   */
  function autoStartCamera() {
    if (camActive || camStarting || camAutoStarted) return;
    camAutoStarted = true;

    // 非安全上下文（http 非 localhost）或浏览器不提供 getUserMedia：直接给结论
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || window.isSecureContext === false) {
      failCamera(new Error('mediaDevices unavailable'));
      return;
    }
    startCamera();
  }

  /**
   * 切换摄像头：先彻底停掉当前实例再以目标 deviceId 重启，
   * 解码回调沿用同一套逻辑，切换期间旧的迟到回调按 token 丢弃。
   * 切换失败时回退到原镜头，保证扫码继续可用。
   */
  function toggleCamera() {
    if (camSwitching || !camActive) return;
    if (!multipleCameras()) { toast(t('p_camSwitchOnlyOne')); return; }

    var fromId = camDeviceId;
    var base = camIndex >= 0 ? camIndex : 0;
    var nextIdx = (base + 1) % camList.length;

    // 标签可辨识时优先切到相反朝向的镜头（前置 ↔ 后置）
    var curFacing = camIndex >= 0 ? labelFacing(camList[camIndex].label) : '';
    if (curFacing) {
      for (var i = 1; i < camList.length; i++) {
        var k = (base + i) % camList.length;
        if (labelFacing(camList[k].label) !== curFacing) { nextIdx = k; break; }
      }
    }
    var next = camList[nextIdx];

    camSwitching = true;
    $('scanErr').textContent = '';
    updateCamSwitchUI();

    detachScanner()
      .then(function () { return startScanner({ deviceId: next.id }); })
      .then(function () {
        camDeviceId = next.id;
        camIndex = nextIdx;
        camSwitching = false;
        // 记住这次手动选择：下次打开扫码页直接用它（切换失败时不会走到这里）
        saveCamPref(next.id, labelFacing(next.label));
        updateCamSwitchUI();
      })
      .catch(function (err) {
        // 切换失败：尽力退回原镜头，避免扫码功能中断
        detachScanner().then(function () {
          if (!fromId) { failCamera(err); return; }
          return startScanner({ deviceId: fromId }).catch(function () { failCamera(err); });
        }).then(function () {
          camSwitching = false;
          updateCamSwitchUI();
          $('scanErr').textContent = t('p_camSwitchFail');
        });
      });
  }

  $('camSwitchBtn').addEventListener('click', toggleCamera);

  /* 手动输入二维码内容 */
  $('manualBtn').addEventListener('click', function () {
    var v = $('manualInput').value.trim();
    $('scanErr').textContent = '';
    if (!v) { $('scanErr').textContent = t('p_manualEmpty'); return; }
    handleScannedContent(v);
  });

  /* ---------- 临时选择上报 ---------- */

  /** 把选择写回界面（服务端回传或本地恢复时用），不触发上报 */
  function applyPickToUI(oe, num) {
    selOE = oe;
    selNum = num == null ? null : Number(num);
    Array.prototype.forEach.call(document.querySelectorAll('.pair .opt'), function (x) {
      x.classList.toggle('sel', x.getAttribute('data-oe') === selOE);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#numGrid button'), function (x) {
      x.classList.toggle('sel', parseInt(x.getAttribute('data-n'), 10) === selNum);
    });
    applyBetLockedUI();   // 恢复出来的选择也要立刻反映到按钮可用态
  }

  /** 值真的变了才发：与「服务端已确认的值」比较，而不是与「上次发送的值」比较。
   *  这样 单→双→单 能正确发回单，重复点同一个选项则一个请求都不发。 */
  function flushDraft(force) {
    draftTimer = 0;
    if (!sid || !ut || !pid) return Promise.resolve(null);
    var d = readLocalDraft();
    if (!d) return Promise.resolve(null);
    if (!force && draftConfirmed && draftConfirmed.oe === d.oe && draftConfirmed.num === d.num) {
      return Promise.resolve(null);
    }
    if (draftSending) { draftTimer = setTimeout(flushDraft, DRAFT_DEBOUNCE_MS); return Promise.resolve(null); }

    draftSending = true;
    return fetch('/api/pick', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pid: pid, sid: sid, ut: ut, oddEven: d.oe, number: d.num, seq: d.seq })
    }).then(function (r) { return r.json(); }).then(function (res) {
      draftSending = false;
      if (!res || !res.ok) {
        // 已提交 / 已锁定：草稿没意义了，清本地，交给 state 渲染
        if (res && (res.code === 'already_submitted' || res.code === 'round_locked')) {
          dropLocalDraft();
          poll();
        }
        return res;
      }
      if (res.accepted) {
        draftConfirmed = { oe: d.oe, num: d.num };
        $('predErr').textContent = '';
      } else if (res.draft) {
        // 服务端更新（乱序/重发被拒）→ 以服务端为准
        draftConfirmed = { oe: res.draft.oe, num: res.draft.num };
        applyPickToUI(res.draft.oe, res.draft.num);
        writeLocalDraft({ oe: res.draft.oe, num: res.draft.num, seq: res.draft.seq, round: d.round });
      }
      return res;
    }).catch(function () {
      draftSending = false;
      // 网络失败：本地草稿留着，重连时 resumeDraft 会补发
      return null;
    });
  }

  /** 玩家改了一次选项：本地立刻记下，停手 DRAFT_DEBOUNCE_MS（250ms）后统一上报（连点只发最后一次）。
   *  必须立刻写本地 —— 这段时间里若来了别人的 state，resumeDraft 会拿本地和服务端比，
   *  本地不更新就会被服务端的旧草稿盖回去（手快的人会看到选项跳回去）。
   *  部分选择（只选了一项）同样上报：倒计时到点要按「当前已选内容」自动提交。 */
  function scheduleDraft() {
    if (!sid || !pid) return;
    if (!selOE && selNum == null) return;
    if (betExpired()) return;          // 已截止：服务端不再收，别白跑一趟
    writeLocalDraft({
      oe: selOE || null,
      num: selNum == null ? null : selNum,
      seq: nextDraftSeq(), round: state ? state.round : 0
    });
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(flushDraft, DRAFT_DEBOUNCE_MS);
  }

  /** 每次拿到全量快照后对齐草稿：
   *  服务端没有 / 比本地旧 → 把本地最后的选择补发一次（断线期间编辑只要求最终一致）；
   *  服务端更新 → 以服务端为准恢复界面。 */
  function resumeDraft(s) {
    if (!s || !s.me) return;
    if (s.me.submitted) { dropLocalDraft(); return; }   // 已提交（含部分提交），草稿作废
    if (s.locked) return;
    var srv = s.me.draft || null;
    var loc = readLocalDraft();
    if (loc && state && loc.round && loc.round !== state.round) { dropLocalDraft(); loc = null; }

    if (srv) draftConfirmed = { oe: srv.oe, num: srv.num };
    else draftConfirmed = null;

    if (loc && (!srv || loc.seq > srv.seq)) {
      applyPickToUI(loc.oe, loc.num);
      if (!betExpired()) flushDraft(true);   // 立即补发，不等 debounce（已截止就别发了）
      return;
    }
    if (srv && (!loc || loc.seq <= srv.seq)) {
      applyPickToUI(srv.oe, srv.num);
    }
  }

  /* ---------- 预测 ---------- */
  Array.prototype.forEach.call(document.querySelectorAll('.pair .opt'), function (b) {
    b.addEventListener('click', function () {
      if (betExpired()) return;              // 已截止：选择不再上报，界面也不让改
      var next = b.getAttribute('data-oe');
      if (next === selOE) return;            // 值没变：不重发，也不闪一下
      selOE = next;
      Array.prototype.forEach.call(document.querySelectorAll('.pair .opt'), function (x) {
        x.classList.toggle('sel', x === b);
      });
      $('predErr').textContent = '';
      applyBetLockedUI();   // 单双已选，数字也齐了才能点亮提交
      scheduleDraft();
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll('#numGrid button'), function (b) {
    b.addEventListener('click', function () {
      if (betExpired()) return;
      var next = parseInt(b.getAttribute('data-n'), 10);
      if (next === selNum) return;
      selNum = next;
      Array.prototype.forEach.call(document.querySelectorAll('#numGrid button'), function (x) {
        x.classList.toggle('sel', x === b);
      });
      $('predErr').textContent = '';
      applyBetLockedUI();   // 数字已选，单双也齐了才能点亮提交
      scheduleDraft();
    });
  });

  /**
   * 提交预测（人工点按钮 / 倒计时到点自动提交共用）。
   * 自动提交（auto=true）仍允许部分选择：oe 或 num 可以有一个是 null，按当前已选内容照发；
   * 人工提交（auto=false）要求单双与数字都选了，缺一项直接拦下（按钮本身也会是禁用的）。
   */
  function submitPrediction(oe, num, auto) {
    if (submitting || !pid || !sid) return;
    $('predErr').textContent = '';
    if (!oe && num == null) {
      if (!auto) $('predErr').textContent = t('p_selAny');
      return;
    }
    if (!auto && (!oe || num == null)) {   // 人工提交：两项必须齐全，自动提交通道不受限
      $('predErr').textContent = t('p_selBothHint');
      applyBetLockedUI();
      return;
    }
    if (betExpired() && !auto) {           // 人工点击但已截止：自动提交通道仍可走
      $('predErr').textContent = t('p_err_bet_closed');
      return;
    }
    if (draftTimer) { clearTimeout(draftTimer); draftTimer = 0; }
    submitting = true; $('predBtn').disabled = true;
    // 提交体直接带上最终选择：即使草稿请求还在路上/失败了，确认提交也不会丢值
    fetch('/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': ensureIdemKey() },
      body: JSON.stringify({
        pid: pid, sid: sid, ut: ut,
        oddEven: oe || null,
        number: num == null ? null : num
      })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok) {
        dropLocalDraft();
        clearIdemKey();
        toast(auto ? t('p_autoSubmitted') : t('p_predSubmitting'), 'ok');
        poll();
        return;
      }
      if (handleAuthFail(d)) { applyBetLockedUI(); return; }
      // 换设备/超时重试：服务端已有提交 → 按成功处理，直接把状态拉齐
      if (d.code === 'already_submitted') {
        dropLocalDraft();
        clearIdemKey();
        poll();
        return;
      }
      // 已截止 / 已锁定：服务端会在同一时刻自动提交草稿，这里直接拉状态即可
      if (d.code === 'round_locked' || d.code === 'bet_closed') {
        dropLocalDraft();
        poll();
        $('predErr').textContent = t('p_predClosed');
        $('predBtn').disabled = true;
        return;
      }
      $('predErr').textContent = window.I18N.errCode(d.code, d, 'p_err_') || t('p_predSubmitFail');
      applyBetLockedUI();
    }).catch(function () {
      // 结果未知（网络断了）：保留 idemKey，重试/重连时同 key 重放，不会重复落库
      $('predErr').textContent = t('p_scanNetErr');
      applyBetLockedUI();
    }).finally(function () { submitting = false; });
  }

  $('predBtn').addEventListener('click', function () {
    submitPrediction(selOE || null, selNum == null ? null : selNum, false);
  });

  /* ---------- 登出（清本机身份 + 通知服务端移出在场名单，保留场次绑定） ----------
   * 只清本机不够：服务端仍会把这个 pid 算进人数/大屏，直到 SSE 重连或超时。
   * 先关掉旧连接（阻止它带着旧 pid 自动重连把标记撤销），再上报离开，最后用空 pid 重连。 */
  $('logoutBtn').addEventListener('click', function () {
    if (!confirm(t('p_logoutConfirm'))) return;
    stopCamera();
    closeRules();             // 登出顺带收起规则层，避免残留遮挡
    rulesShownFor = '';       // 下次登录（重新扫码）再展示一次
    var leavingPid = pid;
    closeStream();
    if (sid && leavingPid) {
      var body = JSON.stringify({ sid: sid, ut: ut, pid: leavingPid, reason: 'logout' });
      try {
        if (!(navigator.sendBeacon && navigator.sendBeacon('/api/leave', body))) {
          fetch('/api/leave', { method: 'POST', body: body, keepalive: true });
        }
      } catch (err) { /* 上报失败也不阻塞登出：SSE 断开后不会再用旧 pid 重连 */ }
    }
    pid = '';
    localStorage.removeItem(pidKey(sid));
    selOE = null; selNum = null;
    clearPredSelection();
    state = null;
    $('logoutBtn').classList.add('hidden');
    toast(t('p_loggedOut'), 'ok');
    startStream(); // 清除 pid 后重连
    poll();
  });

  /* ---------- 切换场次：展开选择，但要真正切过去必须重新验证口令 ---------- */
  $('switchSessBtn').addEventListener('click', function () {
    stopCamera();
    picking = true;       // 不关闭当前场次连接：取消选择可原样退回
    render();
    loadSessions();
  });

  /* ---------- 口令弹层事件 ---------- */
  $('pwBtn').addEventListener('click', submitPw);
  $('pwCancel').addEventListener('click', function () {
    closePwModal();
    picking = false;   // 取消即退出选择态：有绑定则原样回到当前场次，无绑定则留在选择界面
    render();
  });
  $('pwInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); submitPw(); }
    if (e.key === 'Escape') { e.preventDefault(); $('pwCancel').click(); }
  });
  $('pwMask').addEventListener('click', function (e) {
    if (e.target === $('pwMask')) $('pwCancel').click();
  });
  $('sessCancel').addEventListener('click', function () {
    picking = false;
    render();
  });

  /* ---------- 语言切换 ---------- */
  $('langBtn').addEventListener('click', function () {
    var next = window.I18N.nextLocale();
    if (window.I18N.setLocale(next)) applyI18n();
  });

  /* ---------- 离开上报：把玩家移出实时名单/统计，不动本轮已提交的预测 ----------
     用 sendBeacon 保证页面关闭时也能发出；刷新/回前台时 SSE 重连会自动撤销该标记
     （本轮未锁定时才撤销，锁定后名单冻结）。 */
  window.addEventListener('pagehide', function (e) {
    if (e.persisted) return;              // 进 bfcache 不算离开（返回时页面原样恢复）
    if (!sid || !pid) return;
    var body = JSON.stringify({ sid: sid, ut: ut, pid: pid, reason: 'leave' });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon('/api/leave', body)) return;
    } catch (err) { /* 走下面的兜底 */ }
    try {
      fetch('/api/leave', { method: 'POST', body: body, keepalive: true });
    } catch (err) { /* 忽略 */ }
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      // 回到前台：重连 SSE 并立即对齐一次
      if (sid) { startStream(); poll(); }
      resumeRules();
      // 仍在扫码阶段则自动恢复取景：玩家可能刚在系统设置里放行了相机权限
      if (!picking && phase(state) === 'unreg') { camAutoStarted = false; autoStartCamera(); }
    } else {
      stopCamera();
      closeStream(); // 后台关闭连接，省资源；回前台时重连
      pauseRules();
    }
  });

  /* 初始化：应用语言 → 决定进入哪个场次 → 建立该场次的 SSE 连接 */
  applyI18n();
  bootstrap();
})();
