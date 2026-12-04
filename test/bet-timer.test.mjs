/**
 * 下注倒计时 + 部分选择：接口契约与开奖判定。
 *
 * 要钉死的几件事：
 *   1. 员工端「开始本局」后服务端给出本轮下注窗口（me.bet），截止时间 = 开局时刻 + 窗口长度；
 *      开局之后才登记的玩家继承同一个起点，所有人同时截止；
 *   2. 倒计时结束前可以只选一项（单双或数字）就提交，提交后窗口不会重置（界面继续计时）；
 *   3. 超时之后人工提交一律 409 bet_closed；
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

test('超过截止时间再提交一律 bet_closed', async () => {
  await freshStart();
  await scan(api, sid, ut, 'B3');
  // 等到「窗口 + 在途容差」之后
  await sleep(WINDOW_MS + GRACE_MS + 400);

  const sub = await submit('B3', '双', 4, 'idem-late-b3');
  assert.equal(sub.status, 409, '超时提交应被拒：' + JSON.stringify(sub.body));
  assert.equal(sub.body.code, 'bet_closed');

  const s = await state('B3');
  assert.equal(s.body.me.submitted, false, '超时但没选过任何内容 → 不产生提交');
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
