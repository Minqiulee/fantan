/**
 * 会话续期（/api/session-refresh）+ 在场心跳兜底（presence 超时判离场）。
 *
 * 钉死的契约：
 *   1. /api/state 带回 bindExpiresAt（令牌剩余有效期），无令牌时不带；
 *   2. 持有效令牌可静默换新，新令牌更长、仍绑定同一场次；
 *   3. 伪造 / 过期令牌不能续（不能绕过口令校验）；
 *   4. 场次关闭后不续（续了也没用，让玩家端走切换流程）；
 *   5. 长时间没有任何活跃证据的玩家被判离场（写 leftAt，不删行）；
 *   6. 已锁定轮次不清理（名单冻结）；有 SSE 连接的玩家不被判离场。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, makeClient, login, unlock, resetSchema, databaseUrl,
  startRound, joinSeat, newDeviceId, memberRef, openSse,
  ADMIN_PASSWORD, PLAYER_PASSWORD
} from './helpers.mjs';

// 心跳超时压到 5s（服务端下限），巡检周期 2s
const PRESENCE_TIMEOUT_MS = 5000;

let server;
let api;
let token;
let sid;
let ut;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stateQ(extra = '') {
  return '/api/state?sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut) + extra;
}

async function register(content) {
  const deviceId = newDeviceId();
  // 席位号清单不连续（1/2/3/5/6/8），交给服务端挑一个空位
  const j = await joinSeat(api, sid, ut, undefined, deviceId);
  let r0 = j;
  if (r0.status === 400 && r0.body.code === 'seat_required') {
    const seats = await api.get('/api/seats?sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut));
    const free = seats.body.seats.find((x) => !x.occupied);
    r0 = await joinSeat(api, sid, ut, free.no, deviceId);
  }
  const jj = r0;
  assert.equal(jj.status, 200, '选座：' + JSON.stringify(jj.body));
  const r = await api.post('/api/scan', { sid, ut, content, deviceId });
  assert.equal(r.body.ok, true, '登记：' + JSON.stringify(r.body));
  return { deviceId, pid: memberRef(content) };
}

async function playerState(pid) {
  const r = await api.get(stateQ('&pid=' + encodeURIComponent(pid)));
  assert.equal(r.body.ok, true, '取状态：' + JSON.stringify(r.body));
  return r.body;
}

before(async () => {
  await resetSchema();
  server = await startServer({
    databaseUrl: databaseUrl(),
    env: { INSTANCE_ID: 'i-sess-1', PRESENCE_TIMEOUT_MS: String(PRESENCE_TIMEOUT_MS), BET_WINDOW_MS: '600000' }
  });
  api = makeClient(server.base);

  const admin = await login(api, undefined, ADMIN_PASSWORD);
  token = admin.token;
  sid = admin.sid;
  const u = await unlock(api, sid, PLAYER_PASSWORD);
  assert.equal(u.body.ok, true, JSON.stringify(u.body));
  ut = u.body.ut;
});

after(async () => {
  if (server) await server.stop();
});

/* ---------------- 会话续期 ---------------- */

test('state 带回令牌剩余有效期；无令牌时不带', async () => {
  const withTok = await api.get(stateQ());
  assert.equal(withTok.body.ok, true);
  assert.ok(Number.isFinite(withTok.body.bindExpiresAt), '必须带 bindExpiresAt');
  assert.ok(withTok.body.bindExpiresAt > Date.now(), '有效期应在未来');

  const staffView = await api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&token=' + encodeURIComponent(token));
  assert.equal(staffView.body.ok, true);
  assert.equal(staffView.body.bindExpiresAt, undefined, '员工视角没有玩家令牌，不带该字段');
});

test('持有效令牌可静默续期：新令牌仍绑同一场次且更晚过期', async () => {
  const before = await api.get(stateQ());
  const oldExp = before.body.bindExpiresAt;

  const r = await api.post('/api/session-refresh', { ut });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sid, sid, '续期不能换场次');
  assert.ok(r.body.expiresAt >= oldExp, '新有效期不能比旧的更早');

  const after2 = await api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&ut=' + encodeURIComponent(r.body.ut));
  assert.equal(after2.body.ok, true, '新令牌必须能直接用');
  assert.equal(after2.body.session.id, sid);
});

test('伪造 / 缺失令牌不能续期', async () => {
  for (const bad of ['nope', '', 'a.b.c', ut + 'x']) {
    const r = await api.post('/api/session-refresh', { ut: bad });
    assert.equal(r.status, 403, '非法令牌必须拒绝：' + JSON.stringify(bad));
    assert.equal(r.body.code, 'session_need_unlock');
  }
});

test('场次关闭后不续期', async () => {
  const created = await api.post('/api/session-create', { token, name: '续期测试场', seats: 3 });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const s2 = created.body.sid;
  const u2 = await unlock(api, s2, PLAYER_PASSWORD);
  assert.equal(u2.body.ok, true);

  const ok = await api.post('/api/session-refresh', { ut: u2.body.ut });
  assert.equal(ok.status, 200, '关闭前可以续');

  await api.post('/api/session-close', { token, sid: s2 });
  const closed = await api.post('/api/session-refresh', { ut: ok.body.ut });
  assert.equal(closed.status, 409, '关闭后不能再续：' + JSON.stringify(closed.body));
  assert.equal(closed.body.code, 'session_closed');
});

/* ---------------- 在场心跳兜底 ---------------- */

test('长时间无活跃证据 → 判离场（写 leftAt，不删行）', async () => {
  await startRound(api, token, sid);

  const a = await register('P-ALIVE');
  const b = await register('P-GONE');

  // 只让 A 持续产生活跃证据（拉 state 带 pid）
  const keepAlive = setInterval(() => {
    api.get(stateQ('&pid=' + encodeURIComponent(a.pid))).catch(() => {});
  }, 1000);

  await sleep(PRESENCE_TIMEOUT_MS + 4500);
  clearInterval(keepAlive);

  const sa = await playerState(a.pid);
  const sb = await playerState(b.pid);
  const list = await api.get(stateQ());
  const ids = list.body.players.map((p) => p.id);

  assert.equal(ids.includes(a.pid), true, '持续活跃的人必须还在名单里');
  assert.equal(ids.includes(b.pid), false, '无任何证据的人应被判离场');
  // me 仍然返回（玩家行没删，只是 leftAt 有值）：重连/重扫能回到现场
  assert.ok(sa.me && sb.me, '玩家行不能被删除');
  assert.equal(sb.me.submitted, false);
});

test('有 SSE 连接的玩家不会被心跳超时误判离场', async () => {
  const c = await register('P-SSE');
  const sse = openSse(server.base + '/api/stream?sid=' + encodeURIComponent(sid)
    + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(c.pid));
  await sse.ready;

  // 不主动拉 state，只靠 SSE 心跳续命
  await sleep(PRESENCE_TIMEOUT_MS + 4500);
  const list = await api.get(stateQ());
  const ids = list.body.players.map((p) => p.id);
  sse.close();

  assert.equal(ids.includes(c.pid), true, 'SSE 心跳写成功就是活着，不能判离场：' + JSON.stringify(ids));
});

test('已锁定轮次不清理在场（名单冻结）', async () => {
  const c = await register('P-LOCKED');
  const conf = await api.post('/api/confirm', { token, sid, number: 3, ackPending: true });
  assert.equal(conf.status, 200, JSON.stringify(conf.body));

  await sleep(PRESENCE_TIMEOUT_MS + 4500);
  const list = await api.get(stateQ());
  const ids = list.body.players.map((p) => p.id);
  assert.equal(ids.includes(c.pid), true, '锁定后名单冻结，不能因为没心跳把人清掉');
});
