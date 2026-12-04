/**
 * 多实例在场判定（三）：数据库崩溃恢复后，不能把整场玩家判离场。
 *
 * 背景：player_presence 是 UNLOGGED 表，Postgres 崩溃恢复会把它清空
 * （已实测：`database system was not properly shut down; automatic recovery
 *  in progress` 之后表里 0 行）。而玩家本身还挂在 store 的快照里（player 行是
 * 普通表，活着）。于是「人还在、证据没了」—— 如果什么都不做，重启后的第一轮
 * 巡检会把**全场**判离场，一次库抖动就清空整场名单。
 *
 * 这里直接模拟那一刻：清空 player_presence（= 崩溃恢复的效果），
 * 然后重启实例，验证 reseedPresence() 把起点重新对齐、
 * 而在场玩家依然躲在名单里。
 *
 * 反向也要验：重启后**再也没出现**的人，仍然会被清掉 —— 兜底不能因为
 * 这次补救而失效。
 */
import test, { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetSchema, startServer, makeClient, freePort, openSse, databaseUrl,
  login, unlock, scan, startRound
} from './helpers.mjs';

const PRESENCE_TIMEOUT_MS = 5000;
const WAIT_MS = PRESENCE_TIMEOUT_MS + 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 直接清掉某场次的心跳行 —— 模拟 Postgres 崩溃恢复对 UNLOGGED 表的处理。 */
async function clearPresenceRows(sessionId) {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { Client } = req('/Users/matt/Developer/ft/node_modules/pg');
  const c = new Client({ connectionString: databaseUrl() });
  await c.connect();
  try {
    const r = await c.query('DELETE FROM player_presence WHERE session_id = $1', [sessionId]);
    assert.ok(r.rowCount >= 1, '清表前应至少有一行心跳，实际 ' + r.rowCount);
  } finally {
    await c.end().catch(() => {});
  }
}

describe('数据库崩溃恢复后：不误清全场，但真走了的仍被清', () => {
  let srv;
  let api;
  let token;
  let sid;
  let ut;

  before(async () => {
    await resetSchema();
    srv = await startServer({
      port: await freePort(),
      env: { PRESENCE_TIMEOUT_MS: String(PRESENCE_TIMEOUT_MS), BET_WINDOW_MS: '600000', INSTANCE_ID: 'recover' }
    });
    api = makeClient(srv.base);
  });

  after(async () => {
    if (srv) await srv.stop();
  });

  it('UNLOGGED 心跳表被清空 + 实例重启 → 在场玩家不被误清', async () => {
    const admin = await login(api);
    token = admin.token;
    sid = admin.sid;
    const u = await unlock(api, sid);
    ut = u.body.ut;
    assert.equal((await startRound(api, token, sid)).body.ok, true);

    const s1 = await scan(api, sid, ut, 'REC-A');
    const s2 = await scan(api, sid, ut, 'REC-B');
    assert.equal(s1.body.ok, true, 'A 登记：' + JSON.stringify(s1.body));
    assert.equal(s2.body.ok, true, 'B 登记：' + JSON.stringify(s2.body));
    const pidA = s1.body.pid;
    const pidB = s2.body.pid;

    const sseA = openSse(srv.base + '/api/stream?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidA));
    await sseA.ready;

    try {
      // A 正常在线（SSE + 轮询）；B 登记后就「消失」（不轮询、不建连接）
      let polling = true;
      const pollA = (async () => {
        while (polling) {
          await sleep(1000);
          if (!polling) return;
          await fetch(srv.base + '/api/state?sid=' + encodeURIComponent(sid)
            + '&ut=' + encodeURIComponent(ut) + '&pid=' + encodeURIComponent(pidA)).catch(() => {});
        }
      })();

      await sleep(1200);

      // ---- 模拟数据库崩溃恢复：UNLOGGED 表被清空 ----
      // 走 API 拿不到「清表」能力，所以直连库清表（等价于 Postgres 恢复后的状态）。
      // 不能复用 db.js：那边的连接池在测试进程里指向默认库，不是测试库。
      await clearPresenceRows(sid);

      const clearedBefore = (srv.log.match(/\[presence\] 心跳超时判离场/g) || []).length;

      // 重启实例：reseedPresence() 应在启动时补心跳起点。
      // 用 stop()（SIGTERM）而不是 crash()：这里模拟的是**数据库**崩溃后应用重启，
      // 应用本身有机会正常收尾。
      polling = false;
      await pollA;
      await srv.stop();

      srv = await startServer({
        port: srv.port,
        env: { PRESENCE_TIMEOUT_MS: String(PRESENCE_TIMEOUT_MS), BET_WINDOW_MS: '600000', INSTANCE_ID: 'recover-2' }
      });
      api = makeClient(srv.base);

      // 关键的时间窗：reseed 把起点挪到「重启那一刻」，所以一个超时窗内两人都安全。
      // 断言必须落在这个窗内 —— 等过 WAIT_MS（= 超时 + 4s）的话，reseed 之后
      // 谁都没再发心跳，被清是**正确**行为，测不出 reseed 有没有生效。
      // 这里只等「巡检至少跑过一轮」（约 2s 周期），确认没人在重启后立刻被清。
      await sleep(3000);

      const st = await api.get('/api/state?sid=' + encodeURIComponent(sid)
        + '&ut=' + encodeURIComponent(ut));
      assert.equal(st.body.ok, true, '重启后仍可读状态：' + JSON.stringify(st.body).slice(0, 120));
      const ids = st.body.players.map((p) => p.id);

      // 这一步是核心：重启后第一轮巡检绝不能把全场判离场
      assert.equal(ids.includes(pidA), true,
        '崩溃恢复后 A 被误判离场 —— reseedPresence 没生效，一次库抖动就清空名单');
      assert.equal(ids.includes(pidB), true,
        '崩溃恢复后 B 被误判离场 —— reseedPresence 没生效');

      const log = srv.log;
      assert.ok(log.includes('[presence] 重启后为') || log.includes('补记心跳起点'),
        '重启时应当补记心跳起点，日志里没有记录');

      const cleared = (log.match(/\[presence\] 心跳超时判离场/g) || []).length;
      assert.equal(cleared, 0, '重启后不该出现任何离场判定，实际 ' + cleared + ' 次（基线 ' + clearedBefore + '）');
    } finally {
      sseA.close();
    }
  });

  it('重启后确实不再出现的人，超时后仍会被清掉（兜底没被补救方案废掉）', async () => {
    // 承接上一个用例：A、B 被 reseed 之后谁也不在线。
    // 等到超过一个超时窗，两人都应该被判离场 —— 证明 reseed 只是挪了起点，
    // 没有把「永远不清」写进逻辑。
    await sleep(WAIT_MS + 3000);

    const st = await api.get('/api/state?sid=' + encodeURIComponent(sid)
      + '&ut=' + encodeURIComponent(ut));
    const ids = st.body.players.map((p) => p.id);

    assert.equal(ids.length, 0,
      'reseed 之后没人再上线，一个超时窗后应全部判离场，实际还剩 ' + ids.length + ' 人');
    assert.ok((srv.log.match(/\[presence\] 心跳超时判离场/g) || []).length >= 1,
      '应当发生清理，日志里没有');
  });
});
