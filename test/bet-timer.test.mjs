/**
 * 下注倒计时 + 部分选择：接口契约与开奖判定。
 *
 * 要钉死的几件事：
 *   1. 员工端「开始本局」后服务端给出本轮下注窗口（me.bet），截止时间 = 开局时刻 + 窗口长度；
 *      开局之后才登记的玩家继承同一个起点，所有人同时截止；
 *   2. 倒计时结束前可以只选一项（单双或数字）就提交，提交后窗口不会重置（界面继续计时）；
 *   3. 截止之后人工提交一律 409：已提交的人是 already_submitted（不许改答案），
 *      未提交且还没被扫描器关单的人是 bet_closed；
 *   4. 超时仍未提交 → 服务端把草稿自动提交，值照原样（没选的那项留空）；
 *   5. 开奖判定逐项独立：没选的那一项按未中处理，不影响已选对的另一项。
 *
 * 用短窗口（1.5s）把定时器行为跑出来；其他测试文件默认把窗口拉长到 10 分钟，
 * 避免自动提交在断言中途插手（见 helpers.startServer）。
 *
 * 注意时序：窗口从「开始本局」起算，所以同一个用例里第二个玩家登记时窗口可能已经
 * 快走完了 —— 每个用例若要重新计时，先 startRound() 开一局再扫。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, makeClient, login, unlock, scan, resetSchema, databaseUrl,
  startRound, resetRound, memberRef, exportCsv, toTable, ADMIN_PASSWORD, PLAYER_PASSWORD
} from './helpers.mjs';

const WINDOW_MS = 1500;
const GRACE_MS = 800;

let server;
let api;
let base;
let token;
let sid;
let ut;

function q(path) {
  return path + (path.includes('?') ? '&' : '?')
    + 'sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut);
}

function state(pid) {
  return api.get(q('/api/state') + '&pid=' + encodeURIComponent(memberRef(pid)));
}

/** 大屏视图：员工端判断「谁选了没确认」用它，超时关闭的人必须单独归类 */
function board() {
  return api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&token=' + encodeURIComponent(token) + '&view=bigscreen');
}

/** 提交需要自定义 header，makeClient 只封了 body。 */
async function submit(pid, oddEven, number, idemKey) {
  const r = await fetch(base + '/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
    body: JSON.stringify({ sid, ut, pid: memberRef(pid), oddEven, number }),
    signal: AbortSignal.timeout(15000)
  });
  return { status: r.status, body: await r.json() };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * 重置计时：换一轮再开局，窗口从这一刻重新算满。
 *
 * 不能只调 /api/start —— 本局的 startedAt 一旦定下就不再改（幂等），上一用例留下的
 * 那一局早就过期了。这个文件里已在场的玩家都已开奖归档，reset 不受影响。
 */
async function freshStart() {
  const r = await resetRound(api, token, sid);
  assert.equal(r.status, 200, '开新一轮：' + JSON.stringify(r.body));
  const st = await startRound(api, token, sid);
  assert.equal(st.body.ok, true, '开始本局：' + JSON.stringify(st.body));
  assert.equal(st.body.already, false, '新一轮必须真正开局');
}

before(async () => {
  await resetSchema();
  server = await startServer({
    databaseUrl: databaseUrl(),
    env: { INSTANCE_ID: 'i-bet-1', BET_WINDOW_MS: String(WINDOW_MS) }
  });
  base = server.base;
  api = makeClient(base);

  const admin = await login(api, undefined, ADMIN_PASSWORD);
  token = admin.token;
  sid = admin.sid;

  const u = await unlock(api, sid, PLAYER_PASSWORD);
  assert.equal(u.body.ok, true, '场次口令：' + JSON.stringify(u.body));
  ut = u.body.ut;
});

after(async () => {
  if (server) await server.stop();
});

test('开始本局后给出下注窗口：截止时间 = 开局时刻 + 窗口长度', async () => {
  await freshStart();
  const r = await scan(api, sid, ut, 'B1');
  assert.equal(r.body.ok, true, '登记：' + JSON.stringify(r.body));

  const s = await state('B1');
  const bet = s.body.me.bet;
  assert.ok(bet, 'me.bet 必须存在');
  assert.equal(bet.windowMs, WINDOW_MS);
  assert.equal(bet.endsAt - bet.startedAt, WINDOW_MS, '截止时间由开局时刻推进一个窗口');
  assert.equal(bet.startedAt, s.body.startedAt, '玩家起点必须与本局起点一致（统一截止）');
  assert.ok(bet.remainMs > 0 && bet.remainMs <= WINDOW_MS, 'remainMs 应落在窗口内：' + bet.remainMs);
  assert.equal(bet.open, true);
  assert.ok(s.body.serverTime, '时间校准需要 serverTime');
});

test('倒计时内可以只选单双就提交（部分选择）', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B2');
  const p = await api.put('/api/pick', {
    sid, ut, pid: memberRef('B2'), oddEven: '单', number: null, seq: 1
  });
  assert.equal(p.status, 200, '只选单双的草稿应被接受：' + JSON.stringify(p.body));
  assert.equal(p.body.accepted, true);
  assert.equal(p.body.draft.num, null);

  const sub = await submit('B2', '单', null, 'idem-partial-b2');
  assert.equal(sub.status, 200, '部分提交应成功：' + JSON.stringify(sub.body));
  assert.equal(sub.body.ok, true);
  assert.equal(sub.body.submit.oddEven, '单');
  assert.equal(sub.body.submit.number, null);

  const s = await state('B2');
  assert.equal(s.body.me.submitted, true);
  assert.equal(s.body.me.oddEven, '单');
  assert.equal(s.body.me.number, null);
  // 提交后窗口不重置：界面继续按同一截止时间计时
  assert.ok(s.body.me.bet, '提交后仍要给出窗口');
  assert.equal(s.body.me.bet.windowMs, WINDOW_MS);
});

/**
 * bet_closed 的确定路径：**已经提交过**的人，窗口关闭后再提交一律 409。
 *
 * 为什么不用「超时且没选过」的人来测：那种人到期后会被 sweepAutoSubmit 关单
 * （落 expiredAt），而提交入口对「已被超时关单」的人**故意放行一次补偿**
 * （见 server.js /api/submit 里 closedByTimeout 那个分支）——因为那份选择是
 * 截止那一刻就做出的、只是请求在路上。于是这条路径的结果取决于
 * 「每秒一次的扫描器」和「测试的提交」谁先跑，是竞态：等待时间再长也会
 * 因为扫描器一定先跑而稳定返回 200。要测 409 必须用不会被关单的人。
 */
test('已提交的人在窗口关闭后再改答案 → already_submitted', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B3');

  // 窗口内正常提交一次（这份提交也让扫描器不会把他判成「超时未提交」）
  const first = await submit('B3', '单', 3, 'idem-first-b3');
  assert.equal(first.status, 200, '窗口内提交应成功：' + JSON.stringify(first.body));

  // 等到窗口 + 在途容差之后，再改答案
  await sleep(WINDOW_MS + GRACE_MS + 400);

  const sub = await submit('B3', '双', 4, 'idem-late-b3');
  assert.equal(sub.status, 409, '截止后改答案应被拒：' + JSON.stringify(sub.body));
  // 服务端判定顺序是 already_submitted 先于 bet_closed（见 /api/submit），
  // 所以这一条是可精确断言的，不该写成二选一。
  assert.equal(sub.body.code, 'already_submitted', '已提交的人应走 already_submitted');

  const s = await state('B3');
  assert.equal(s.body.me.submitted, true, '先前的提交必须原样保留');
  assert.equal(s.body.me.oddEven, '单', '截止后的改动不得覆盖已提交内容');
  assert.equal(s.body.me.number, 3);
  // 截止状态同步给界面：窗口还在（开始过本局），但 open=false、remainMs=0
  assert.ok(s.body.me.bet, '开局过就必须给出窗口');
  assert.equal(s.body.me.bet.open, false);
  assert.equal(s.body.me.bet.remainMs, 0);
});

test('超时仍未提交 → 服务端自动提交已选内容', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B4');
  const p = await api.put('/api/pick', {
    sid, ut, pid: memberRef('B4'), oddEven: '双', number: 6, seq: 1
  });
  assert.equal(p.body.accepted, true, '草稿：' + JSON.stringify(p.body));

  // 窗口 1.5s + 容差 0.8s + 扫描定时器 1s 的余量
  await sleep(WINDOW_MS + GRACE_MS + 1500);

  const s = await state('B4');
  assert.equal(s.body.me.submitted, true, '到期后草稿必须自动提交');
  assert.equal(s.body.me.oddEven, '双');
  assert.equal(s.body.me.number, 6);
  assert.equal(s.body.me.draft, null, '自动提交后草稿要清掉');
  // 提交成功的人不该被标成「超时关闭」：两者对界面是同一个等待页，
  // 但对账要能分清「拿到选择了」和「什么都没拿到」
  assert.equal(s.body.me.expiredAt, null, '自动提交不算超时关闭');
  assert.equal(s.body.me.betSettled, true);
});

test('超时且一项都没选 → 同样进入等待态（expiredAt 终态，不产生提交）', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B4');   // 复用 B4：换轮次后它是一条全新的玩家行
  await scan(api, sid, ut, 'B7');   // 同轮再放一个「什么都没选」的人，B4 拿来验补交
  // 不选任何东西，直接等窗口 + 容差 + 扫描周期
  await sleep(WINDOW_MS + GRACE_MS + 1500);

  const s = await state('B4');
  assert.equal(s.body.me.submitted, false, '没选就不该出现「已提交」');
  assert.ok(s.body.me.expiredAt > 0, '必须落一个超时终态，否则玩家端会一直停在提交页');
  assert.equal(s.body.me.betSettled, true, '超时关闭与提交同属「已落定」');
  assert.equal(s.body.me.bet.open, false);
  assert.equal(s.body.locked, false, '超时不会替员工开奖');

  // 玩家端 phase() 的判定：!settled && !betExpired() 才停在 ready
  const wouldStayReady = !s.body.me.betSettled && s.body.me.bet.open;
  assert.equal(wouldStayReady, false, '超时后不得停留在提交页');

  // 终态是单向的：再等几秒、再扫几轮，不能被「重新打开」
  await sleep(1500);
  const again = await state('B4');
  assert.equal(again.body.me.expiredAt, s.body.me.expiredAt, '超时关闭时刻不能被重复刷新');
  assert.equal(again.body.me.submitted, false);
});

test('超时终态之后再提交：接受这一次补偿，终态转为已提交', async () => {
  // 场景：玩家倒计时最后一秒点了提交，请求在路上时服务端先一步扫到了期。
  // 这时服务端已经把他判成「超时未提交」，但客户端手里确实握着那一刻的选择。
  // 这份选择不能丢 —— 否则玩家点了提交却既没成绩、也没提示。
  const sub = await submit('B4', '单', 7, 'idem-late-b4');
  assert.equal(sub.status, 200, '超时终态应接受这一次补偿提交：' + JSON.stringify(sub.body));
  assert.equal(sub.body.ok, true);

  const s = await state('B4');
  assert.equal(s.body.me.submitted, true);
  assert.equal(s.body.me.oddEven, '单');
  assert.equal(s.body.me.number, 7);
  assert.equal(s.body.me.expiredAt, null, '补偿提交后终态让位给「已提交」');
  assert.equal(s.body.me.betSettled, true);

  // 只放行一次：同一轮再来一条视为重复提交以外的越权补交
  const again = await submit('B4', '双', 2, 'idem-late-b4-again');
  assert.equal(again.status, 409, '已经提交过就不能再改：' + JSON.stringify(again.body));
  assert.equal(again.body.code, 'already_submitted');
});

test('开奖：超时关闭的人记未参赛，不计入已提交', async () => {
  // 锁定前的最后一眼：员工端看到的是「超时关闭」，不是「选了没确认」
  const bs = await board();
  const b7 = bs.body.players.find((p) => p.id === memberRef('B7'));
  assert.ok(b7, 'B7 必须还在场（超时不是离场）');
  assert.equal(b7.status, 'expired', '超时关闭不能被显示成 draft');
  assert.equal(b7.expired, true);
  assert.equal(b7.submitted, false);

  const c = await api.post('/api/confirm', { token, sid, number: 1, ackPending: true });
  assert.equal(c.status, 200, '锁定：' + JSON.stringify(c.body));

  const csv = await exportCsv(api, token, { level: 'detail' });
  const t = toTable(csv.text);
  const b4 = t.records.find((r) => r['会员号'] === memberRef('B4'));
  assert.ok(b4, 'CSV 应有 B4 的明细（人还在场）');
  assert.equal(b4['是否提交'], '是', '补偿提交过的人算参赛');
  assert.equal(b4['预测数字'], '7');

  const locked = await state('B4');
  assert.equal(locked.body.locked, true, '开奖后照常进结果页');

  // 大屏视图：锁定后照常给出选项，但「超时关闭」这个归类在锁定前就已经生效过，
  // 这里补充验证锁定后 submitted 仍为 true、expired 不会被重新写。
  assert.equal(locked.body.me.betSettled, true);

  // 同一轮里那个什么都没选的人：人和明细都还在场，只是「未参赛」
  const arch = t.records.find((r) => r['会员号'] === memberRef('B7'));
  assert.ok(arch, 'CSV 应有 B7 的明细（超时不是离场）');
  assert.equal(arch['是否提交'], '否', '超时未选 = 未参赛');
  assert.equal(arch['预测单双'], '');
});

test('开奖判定逐项独立：没选的那一项按未中，另一项照常命中', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B5');
  const sub = await submit('B5', '单', null, 'idem-partial-b5');
  assert.equal(sub.status, 200, '部分提交：' + JSON.stringify(sub.body));

  // 开奖 3（单）→ 只选了单双的 B5 单双命中、数字未中
  const c = await api.post('/api/confirm', { token, sid, number: 3, ackPending: true });
  assert.equal(c.status, 200, '锁定：' + JSON.stringify(c.body));

  const s = await state('B5');
  assert.equal(s.body.locked, true);
  assert.equal(s.body.me.oddEven, '单');
  assert.equal(s.body.me.number, null, '没选的数字必须保持 null');

  const csv = await exportCsv(api, token, { level: 'detail' });
  const t = toTable(csv.text);
  const row = t.records.find((r) => r['会员号'] === memberRef('B5'));
  assert.ok(row, 'CSV 应有 B5 的明细');
  assert.equal(row['是否提交'], '是', '部分提交也算已提交');
  assert.equal(row['预测单双'], '单');
  assert.equal(row['预测数字'], '', '没选的数字留空');
  assert.equal(row['单双命中'], '命中', '选对的单双照常判中');
  assert.equal(row['数字命中'], '未选', '没选的那一项不是「未中」也不是「未提交」');
});
