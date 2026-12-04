/**
 * 多实例在场判定：同一场次跨实例分布时，两台实例的巡检**不能互相杀人**。
 *
 * 背景（见 docs/multi-instance-presence-fix.md §1.2）：
 * presence 目前存在进程内存里，而 sweepPresence() 的遍历范围是
 * 「本场次全部在场玩家」。于是 A 上的巡检会看到 B 上的玩家 ——
 * A 本地没有他的活跃证据，就退回 registeredAt 判他超时，直接写 leftAt。
 * 对称地 B 也会清掉 A 上的玩家。结果：两边各清一人，名单清零。
 *
 * 触发条件很窄，但一旦成立就是必然：
 *   候选场次只来自「本地 presence」或「本地 sseClients」，
 *   所以必须 A、B 上**各有至少一个玩家连接**，两台机器才会同时遍历这个场次。
 *   （只让员工端在 B 拉 state 是不会触发的 —— 实测验证过，别写错。）
 *
 * 本用例是修复的前置反证：在当前实现上必须失败。
 * 修复后（心跳落库）X、Y 都应始终在场。
 */
import test, { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetSchema, startServer, makeClient, freePort, openSse,
  login, unlock, scan, startRound, memberRef
} from './helpers.mjs';

/** 心跳超时压到 4s（服务端下限 5s，所以这里用 5s），巡检周期约 2s。
 *  留 3s 余量等巡检跑完一轮：总共等 8s。 */
const PRESENCE_TIMEOUT_MS = 5000;
const WAIT_MS = PRESENCE_TIMEOUT_MS + 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('多实例在场判定：跨实例不互杀', () => {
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
    a = await startServer({ port: portA, env: { ...env, INSTANCE_ID: 'presence-a' } });
    b = await startServer({ port: portB, env: { ...env, INSTANCE_ID: 'presence-b' } });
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

  it('A、B 各有一个玩家连接时，超时后两人都必须还在场', async () => {
    // X 归 A：登记 + SSE 连接都在 A 上
    const sx = await scan(apiA, sid, ut, 'CROSS-A');
    assert.equal(sx.body.ok, true, 'X 登记：' + JSON.stringify(sx.body));
    const pidX = sx.body.pid;
    const sseX = openSse(a.base + '/api/stream?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidX));
    await sseX.ready;

    // Y 归 B：这一条是关键 —— 只有 B 上也有玩家连接，B 才会遍历这个场次
    const sy = await scan(apiB, sid, ut, 'CROSS-B');
    assert.equal(sy.body.ok, true, 'Y 登记：' + JSON.stringify(sy.body));
    const pidY = sy.body.pid;
    const sseY = openSse(b.base + '/api/stream?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidY));
    await sseY.ready;

    assert.notEqual(pidX, pidY, '两个会员必须是不同玩家');

    // 记录巡检前的清理计数：下面失败时要能说清是「谁清了谁」
    const clearedBefore = {
      a: (a.log.match(/\[presence\] 心跳超时判离场/g) || []).length,
      b: (b.log.match(/\[presence\] 心跳超时判离场/g) || []).length
    };

    // 真实玩家端不只挂 SSE，还会持续拉 state（每帧带 pid）。这里必须模拟出来：
    // SSE 心跳是 15 秒一次，而本文件的超时压到了 5 秒 —— 只挂 SSE 的玩家在
    // 「两个心跳之间」天然没有任何证据，误判就无从区分是 bug 还是配置太紧。
    // 拉 state 同时刷新 A、B 两边的活跃证据，测的才是「跨实例判定读的是不是同一份数据」。
    let polling = true;
    const poll = async (base, pid) => {
      while (polling) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!polling) return;
        await fetch(base + '/api/state?sid=' + encodeURIComponent(sid)
          + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pid)).catch(() => {});
      }
    };
    const pollX = poll(a.base, pidX);
    const pollY = poll(b.base, pidY);

    try {
      // 期间两人的 SSE 都挂着、都在拉 state。任何一方被判离场都是错的。
      await sleep(WAIT_MS);

      const st = await apiA.get('/api/state?sid=' + encodeURIComponent(sid)
        + '&ut=' + encodeURIComponent(ut));
      assert.equal(st.body.ok, true);
      const ids = st.body.players.map((p) => p.id);

      const aCleared = (a.log.match(/\[presence\] 心跳超时判离场/g) || []).length - clearedBefore.a;
      const bCleared = (b.log.match(/\[presence\] 心跳超时判离场/g) || []).length - clearedBefore.b;
      const diag = ' | 巡检清理次数 A=' + aCleared + ' B=' + bCleared
        + '（A 清了连在 B 上的人、B 清了连在 A 上的人，两边都非零即互杀）';

      // 分开断言：能直接看出是谁被误清（修复前实测是两人都被清，名单为空）
      assert.equal(ids.includes(pidX), true,
        'X（连接在 A）被误判离场了。名单：' + JSON.stringify(ids.map((x) => x.slice(0, 8))) + diag);
      assert.equal(ids.includes(pidY), true,
        'Y（连接在 B）被误判离场了。名单：' + JSON.stringify(ids.map((x) => x.slice(0, 8))) + diag);
      assert.equal(ids.length, 2, '在场人数应为 2，实际 ' + ids.length + diag);

      // 心跳活着却有人被清 = 判定读错了数据源。两边都不该有任何清理。
      assert.equal(aCleared, 0, 'A 不该清掉连在 B 上的玩家' + diag);
      assert.equal(bCleared, 0, 'B 不该清掉连在 A 上的玩家' + diag);
    } finally {
      polling = false;
      await Promise.all([pollX, pollY]);
      sseX.close();
      sseY.close();
    }
  });
});
