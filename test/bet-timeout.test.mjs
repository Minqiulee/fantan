/**
 * 超时分支的边界：**一项都没选的人也必须被推进到终态**。
 *
 * 背景（这次要钉死的问题）：
 *   玩家端 phase() 在「已登记、未提交」时一律渲染提交页。旧的服务端只在内存里
 *   存在草稿时才会在到期时写库（自动提交）。于是一个压根没选的人，到点之后：
 *     - 服务端没有任何写入 → 没有广播；
 *     - 客户端本地 phase 仍算成「未提交」；
 *     - 结果就是页面停在提交页，按钮灰着，玩家等到花谢，且永远不会进结果页。
 *
 * 这次修复给出的终态是 player.expired_at（「本轮已按下超时关闭」），与提交成功
 * 并列成为「已落定」的两种形态。本文件验的就是这条单向状态边。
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
let token;
let sid;
let ut;

function q(path) {
  return path + (path.includes('?') ? '&' : '?')
    + 'sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut);
}

function mine(pid) {
  return api.get(q('/api/state') + '&pid=' + encodeURIComponent(memberRef(pid)));
}

function board() {
  return api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&token=' + encodeURIComponent(token) + '&view=bigscreen');
}

async function submit(pid, oddEven, number, idemKey) {
  const r = await fetch(server.base + '/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
    body: JSON.stringify({ sid, ut, pid: memberRef(pid), oddEven, number }),
    signal: AbortSignal.timeout(15000)
  });
  return { status: r.status, body: await r.json() };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

before(async () => {
  await resetSchema();
  server = await startServer({
    databaseUrl: databaseUrl(),
    env: { INSTANCE_ID: 'i-timeout-1', BET_WINDOW_MS: String(WINDOW_MS) }
  });
  api = makeClient(server.base);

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

test('超时且一项都没选：落 expiredAt 终态，能进等待页，且不产生提交', async () => {
  const r = await resetRound(api, token, sid);
  assert.equal(r.status, 200, '开新一轮：' + JSON.stringify(r.body));
  const st = await startRound(api, token, sid);
  assert.equal(st.body.ok, true, '开始本局：' + JSON.stringify(st.body));

  assert.equal((await scan(api, sid, ut, 'X1')).body.ok, true);
  assert.equal((await scan(api, sid, ut, 'X2')).body.ok, true);

  // X1 选了但不确认；X2 什么都不选
  const p = await api.put('/api/pick', {
    sid, ut, pid: memberRef('X1'), oddEven: '双', number: 8, seq: 1
  });
  assert.equal(p.body.accepted, true, '草稿：' + JSON.stringify(p.body));

  const before = await mine('X1');
  assert.equal(before.body.me.draft.oe, '双', '前置：内存里有草稿');
  assert.equal(before.body.me.bet.open, true, '前置：这时还没到截止');

  await sleep(WINDOW_MS + GRACE_MS + 2000);

  const x2 = await mine('X2');
  assert.equal(x2.body.me.submitted, false, '没选的人不该凭空出现提交');
  assert.ok(x2.body.me.expiredAt > 0, '什么都没选的人必须落超时终态，否则会停在提交页');
  assert.equal(x2.body.me.betSettled, true, '玩家端据此离开提交页');
  assert.equal(x2.body.me.bet.open, false);

  // 玩家端 phase() 的判定口径：只有「未落定 且 窗口仍开」才停在提交页
  const wouldStayReady = !x2.body.me.betSettled && x2.body.me.bet.open;
  assert.equal(wouldStayReady, false, '超时后不得停留在提交页');

  const x1 = await mine('X1');
  assert.equal(x1.body.me.submitted, true, '有草稿的人照旧被自动提交');
  assert.equal(x1.body.me.expiredAt, null, '自动提交的人不是超时关闭');
  assert.equal(x1.body.me.oddEven, '双');

  // 大屏/员工端口径：两者必须能分开，超时关闭不能显示成「选了没确认」
  const bs = await board();
  const row = (pid) => bs.body.players.find((x) => x.id === memberRef(pid));
  assert.equal(row('X1').status, 'submitted');
  assert.equal(row('X2').status, 'expired');
  assert.equal(row('X2').expired, true);
  assert.equal(row('X2').submitted, false);

  // 终态只写一次：再等一轮也不会刷新超时时刻
  const firstExpire = x2.body.me.expiredAt;
  await sleep(1500);
  assert.equal((await mine('X2')).body.me.expiredAt, firstExpire, '超时时刻不能被反复刷新');
});

test('超时终态之后再提交：接受这一次补偿，终态转为已提交', async () => {
  // 场景：玩家倒计时最后一秒点了提交，请求在路上时服务端先一步扫到了期。
  // 这时服务端已经把他判成「超时未提交」，但客户端手里确实握着那一刻的选择。
  // 这份选择不能丢 —— 否则玩家点了提交却既没成绩、也没提示。
  const sub = await submit('X2', '单', 7, 'idem-late-x2');
  assert.equal(sub.status, 200, '超时终态应接受这一次补偿提交：' + JSON.stringify(sub.body));
  assert.equal(sub.body.ok, true);

  const s = await mine('X2');
  assert.equal(s.body.me.submitted, true);
  assert.equal(s.body.me.oddEven, '单');
  assert.equal(s.body.me.number, 7);
  assert.equal(s.body.me.expiredAt, null, '补偿提交后终态让位给「已提交」');

  // 只放行一次：交过之后就不能再改答案
  const again = await submit('X2', '双', 2, 'idem-late-x2-again');
  assert.equal(again.status, 409, '已提交就不能再改：' + JSON.stringify(again.body));
  assert.equal(again.body.code, 'already_submitted');
});

test('开奖：超时关闭不拦开奖，归档里记未参赛', async () => {
  // 再放一个「过期且没选」的人在场上，确认他不会以草稿身份挡住开奖
  assert.equal((await scan(api, sid, ut, 'X3')).body.ok, true);
  await sleep(WINDOW_MS + GRACE_MS + 2000);
  const x3 = await mine('X3');
  assert.ok(x3.body.me.expiredAt > 0, 'X3 也应被超时关闭');

  const c = await api.post('/api/confirm', { token, sid, number: 1, ackPending: true });
  assert.equal(c.status, 200, '超时关闭不产生草稿，不该拦开奖：' + JSON.stringify(c.body));

  const csv = await exportCsv(api, token, { level: 'detail' });
  const t = toTable(csv.text);
  const row = (pid) => t.records.find((r) => r['会员号'] === memberRef(pid));

  const x3row = row('X3');
  assert.ok(x3row, 'CSV 应有 X3 的明细（超时不是离场）');
  assert.equal(x3row['是否提交'], '否', '超时未选 = 未参赛');
  assert.equal(x3row['预测单双'], '');

  assert.equal(row('X2')['是否提交'], '是', '补偿提交过的人算参赛');
  assert.equal(row('X1')['预测数字'], '8', '自动提交的内容进对账');

  const locked = await mine('X3');
  assert.equal(locked.body.locked, true, '开奖后照常进结果页');
});
