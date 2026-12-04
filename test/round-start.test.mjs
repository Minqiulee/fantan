/**
 * 开局流程：扫码登录 → 规则 → 奖品页等待 → 员工「开始本局」→ 提交预测。
 *
 * 钉死的契约：
 *   1. 开局前**可以**扫码登记（登录必须先于开局，否则奖品页永远到不了）；
 *      但开局前没有下注窗口（me.bet === null），不能提交 —— 抢跑由起点管控，不靠拦截登记；
 *   2. /api/start 后 started=true，所有在开局前就登记的玩家统一以开局时刻为起点；
 *   3. 开局后登记的玩家继承同一起点，而不是自己扫码那一刻；
 *   4. 重复开局是幂等的：already=true，不改起点、不加轮次；
 *   5. 已开奖的局不能再「开始」，必须走新一轮；新一轮回到未开始状态。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, makeClient, login, unlock, scan, resetSchema, databaseUrl,
  startRound, resetRound, joinSeat, newDeviceId, memberRef,
  ADMIN_PASSWORD, PLAYER_PASSWORD
} from './helpers.mjs';

const WINDOW_MS = 4000;

let server;
let api;
let token;
let sid;
let ut;

function state(pid) {
  const q = '/api/state?sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut)
    + (pid ? '&pid=' + encodeURIComponent(memberRef(pid)) : '');
  return api.get(q);
}

before(async () => {
  await resetSchema();
  server = await startServer({
    databaseUrl: databaseUrl(),
    env: { INSTANCE_ID: 'i-start-1', BET_WINDOW_MS: String(WINDOW_MS) }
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

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

test('本局未开始时：可以登记，但没有下注窗口', async () => {
  const s = await state();
  assert.equal(s.body.ok, true);
  assert.equal(s.body.started, false, '新场次默认未开始');
  assert.equal(s.body.startedAt, null);

  const deviceId = newDeviceId();
  const j = await joinSeat(api, sid, ut, 1, deviceId);
  assert.equal(j.status, 200, '选座：' + JSON.stringify(j.body));

  const r = await api.post('/api/scan', { sid, ut, content: 'S1', deviceId });
  assert.equal(r.status, 200, '开局前必须能登记（登录先于开局）：' + JSON.stringify(r.body));
  assert.equal(r.body.ok, true);

  const mine = await state('S1');
  assert.equal(mine.body.me.id, memberRef('S1'));
  assert.equal(mine.body.me.submitted, false);
  assert.equal(mine.body.me.bet, null, '开局前没有窗口，界面不显示倒计时');
});

test('开始本局：started 置位，开局前登记的玩家统一切到开局时刻', async () => {
  const started = await startRound(api, token, sid);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.ok, true);
  assert.equal(started.body.already, false);
  const startedAt = started.body.startedAt;
  assert.ok(Number.isFinite(startedAt) && startedAt > 0, '必须返回开局时间戳');

  const s = await state();
  assert.equal(s.body.started, true);
  assert.equal(s.body.round, started.body.round, '开局不换轮次');

  // 开局前就登记好的 S1，起点必须被改成开局时刻
  const mine = await state('S1');
  assert.ok(mine.body.me.bet, '开局后必须有下注窗口');
  assert.equal(mine.body.me.bet.startedAt, startedAt, '先登录的玩家起点 = 开局时刻');
  assert.equal(mine.body.me.bet.endsAt, startedAt + WINDOW_MS, '截止 = 起点 + 窗口');
  assert.equal(mine.body.me.bet.open, true);

  // 开局后再登记的人：起点同样是开局时刻，不能各自起算
  const r = await scan(api, sid, ut, 'S2');
  assert.equal(r.body.ok, true, '登记：' + JSON.stringify(r.body));
  const late = await state('S2');
  assert.equal(late.body.me.bet.startedAt, startedAt, '晚登记也继承同一起点');
});

test('重复开始本局是幂等的：already=true，起点不变', async () => {
  const before2 = await state();
  const again = await startRound(api, token, sid);
  assert.equal(again.status, 200);
  assert.equal(again.body.already, true, '第二次点必须是 already');
  const after2 = await state();
  assert.equal(after2.body.startedAt, before2.body.startedAt, '起点不能被重置');
  assert.equal(after2.body.round, before2.body.round, '不能多开一轮');
});

test('已开奖的局不能再开始，必须先开新一轮；新一轮回到未开始', async () => {
  const c = await api.post('/api/confirm', { token, sid, number: 3, ackPending: true });
  assert.equal(c.status, 200, '锁定：' + JSON.stringify(c.body));

  const late = await startRound(api, token, sid);
  assert.equal(late.status, 409, '开奖后不能开始：' + JSON.stringify(late.body));
  assert.equal(late.body.code, 'round_locked');

  const reset = await resetRound(api, token, sid);
  assert.equal(reset.status, 200, JSON.stringify(reset.body));

  const s = await state();
  assert.equal(s.body.started, false, '新一轮必须回到未开始');
  assert.equal(s.body.startedAt, null);
  assert.equal(s.body.players.length, 0);

  // 新一轮：先登记（未开局也可以），再开局 → 起点统一
  const reg = await scan(api, sid, ut, 'S3');
  assert.equal(reg.body.ok, true, '新一轮开局前也能登记：' + JSON.stringify(reg.body));
  const preStart = await state('S3');
  assert.equal(preStart.body.me.bet, null, '开局前无窗口');

  const restart = await startRound(api, token, sid);
  assert.equal(restart.body.ok, true);
  assert.ok(restart.body.startedAt > 0);
  const mine = await state('S3');
  assert.equal(mine.body.me.bet.startedAt, restart.body.startedAt);
});

test('员工端接口需要有效 token', async () => {
  const bad = await api.post('/api/start', { sid, token: 'nope' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.code, 'unauthorized');
});

/* 开局后的玩家不能被「到期」误伤：窗口还在走的时候，既不该有超时终态，
 * 也不该被自动提交（BET_WINDOW_MS 默认 10 分钟，这个文件里没有短窗口）。 */
test('窗口未到期：等一会儿也不会被判超时', async () => {
  await sleep(1200);
  const s = await state('S3');
  assert.equal(s.body.started, true, '本用例前置：S3 所在场次已开局');
  assert.equal(s.body.me.submitted, false);
  assert.equal(s.body.me.expiredAt, null, '没到提交截止就不该有超时终态');
  const wouldStayReady = !s.body.me.betSettled && s.body.me.bet.open;
  assert.equal(wouldStayReady, true, '窗口仍开着：玩家端应留在提交页');
});
