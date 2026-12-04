/**
 * 席位（seat）配置与加入流程。
 *
 * 钉死的契约：
 *   1. **席位固定为 1、2、3、5、6、8 六席**：新建场次一律物化这六行；
 *      请求里带 seats 一律忽略，不会得到别的席位数；`/api/session-seats` 已删除（404）；
 *   2. 设备第一次加入必须选中一个具体席位，绑定跟场次走；不在清单内的号
 *      （4、7 两个门店不存在的位，以及 0 / 负数 / 超界号）一律 seat_invalid；
 *   3. 同一席位不能被两台设备占用（并发抢座只有一个成功）；
 *   4. 扫码登记必须发生在已选席位的设备上，玩家记录带 seatNo；一个会员一轮只能占一个席位；
 *   5. 换轮次（reset）保留设备绑定、只清本轮会员，玩家不需要重新选座，扫码自动落回原席位。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, makeClient, login, unlock, resetSchema, databaseUrl,
  joinSeat, newDeviceId, memberRef, startRound, ADMIN_PASSWORD, PLAYER_PASSWORD
} from './helpers.mjs';

/** 固定席位号。与 lib/seats.js 的 SEAT_NOS 一致——这是刻意写死的断言基线，改席位必须改这里。 */
const FIXED_SEATS = [1, 2, 3, 5, 6, 8];

let server;
let api;
let token;
let mainSid;
let mainUt;

async function createSession(name = '席位测试') {
  const r = await api.post('/api/session-create', { token, name });
  assert.equal(r.status, 200, '新建场次：' + JSON.stringify(r.body));
  const sid = r.body.sid;
  const u = await unlock(api, sid, PLAYER_PASSWORD);
  assert.equal(u.body.ok, true, '玩家口令：' + JSON.stringify(u.body));
  return { sid, ut: u.body.ut };
}

function closeSession(sid) {
  return api.post('/api/session-close', { token, sid });
}

function seatsOf(sid, ut, deviceId) {
  return api.get('/api/seats?sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut)
    + (deviceId ? '&deviceId=' + encodeURIComponent(deviceId) : ''));
}

function scanOn(sid, ut, content, deviceId) {
  return api.post('/api/scan', { sid, ut, content, deviceId });
}

function leave(sid, ut, content) {
  return api.post('/api/leave', { sid, ut, pid: memberRef(content) });
}

before(async () => {
  await resetSchema();
  server = await startServer({ databaseUrl: databaseUrl(), env: { INSTANCE_ID: 'i-seat-1' } });
  api = makeClient(server.base);

  const admin = await login(api, undefined, ADMIN_PASSWORD);
  assert.equal(admin.ok, true, '管理员登录：' + JSON.stringify(admin));
  token = admin.token;
  mainSid = admin.sid;

  const u = await unlock(api, mainSid, PLAYER_PASSWORD);
  assert.equal(u.body.ok, true);
  mainUt = u.body.ut;
});

after(async () => {
  if (server) await server.stop();
});

test('席位固定为 1/2/3/5/6/8：新建场次一律六席，带 seats 参数也被忽略', async () => {
  const list = await api.get('/api/sessions?token=' + encodeURIComponent(token));
  const main = list.body.sessions.find((s) => s.id === mainSid);
  assert.equal(main.seatCount, 6, '默认场次固定 6 席');
  assert.equal(main.seatOccupied, 0);

  const s = await seatsOf(mainSid, mainUt);
  assert.equal(s.body.ok, true);
  assert.equal(s.body.seatCount, 6);
  assert.equal(s.body.seats.length, 6);
  assert.deepEqual(s.body.seats.map((x) => x.no), FIXED_SEATS, '席位号固定且不连续');
  assert.equal(s.body.seats.every((x) => !x.occupied), true);

  // 带任意 seats 都会被忽略：不报错、不生效，仍然是六席
  for (const ignored of [3, 1, 12, 'x', 0, 99, null]) {
    const r = await api.post('/api/session-create', { token, name: '忽略人数', seats: ignored });
    assert.equal(r.status, 200, 'seats 参数应被忽略而不是报错：' + JSON.stringify(ignored));
    assert.equal(r.body.session.seatCount, 6, '固定 6 席，实际：' + r.body.session.seatCount);
    const u = await unlock(api, r.body.sid, PLAYER_PASSWORD);
    const own = await seatsOf(r.body.sid, u.body.ut);
    assert.deepEqual(own.body.seats.map((x) => x.no), FIXED_SEATS);
    await closeSession(r.body.sid);
  }
});

test('/api/session-seats 已删除：改人数入口不存在', async () => {
  for (const seats of [1, 3, 6, 12]) {
    const r = await api.post('/api/session-seats', { token, sid: mainSid, seats });
    assert.equal(r.status, 404, '改人数接口应已删除，实际 ' + r.status);
  }
  // 接口删了，场次席位数不受影响
  const after = await seatsOf(mainSid, mainUt);
  assert.equal(after.body.seatCount, 6);
  assert.deepEqual(after.body.seats.map((x) => x.no), FIXED_SEATS);
});

test('加入必须选具体席位；占用、非法号都有确定结果', async () => {
  const { sid, ut } = await createSession();

  const a = newDeviceId();
  const b = newDeviceId();

  const noSeat = await joinSeat(api, sid, ut, undefined, a);
  assert.equal(noSeat.status, 400, '第一次加入不选座应被拒');
  assert.equal(noSeat.body.code, 'seat_required');

  const first = await joinSeat(api, sid, ut, 1, a);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.seatNo, 1);
  assert.equal(first.body.reused, false);

  const clash = await joinSeat(api, sid, ut, 1, b);
  assert.equal(clash.status, 409, '同一席位不能被第二台设备占用');
  assert.equal(clash.body.code, 'seat_taken');
  assert.equal(clash.body.seatNo, 1);

  const again = await joinSeat(api, sid, ut, 2, a);
  assert.equal(again.status, 200, '同一设备重复加入应幂等');
  assert.equal(again.body.seatNo, 1, '沿用已绑定席位，不因传了别的号而换座');
  assert.equal(again.body.reused, true);

  // 不在清单里的号：4、7 两个门店不存在的位，以及 0 / 负数 / 超界
  for (const bad of ['x', 4, 7, 0, -1, 50]) {
    const r = await joinSeat(api, sid, ut, bad, newDeviceId());
    assert.equal(r.status, 400, '清单外的席位号应被拒：' + JSON.stringify(bad));
    assert.equal(r.body.code, 'seat_invalid', '实际：' + r.body.code);
  }

  const seats = await seatsOf(sid, ut, a);
  assert.equal(seats.body.mySeat, 1, '带 deviceId 能查到本机席位');
  assert.equal(seats.body.occupied, 1);
  assert.deepEqual(seats.body.seats.map((x) => x.no), FIXED_SEATS);

  await closeSession(sid);
});

test('六个席位可全部坐满，第七台设备无处可去', async () => {
  const { sid, ut } = await createSession();
  const devices = FIXED_SEATS.map(() => newDeviceId());

  for (let i = 0; i < FIXED_SEATS.length; i++) {
    const r = await joinSeat(api, sid, ut, FIXED_SEATS[i], devices[i]);
    assert.equal(r.status, 200, '席位 ' + FIXED_SEATS[i] + ' 应可加入：' + JSON.stringify(r.body));
    assert.equal(r.body.seatNo, FIXED_SEATS[i]);
  }

  const s = await seatsOf(sid, ut);
  assert.equal(s.body.occupied, 6, '六席全部占满');
  assert.equal(s.body.seats.every((x) => x.occupied), true);

  // 换第 7 台设备：清单里每个号都被占，4 号位则根本不存在
  for (const no of FIXED_SEATS) {
    const r = await joinSeat(api, sid, ut, no, newDeviceId());
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'seat_taken');
  }
  const ghost = await joinSeat(api, sid, ut, 4, newDeviceId());
  assert.equal(ghost.status, 400, '4 号位不存在');
  assert.equal(ghost.body.code, 'seat_invalid');

  await closeSession(sid);
});

test('扫码必须在已选席位的设备上；会员与席位一一对应', async () => {
  const { sid, ut } = await createSession();
  assert.equal((await startRound(api, token, sid)).body.ok, true);

  const d1 = newDeviceId();
  const d2 = newDeviceId();

  const noDevice = await api.post('/api/scan', { sid, ut, content: 'M1' });
  assert.equal(noDevice.status, 400, '没有设备标识不能登记');
  assert.equal(noDevice.body.code, 'device_invalid');

  const unbound = await scanOn(sid, ut, 'M1', newDeviceId());
  assert.equal(unbound.status, 403, '没选席位不能登记');
  assert.equal(unbound.body.code, 'seat_required');

  assert.equal((await joinSeat(api, sid, ut, 3, d1)).status, 200);
  assert.equal((await joinSeat(api, sid, ut, 5, d2)).status, 200);

  const reg = await scanOn(sid, ut, 'M1', d1);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.seatNo, 3, '登记落在他选的席位');

  const again = await scanOn(sid, ut, 'M1', d1);
  assert.equal(again.status, 200, '同席位重复扫码幂等');
  assert.equal(again.body.seatNo, 3);

  const movedMember = await scanOn(sid, ut, 'M1', d2);
  assert.equal(movedMember.status, 409, '同一个会员不能换到别的席位');
  assert.equal(movedMember.body.code, 'member_other_seat');
  assert.equal(movedMember.body.seatNo, 3);

  const seatBusy = await scanOn(sid, ut, 'M2', d1);
  assert.equal(seatBusy.status, 409, '一个席位一轮只能坐一个会员');
  assert.equal(seatBusy.body.code, 'seat_member_conflict');
  assert.equal(seatBusy.body.seatNo, 3);

  // 原会员离开后，同席位可以换人
  assert.equal((await leave(sid, ut, 'M1')).status, 200);
  const replaced = await scanOn(sid, ut, 'M2', d1);
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.seatNo, 3);

  const back = await scanOn(sid, ut, 'M1', d1);
  assert.equal(back.status, 409, '席位被同座新玩家接走后，原玩家不能挤回来');
  assert.equal(back.body.code, 'seat_member_conflict');

  const st = await api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&ut=' + encodeURIComponent(ut));
  const bySeat = st.body.players.map((p) => [p.seatNo, p.id]);
  assert.deepEqual(bySeat, [[3, memberRef('M2')]], '状态里带出席位号（M1 已离开不出现）');
  assert.equal(st.body.seatCount, 6);
  assert.equal(st.body.seats.filter((x) => x.occupied).length, 2);

  await closeSession(sid);
});

test('换轮次保留已绑定席位，只清本轮会员', async () => {
  const { sid, ut } = await createSession();
  assert.equal((await startRound(api, token, sid)).body.ok, true);
  const d1 = newDeviceId();
  const d2 = newDeviceId();

  assert.equal((await joinSeat(api, sid, ut, 1, d1)).status, 200);
  assert.equal((await joinSeat(api, sid, ut, 2, d2)).status, 200);
  assert.equal((await scanOn(sid, ut, 'R1', d1)).status, 200);
  assert.equal((await scanOn(sid, ut, 'R2', d2)).status, 200);

  const locked = await api.post('/api/confirm', { token, sid, number: 5 });
  assert.equal(locked.status, 200, JSON.stringify(locked.body));

  const reset = await api.post('/api/reset', { token, sid });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));

  // 新一轮回到「未开始」：先确认名单已清空，再验证「开局前可登记但无窗口」
  const state = await api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&ut=' + encodeURIComponent(ut));
  assert.equal(state.body.players.length, 0, '新一轮名单清空');
  assert.equal(state.body.mySeat, null, '没登记就没有 mySeat');
  assert.equal(state.body.started, false, '新一轮回到未开始');

  const beforeStart = await scanOn(sid, ut, 'R1', d1);
  assert.equal(beforeStart.status, 200, '开局前可以登记：' + JSON.stringify(beforeStart.body));
  const preState = await api.get('/api/state?sid=' + encodeURIComponent(sid)
    + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(memberRef('R1')));
  assert.equal(preState.body.started, false);
  assert.equal(preState.body.me.bet, null, '开局前没有下注窗口');
  assert.equal((await startRound(api, token, sid)).body.ok, true);

  const seats = await seatsOf(sid, ut, d1);
  assert.equal(seats.body.mySeat, 1, 'reset 后设备仍绑定原席位');
  assert.equal(seats.body.seatCount, 6, '席位数固定，不受 reset 影响');
  assert.deepEqual(seats.body.seats.map((x) => x.no), FIXED_SEATS);
  assert.equal(seats.body.seats.filter((x) => x.occupied).length, 2);

  // 不带 seatNo 重新加入：服务端按 deviceId 找回原席位，不需要重新选
  const rejoin = await joinSeat(api, sid, ut, undefined, d1);
  assert.equal(rejoin.status, 200, JSON.stringify(rejoin.body));
  assert.equal(rejoin.body.seatNo, 1);
  assert.equal(rejoin.body.reused, true);

  const reg = await scanOn(sid, ut, 'R1', d1);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.seatNo, 1, '新一轮扫码沿用原席位');

  const wrongSeat = await scanOn(sid, ut, 'R2', d1);
  assert.equal(wrongSeat.status, 409, '同席位换人仍需先让原玩家离开');
  assert.equal(wrongSeat.body.code, 'seat_member_conflict');

  const d2Again = await joinSeat(api, sid, ut, 50, d2);
  assert.equal(d2Again.status, 200, JSON.stringify(d2Again.body));
  assert.equal(d2Again.body.seatNo, 2, '另一台设备同样沿用已绑定席位');

  assert.equal((await scanOn(sid, ut, 'R2', d2)).status, 200);

  await closeSession(sid);
});

test('并发抢同一席位只有一个设备成功', async () => {
  const { sid, ut } = await createSession();
  const devices = Array.from({ length: 5 }, () => newDeviceId());

  const results = await Promise.all(devices.map((d) => joinSeat(api, sid, ut, 1, d)));
  const ok = results.filter((r) => r.status === 200);
  const taken = results.filter((r) => r.status === 409 && r.body.code === 'seat_taken');
  assert.equal(ok.length, 1, '只能有一个赢家，实际：' + JSON.stringify(results.map((r) => r.body)));
  assert.equal(taken.length, 4);
  assert.equal(ok[0].body.occupied, 1);

  await closeSession(sid);
});
