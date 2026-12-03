/**
 * 扫码登录端到端测试 —— 真浏览器、真 html5-qrcode、真 Postgres。
 * ------------------------------------------------------------------
 * 为什么不用「直接 POST /api/scan」来测：
 *   那条路只验证了接口，跳过了真正容易坏的一环 —— 摄像头取景 + 二维码解码
 *   + 解码结果是否被正确交给上报流程。所以这里用 Chromium 打开玩家端，
 *   把 getUserMedia 换成一个「会播放二维码」的画布流，让前端自己去解。
 *
 * 假摄像头怎么做：
 *   addInitScript 里把 navigator.mediaDevices.getUserMedia 换成
 *   canvas.captureStream(10)，画布上循环绘制二维码模块矩阵。前端拿到的是
 *   一个货真价实的 MediaStream，解码是 html5-qrcode 自己完成的。
 *   二维码矩阵由 qrcode-generator 在 Node 侧生成后传进页面，不落图片文件。
 *
 * 依赖：
 *   - Playwright（浏览器自动化）与它下载的 Chromium。不是本仓库的运行时依赖，
 *     按需解析：PLAYWRIGHT_PATH 环境变量 → require('playwright') → require('playwright-core')。
 *     都没有时本文件整体 skip，不影响 `npm test` 的其余部分。
 *   - CHROME_PATH 可覆盖 Chromium 可执行文件（Playwright 版本与本地浏览器对不上时用）。
 *
 * 运行：
 *   npm test                          # 全部，包含本文件（缺 Playwright 时自动跳过）
 *   npm run test:scan                 # 只跑本文件（自带临时数据库）
 *
 * 关于「用哪张码」：
 *   本测试用 qrcode-generator 现场生成矩阵，不依赖任何图片文件。仓库根目录那张
 *   「測試二維碼」实测编码内容是 6669816（version 1 / EC=H / mask=4，其中 22 个模块
 *   被中心金色 Logo 与 JPEG 压缩破坏，靠 H 级纠错仍可读），但它是 555px 的位图，
 *   html5-qrcode 的取景解码路径要把它放大到约 2 倍才认得出来 —— 拿它当夹具会让
 *   测试变得依赖分辨率这个与业务无关的变量，所以这里用生成的矩阵。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import qrcode from 'qrcode-generator';
import {
  startServer, makeClient, resetSchema, ADMIN_USERNAME, ADMIN_PASSWORD
} from './helpers.mjs';

const require = createRequire(import.meta.url);

/* ---------- 1. 二维码矩阵（Node 侧生成，交给页面绘制） ---------- */
const MEMBER_NO = 'M00123';
const MASKED = '****123';

function qrMatrix(text) {
  const qr = qrcode(0, 'M');       // typeNumber 0 = 按内容自动选版本
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const cells = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) cells.push(r * n + c);
  }
  return { size: n, cells };
}

/* ---------- 2. 假摄像头（在页面里执行） ---------- */
// 注意：addInitScript 会把这个函数序列化进页面，闭包拿不到 —— 参数只能走第二个实参。
async function installFakeCamera({ size, cells, box }) {
  const md = navigator.mediaDevices;
  if (!md) return;                  // about:blank 等非安全上下文没有 mediaDevices

  const canvas = document.createElement('canvas');
  canvas.width = box;
  canvas.height = box;
  const ctx = canvas.getContext('2d');
  const quiet = 4;                  // 静区：QR 规范要求 ≥4 模块，少了解码器找不到边界
  const m = box / (size + quiet * 2);
  const draw = () => {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, box, box);
    ctx.fillStyle = '#000';
    for (const idx of cells) {
      const r = Math.floor(idx / size);
      const c = idx % size;
      // 用 ceil 收边，避免亚像素缝被 JPEG/缩放糊掉
      ctx.fillRect(Math.round((c + quiet) * m), Math.round((r + quiet) * m),
        Math.ceil(m), Math.ceil(m));
    }
  };
  draw();
  setInterval(draw, 120);

  const stream = canvas.captureStream(10);
  const track = stream.getVideoTracks()[0];
  const settings = track.getSettings.bind(track);
  track.getSettings = () => Object.assign({}, settings(), {
    deviceId: 'fake-cam', facingMode: 'user', width: box, height: box, frameRate: 10
  });
  track.applyConstraints = () => Promise.resolve();
  track.getCapabilities = () => ({ deviceId: 'fake-cam', facingMode: ['user'] });

  Object.defineProperty(md, 'getUserMedia', { configurable: true, value: async () => stream });
  Object.defineProperty(md, 'enumerateDevices', {
    configurable: true,
    value: async () => ([{ kind: 'videoinput', deviceId: 'fake-cam', label: 'Fake Camera', groupId: 'g1' }])
  });
}

/* ---------- 3. Playwright 解析（缺了就跑不了，整体 skip） ---------- */
function resolvePlaywright() {
  const tries = [process.env.PLAYWRIGHT_PATH, 'playwright', 'playwright-core'].filter(Boolean);
  for (const spec of tries) {
    try {
      return { mod: require(spec), from: spec };
    } catch { /* 换下一个 */ }
  }
  return null;
}

const PW = resolvePlaywright();
const SKIP = PW ? false
  : '未找到 Playwright。安装（npm i -D playwright && npx playwright install chromium）'
    + '或用 PLAYWRIGHT_PATH 指向已有的 playwright 包';

/* 设备标识必须匹配服务端 SEAT_DEVICE_RE：8–64 位 [A-Za-z0-9_-] */
const DEV = {
  a: 'scan-e2e-device-a',
  b: 'scan-e2e-device-b',
  c: 'scan-e2e-device-c',
  none: 'scan-e2e-device-none'
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('扫码登录：摄像头解码 → 登记 → 席位约束', { skip: SKIP }, async (t) => {
  await resetSchema();
  const srv = await startServer();
  let browser = null;

  t.after(async () => {
    if (browser) await browser.close();
    await srv.stop();
  });

  const api = makeClient(srv.base);

  /* 管理员登录 + 建一场；服务端启动时会自建 main 场，多场并行时玩家侧要口令，先关掉 */
  const login = await api.post('/api/staff-login', { username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  assert.equal(login.status, 200, '管理员登录失败：' + JSON.stringify(login.body));
  const token = login.body.token;

  const created = await api.post('/api/session-create', {
    token, name: '扫码验证场', seats: 6
  });
  assert.equal(created.status, 200, '建场次失败：' + JSON.stringify(created.body));
  const sid = created.body.sid || created.body.session.id;

  const all = await api.get('/api/sessions?token=' + token);
  for (const s of all.body.sessions || []) {
    if (s.id !== sid && s.status !== 'closed') {
      await api.post('/api/session-close', { token, sid: s.id });
    }
  }

  /* 打开玩家端：选场次（唯一场次免口令）→ 选席位 → 相机自动启动 */
  const { chromium } = PW.mod;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  });

  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, locale: 'zh-HK' });
  await ctx.grantPermissions(['camera'], { origin: srv.base });
  await ctx.addInitScript(installFakeCamera, {
    ...qrMatrix(MEMBER_NO), box: 640
  });

  const page = await ctx.newPage();
  const scans = [];
  const posted = [];
  const pageErrors = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/api/scan')) return;
    let body = null;
    try { body = await r.json(); } catch { /* 非 JSON */ }
    scans.push({ status: r.status(), body });
  });
  page.on('request', (r) => {
    if (r.url().includes('/api/scan') && r.method() === 'POST') {
      try { posted.push(JSON.parse(r.postData() || '{}')); } catch { /* 忽略 */ }
    }
  });
  page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));

  await t.test('未选席位时不进扫码页（先要求选座）', async () => {
    await page.goto(srv.base + '/?s=' + sid, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#seatGrid button[data-no]', { timeout: 15000 });
    assert.equal(await page.isVisible('#cardScan'), false, '选座前不该出现扫码卡片');
    assert.equal(scans.length, 0, '选座前不该发起 /api/scan');
  });

  let seatNo = null;
  await t.test('选好席位后自动唤起相机', async () => {
    // SSE 推送会重绘席位网格 → 用一次性求值挑空位，别持有按钮句柄
    seatNo = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('#seatGrid button[data-no]')];
      const free = btns.find((b) => !b.disabled && !/taken/.test(b.className));
      return free ? free.getAttribute('data-no') : null;
    });
    assert.ok(seatNo, '没有空闲席位');
    await page.click('#seatGrid button[data-no="' + seatNo + '"]');
    // 解码可能快得像闪一下：等「扫码页」或「已登记后的预测页」二者之一
    await page.waitForSelector('#cardScan:not(.hidden), #cardPred:not(.hidden)', { timeout: 15000 });
    assert.equal(await page.getAttribute('#camState', 'data-state'), 'live', '相机未进入取景态');
  });

  await t.test('摄像头识别二维码并完成登记', async () => {
    const deadline = Date.now() + 15000;
    while (!scans.length && Date.now() < deadline) await sleep(150);

    assert.equal(scans.length, 1, '15 秒内应恰好发生一次扫码上报');
    assert.equal(scans[0].status, 200, '/api/scan 未返回 200：' + JSON.stringify(scans[0].body));
    assert.equal(scans[0].body.maskedId, MASKED);
    assert.equal(String(scans[0].body.seatNo), String(seatNo), '登记席位与所选席位不一致');

    // 关键证据：上报内容来自画面解码，而不是手动输入
    assert.equal(posted[0] && posted[0].content, MEMBER_NO, '上报的码内容与图片不一致');
  });

  await t.test('页面切到「已登记 · 待预测」并弹出玩法说明', async () => {
    await page.waitForSelector('#cardPred:not(.hidden)', { timeout: 10000 });
    assert.equal(await page.isVisible('#cardScan'), false, '登记后不该还停在扫码页');
    assert.match(await page.textContent('#statusText'), /已登記/, '状态条未变为已登记');
    assert.equal(await page.evaluate(() => {
      const el = document.querySelector('#rulesMask');
      return !!(el && !el.classList.contains('hidden'));
    }), true, '玩法说明层未弹出');
    assert.deepEqual(pageErrors, [], '页面出现 JS 运行时错误');
  });

  await t.test('员工端同一份快照里能看到该玩家', async () => {
    const st = await api.get('/api/state?sid=' + sid + '&token=' + token);
    const p = (st.body.players || []).find((x) => x.maskedId === MASKED);
    assert.ok(p, '名单里没有该玩家：' + JSON.stringify(st.body.players));
    assert.equal(String(p.seatNo), String(seatNo));
    // 页面上不该出现明文会员号
    assert.equal(JSON.stringify(st.body).includes(MEMBER_NO), false, '接口返回了明文会员号');
  });

  /* ---------- 席位与身份的约束分支 ---------- */
  // 先关掉浏览器那场：≥2 场并行时玩家侧接口一律要求场次令牌 ut，这里只验 /api/scan 的判定
  await ctx.close();
  await api.post('/api/session-close', { token, sid });

  const s2 = await api.post('/api/session-create', { token, name: '边界验证场', seats: 6 });
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  const sid2 = s2.body.sid || s2.body.session.id;
  const seats = (await api.get('/api/seats?sid=' + sid2)).body.seats
    .filter((x) => !x.occupied).map((x) => x.no);
  assert.ok(seats.length >= 3, '空席位不足');
  const [seatA, seatB, seatC] = seats;

  let firstPid = null;

  await t.test('未选席位 → 403 seat_required', async () => {
    const r = await api.post('/api/scan', { sid: sid2, content: MEMBER_NO, deviceId: DEV.none });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'seat_required');
  });

  await t.test('已选席位 → 200 建档', async () => {
    await api.post('/api/join', { sid: sid2, deviceId: DEV.a, seatNo: seatA });
    const r = await api.post('/api/scan', { sid: sid2, content: MEMBER_NO, deviceId: DEV.a });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'known');
    assert.equal(String(r.body.seatNo), String(seatA));
    firstPid = r.body.pid;
  });

  await t.test('同码同座重扫 → 200 幂等，pid 不变', async () => {
    const r = await api.post('/api/scan', { sid: sid2, content: MEMBER_NO, deviceId: DEV.a });
    assert.equal(r.status, 200);
    assert.equal(r.body.pid, firstPid);
  });

  await t.test('同一会员换座位重扫 → 409 member_other_seat', async () => {
    await api.post('/api/join', { sid: sid2, deviceId: DEV.b, seatNo: seatB });
    const r = await api.post('/api/scan', { sid: sid2, content: MEMBER_NO, deviceId: DEV.b });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'member_other_seat');
    assert.equal(String(r.body.seatNo), String(seatA), '应回报原席位');
  });

  await t.test('同座换人扫（原玩家在场）→ 409 seat_member_conflict', async () => {
    const r = await api.post('/api/scan', { sid: sid2, content: 'M00999', deviceId: DEV.a });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'seat_member_conflict');
  });

  await t.test('原玩家登出后，同座可以换人', async () => {
    const left = await api.post('/api/leave', {
      sid: sid2, pid: firstPid, deviceId: DEV.a, reason: 'logout'
    });
    assert.equal(left.status, 200);
    const r = await api.post('/api/scan', { sid: sid2, content: 'M00999', deviceId: DEV.a });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.notEqual(r.body.pid, firstPid, '接管者应是新的身份');
  });

  await t.test('空内容 / 超长内容被拒', async () => {
    const empty = await api.post('/api/scan', { sid: sid2, content: '   ', deviceId: DEV.a });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, 'scan_empty');

    const long = await api.post('/api/scan', { sid: sid2, content: 'x'.repeat(600), deviceId: DEV.a });
    assert.equal(long.status, 400);
    assert.equal(long.body.code, 'scan_too_long');
  });

  await t.test('开奖后：新码不能入场，老玩家重扫仍幂等', async () => {
    const conf = await api.post('/api/confirm', { token, sid: sid2, number: 7, ackPending: true });
    assert.equal(conf.status, 200, '锁定失败：' + JSON.stringify(conf.body));

    await api.post('/api/join', { sid: sid2, deviceId: DEV.c, seatNo: seatC });
    const fresh = await api.post('/api/scan', { sid: sid2, content: 'M00555', deviceId: DEV.c });
    assert.equal(fresh.status, 400);
    assert.equal(fresh.body.code, 'scan_locked');

    const known = await api.post('/api/scan', { sid: sid2, content: 'M00999', deviceId: DEV.a });
    assert.equal(known.status, 200, JSON.stringify(known.body));
  });
});
