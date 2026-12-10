/**
 * 多实例同时冷启动：整段 bootstrap 不能互相踩。
 *
 * 背景：`CREATE TABLE IF NOT EXISTS` 不是原子操作，所有「先查后写」的初始化也都不是。
 * 多个实例同时启动时，它们先都查「表不存在 / 没有管理员 / 没有绑定密钥」、再一起写，
 * 会落到三种事故上：
 *   - 建表撞系统目录唯一索引：duplicate key ... "pg_type_typname_nsp_index"
 *   - 建管理员撞主键：duplicate key ... "staff_account_pkey"
 *   - 各实例各生成一份 bindSecret，互相签发的令牌全部失效（不报错，更难查）
 *
 * 这是实测复现过的问题，不是理论担心：4 个实例同时启动，5 轮里每轮都有 3 个起不来
 * （15/20 失败）。Fly 的 `auto_start_machines = true` 下冷启动并发是常态，
 * 等于每次扩容都在掷骰子，而且还带着「数据库初始化失败」这种最容易误判成
 * 「库挂了」的错误信息。
 *
 * 修复：整段 bootstrap 持有会话级 advisory lock（见 db.js withInitLock，走一条独立
 * 的会话模式连接），同时绑定密钥与初始管理员在 SQL 层各自幂等。
 *
 * 本用例的意义在于「并发」二字：单个实例启动永远测不出来。
 * 所以必须在空库上同时拉起多个实例，而且要重复几轮 —— 这是概率型失败，
 * 跑一轮不足以说明问题。除了「都起来了」，还要断言没有建出第二个管理员、
 * 没有第二份绑定密钥 —— 那两种事故是静默的，只看启动成功会漏掉。
 */
import test, { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';

import { resetSchema, freePort, databaseUrl, MEMBER_ENV, ADMIN_PASSWORD, PLAYER_PASSWORD, withDb } from './helpers.mjs';

const ROUNDS = 3;
const INSTANCES = 4;

/** 启动一个实例，等它就绪；返回 { ok, log }。不抛异常，把失败留给断言统计。 */
async function bootOne(port, index, extraEnv = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl(),
      PORT: String(port),
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD,
      PLAYER_SESSION_PASSWORD: PLAYER_PASSWORD,
      ARCHIVE_TZ_OFFSET_MIN: '480',
      BET_WINDOW_MS: '600000',
      INSTANCE_ID: 'boot-race-' + index,
      ...MEMBER_ENV,
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 25000;
  for (;;) {
    if (child.exitCode != null) return { ok: false, log, child: null };
    try {
      const r = await fetch(base + '/api/sessions', { signal: AbortSignal.timeout(800) });
      if (r.ok) return { ok: true, log, child };
    } catch { /* 未就绪，继续等 */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      return { ok: false, log: log + '\n[启动超时]', child: null };
    }
    await new Promise((r) => setTimeout(r, 60));
  }
}

describe('多实例同时冷启动：建表互斥', () => {
  it(`${INSTANCES} 个实例同时启动 ${ROUNDS} 轮，每一轮都必须全部成功`, async () => {
    const failures = [];

    for (let round = 1; round <= ROUNDS; round++) {
      // 每轮都从空库开始：表已存在时 CREATE ... IF NOT EXISTS 直接跳过，根本不会竞争
      await resetSchema();

      const ports = [];
      for (let i = 0; i < INSTANCES; i++) ports.push(await freePort());

      // 关键：Promise.all —— 必须真的同时
      const results = await Promise.all(ports.map((p, i) => bootOne(p, i)));

      results.forEach((r, i) => {
        if (!r.ok) {
          // 把最能说明问题的那一行挑出来，别让断言消息变成一坨日志
          const line = r.log.split('\n').find((l) => /数据库初始化失败|duplicate key|deadlock/i.test(l));
          failures.push('第 ' + round + ' 轮实例 ' + i + '：' + (line ? line.trim() : '(无明确错误行)'));
        }
      });

      // 并发冷启动的两种「静默」事故：每个实例都建了一个管理员，或各写了一份
      // 绑定密钥（后者只有一列，但先启动实例内存里是另一份，令牌互相不认）。
      const adminCount = await withDb(async (c) =>
        (await c.query("SELECT count(*)::int AS n FROM staff_account WHERE role = 'admin'")).rows[0].n);
      const secrets = await withDb(async (c) =>
        (await c.query("SELECT value FROM app_config WHERE key = 'player_bind_secret'")).rows);

      for (const r of results) if (r.child) r.child.kill('SIGKILL');
      // 等端口释放，避免下一轮 freePort 拿到同一个
      await new Promise((r) => setTimeout(r, 400));

      assert.equal(adminCount, 1, `第 ${round} 轮建出了 ${adminCount} 个管理员（应只有 1 个）`);
      assert.equal(secrets.length, 1,
        `第 ${round} 轮 app_config 里有 ${secrets.length} 份 player_bind_secret（应只有 1 份）`);
    }

    assert.deepEqual(failures, [],
      '并发冷启动有实例起不来（withInitLock 的 advisory lock 没生效？）：\n  ' + failures.join('\n  '));
  });

  it('DB_POOL_MAX=1：初始化锁不占应用连接池，仍能启动且复用同一份绑定密钥', async () => {
    await resetSchema();

    const first = await bootOne(await freePort(), 0, { DB_POOL_MAX: '1' });
    if (first.child) first.child.kill('SIGKILL');
    assert.equal(first.ok, true, 'DB_POOL_MAX=1 时启动失败（初始化锁占用了池里唯一的连接？）：\n' + first.log);

    const secret = await withDb(async (c) =>
      (await c.query("SELECT value FROM app_config WHERE key = 'player_bind_secret'")).rows[0].value);
    assert.match(secret, /^[0-9a-f]{64}$/, '绑定密钥应是 32 字节 hex');

    // 第二个实例必须原样复用，而不是重新生成（重新生成会让第一个实例的令牌全部失效）
    await new Promise((r) => setTimeout(r, 400));
    const second = await bootOne(await freePort(), 1, { DB_POOL_MAX: '1' });
    if (second.child) second.child.kill('SIGKILL');
    assert.equal(second.ok, true, '第二个实例启动失败：\n' + second.log);

    const again = await withDb(async (c) =>
      (await c.query("SELECT value FROM app_config WHERE key = 'player_bind_secret'")).rows[0].value);
    assert.equal(again, secret, '重启不应重新生成绑定密钥');
  });
});
