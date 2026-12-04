/**
 * 多实例在场判定（二）：实例崩溃后，它留下的玩家必须被别的实例接手清理。
 *
 * 这是 presence 落库方案相对「每台实例只清自己人」方案（instanceId 归属）的
 * **核心区别**，也是那个方案被否掉的原因：
 *   归属方案下，X 归 A 管，A 崩了 B 会说「不关我事」，X 永远留在名单里 ——
 *   占着席位、人数虚高，而且因为 leftAt 还是 null，他的草稿会被自动提交、
 *   进开奖结果表和归档（一个已经不存在的玩家出现在对账数据里）。
 *
 * 落库方案下，心跳是共享数据：A 死了没有心跳进来，B 的巡检看到
 * last_seen_at 过期就把他清掉 —— 与「谁在管」无关。
 *
 * 用 crash()（SIGKILL）而不是 stop()（SIGTERM）：崩溃没有收尾机会，
 * 这正是需要兜底的场景。stop() 会让进程自然退出，测不出差别。
 */
import test, { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetSchema, startServer, makeClient, freePort, openSse,
  login, unlock, scan, startRound
} from './helpers.mjs';

const PRESENCE_TIMEOUT_MS = 5000;
/** 崩溃后要等：超时窗 + 巡检周期(约 2s) + 余量。 */
const WAIT_AFTER_CRASH_MS = PRESENCE_TIMEOUT_MS + 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('多实例在场判定：崩溃实例的玩家被接手清理', () => {
  let a;
  let b;
  let apiA;
  let apiB;
  let token;
  let sid;
  let ut;

  before(async () => {
    await resetSchema();
    const [portA, portB] = [await freePort(), await freePort()];
    const env = { PRESENCE_TIMEOUT_MS: String(PRESENCE_TIMEOUT_MS), BET_WINDOW_MS: '600000' };
    a = await startServer({ port: portA, env: { ...env, INSTANCE_ID: 'crash-a' } });
    b = await startServer({ port: portB, env: { ...env, INSTANCE_ID: 'crash-b' } });
    apiA = makeClient(a.base);
    apiB = makeClient(b.base);

    const admin = await login(apiA);
    token = admin.token;
    sid = admin.sid;
    const u = await unlock(apiA, sid);
    assert.equal(u.body.ok, true, '场次口令：' + JSON.stringify(u.body));
    ut = u.body.ut;
    assert.equal((await startRound(apiA, token, sid)).body.ok, true);
  });

  after(async () => {
    if (a) await a.stop();
    if (b) await b.stop();
  });

  it('A 崩溃后，连在 A 上的玩家应被 B 的巡检判离场', async () => {
    // X 在 A 上登记并建 SSE；Y 在 B 上（B 上有人，B 才会把该场次纳入巡检范围）
    const sx = await scan(apiA, sid, ut, 'CRASH-A');
    assert.equal(sx.body.ok, true, 'X 登记：' + JSON.stringify(sx.body));
    const pidX = sx.body.pid;
    const sseX = openSse(a.base + '/api/stream?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidX));
    await sseX.ready;

    const sy = await scan(apiB, sid, ut, 'CRASH-B');
    assert.equal(sy.body.ok, true, 'Y 登记：' + JSON.stringify(sy.body));
    const pidY = sy.body.pid;
    const sseY = openSse(b.base + '/api/stream?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidY));
    await sseY.ready;

    try {
      // Y 正常在线（模拟真实玩家端：SSE + 轮询）。
      // X 不做轮询 —— 他马上要随 A 一起消失，崩溃前那段不刷新也是真实情况。
      let polling = true;
      const pollY = (async () => {
        while (polling) {
          await sleep(1000);
          if (!polling) return;
          await fetch(b.base + '/api/state?sid=' + encodeURIComponent(sid)
            + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidY)).catch(() => {});
        }
      })();

      // 先让两人的心跳都落到库里
      await sleep(1500);

      const before = await apiB.get('/api/state?sid=' + encodeURIComponent(sid)
        + '&ut=' + encodeURIComponent(ut));
      assert.equal(before.body.players.length, 2, '崩溃前两人都在场');

      const clearedBeforeB = (b.log.match(/\[presence\] 心跳超时判离场/g) || []).length;

      // ---- A 崩溃，连在 A 上的 X 也随之消失 ----
      sseX.close();
      await a.crash();

      await sleep(WAIT_AFTER_CRASH_MS);

      const st = await apiB.get('/api/state?sid=' + encodeURIComponent(sid)
        + '&ut=' + encodeURIComponent(ut));
      assert.equal(st.body.ok, true);
      const ids = st.body.players.map((p) => p.id);

      const clearedB = (b.log.match(/\[presence\] 心跳超时判离场/g) || []).length - clearedBeforeB;

      // X 必须被清掉：这是兜底机制的立身之本
      assert.equal(ids.includes(pidX), false,
        'X（连在已崩溃的 A 上）仍留在名单里 —— 兜底失效，他的草稿会被自动提交并进归档');
      assert.equal(ids.includes(pidY), true,
        'Y（一直在线）被误判离场了。名单：' + JSON.stringify(ids.map((x) => x.slice(0, 8))));
      assert.ok(clearedB >= 1, 'B 应当接手清理崩溃实例留下的玩家，实际清理 ' + clearedB + ' 次');

      polling = false;
      await pollY;
    } finally {
      sseY.close();
    }
  });
});
