/**
 * 多实例同时冷启动：建表不能互相踩。
 *
 * 背景：`CREATE TABLE IF NOT EXISTS` 不是原子操作。多个实例同时启动时，
 * 它们先都查「表不存在」、再一起建，其中一个会在系统目录的唯一索引上撞车：
 *   duplicate key value violates unique constraint "pg_type_typname_nsp_index"
 *
 * 这是实测复现过的问题，不是理论担心：4 个实例同时启动，5 轮里每轮都有 3 个起不来
 * （15/20 失败）。Fly 的 `auto_start_machines = true` 下冷启动并发是常态，
 * 等于每次扩容都在掷骰子，而且还带着「数据库初始化失败」这种最容易误判成
 * 「库挂了」的错误信息。
 *
 * 修复：initDb 全程持有会话级 advisory lock（见 db.js withInitLock）。
 *
 * 本用例的意义在于「并发」二字：单个实例启动永远测不出来。
 * 所以必须在空库上同时拉起多个实例，而且要重复几轮 —— 这是概率型失败，
 * 跑一轮不足以说明问题。
 */
import test, { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';

import { resetSchema, freePort, databaseUrl, MEMBER_ENV, ADMIN_PASSWORD, PLAYER_PASSWORD } from './helpers.mjs';

const ROUNDS = 3;
const INSTANCES = 4;

/** 启动一个实例，等它就绪；返回 { ok, log }。不抛异常，把失败留给断言统计。 */
async function bootOne(port, index) {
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
      ...MEMBER_ENV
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

      for (const r of results) if (r.child) r.child.kill('SIGKILL');
      // 等端口释放，避免下一轮 freePort 拿到同一个
      await new Promise((r) => setTimeout(r, 400));
    }

    assert.deepEqual(failures, [],
      '并发冷启动有实例起不来（initDb 的 advisory lock 没生效？）：\n  ' + failures.join('\n  '));
  });
});
