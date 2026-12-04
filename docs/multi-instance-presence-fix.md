# 多实例下的在场判定：问题诊断与修复方案

> 目标读者：后续接手这块代码的人。
>
> **结论先行**：这不是理论风险，已经实测复现——同一场次在 A、B 两个实例上各有玩家时，两台机器的巡检会**互相把对方实例上的玩家判为离场**，一个超时周期后名单清零。修复要点只有一句：把「在场判定」从进程内存搬到 Postgres，让判定和实例数量无关。

---

## 一、问题诊断

### 1.1 现状实现

在场判定围绕一个**进程内**的 Map：

```js
// server.js
const presence = new Map();   // sid -> Map(pid -> 最后活跃时刻)
```

活跃证据有两条写入路径：

| 证据来源 | 写入点 |
|---|---|
| SSE 心跳写成功 | `handleStream` 的 `client.heartbeat` 定时器 |
| 带 pid 的 `/api/state` | `/api/state` 处理器里的 `touchPresence()` |

巡检 `sweepPresence()` 每隔 `PRESENCE_TIMEOUT_MS / 6`（默认 15 秒）跑一次：

1. 候选场次 = 本地 `presence` 有记录的场次 ∪ 本地有 SSE 连接的场次
2. 遍历该场次 `session.players`
3. 本地 SSE 还连着的 pid 直接豁免
4. 否则取 `max(presence记录, registeredAt)` 作为「最后证据时刻」，超过 `PRESENCE_TIMEOUT_MS`（默认 90 秒）就写 `leftAt`

### 1.2 失效场景（已实测复现）

**触发条件**：同一场次在 A、B 两个实例上**各有玩家**。

前置条件为什么必须这样：`sweepPresence()` 的候选场次只来自本地 `presence` 和本地 `sseClients`。所以单实例、或「场次只在一个实例上有人」时不会触发。但只要两个实例各有一个玩家，两台机器就会同时对这个场次做全量遍历。

**实测结果**（`PRESENCE_TIMEOUT_MS=6000`，A/B 双进程同一库）：

```
X(A)=m_6df5fc5f  Y(B)=m_a257c5ce
两个都在各自实例上保持 SSE，心跳各自刷新本地…
--- 结果 ---
名单人数: 0
X 仍在: false
Y 仍在: false
B 的清理日志: [presence] 心跳超时判离场 1 人
A 的清理日志: [presence] 心跳超时判离场 1 人
```

**两个人都被踢了**，名单清零。逐条走一遍：

1. X 的 SSE 在 A、Y 的 SSE 在 B，各自心跳正常，两边的连接都活着
2. A 的 `sweepPresence()` 遍历到该场次（因为 X 让 A 有了候选资格），看到 `session.players` 里的 X 和 Y
   - X：A 的 `sseClients` 里有他 → 豁免
   - Y：A 的 `presence` 里没有他、A 的 `sseClients` 里也没有他 → 走 `registeredAt` 兜底
3. Y 的 `registeredAt` 早已超过 6 秒 → A 把 Y 写 `leftAt`
4. 对称地，B 把 X 写 `leftAt`
5. 两人都从名单里消失，而他们的 SSE 连接都还活着、心跳都在正常发送

这不是「极端时序」，是**稳态下的必然结果**：只要场次跨实例分布，超过一个超时周期就会互相清空。

**危害**：

- 员工端人数骤降、席位显示空出（实际人还在）
- 玩家提交时被拒（`leftAt` 已置位），提示「本轮已结束」之类，玩家一脸茫然
- 若此时开奖，两人的成绩不在名单里，**直接丢失一局成绩**

**为什么之前没发现**：`fly.toml` 是 `min_machines_running = 0` + `auto_start_machines = true`，日常单机运行看起来一切正常。只有真正扩到两台、且玩家分散连接时才会暴露，而那一刻没有任何日志会把「判定用错了数据源」指出来。

### 1.3 同源问题

同一个「进程内状态」问题还有两处，一并列出以免只修一半：

| 状态 | 位置 | 多实例后果 |
|---|---|---|
| `presence` | `server.js` | 误判离场（本文重点） |
| `draftStore` / `draftSeqStore` | `server.js` | 已通过 `publishDrafts` 经 LISTEN/NOTIFY 复制，**基本安全**；但通知丢失时靠玩家重连补发，属于最终一致 |
| `submitReceipts` | `server.js` | 幂等回执只在接收实例上生效；请求打到另一台会走「已提交」判定，**行为正确但错误码不同**（`replay` vs `already_submitted`），不影响正确性 |

结论：只有 `presence` 需要真正搬家。

---

## 二、修复方案

### 2.1 方案选型

| 方案 | 做法 | 评估 |
|---|---|---|
| **A. 心跳落库**（推荐） | 新建轻量表 `player_presence`，每次心跳 `UPSERT` 一行 | 判定与实例无关；写入是单行小写；与现有 `auth_throttle` 完全同构 |
| B. 心跳走 PUB/SUB 广播 | 每个实例把本地活跃时间发布出去 | 通知是「尽力而为」，丢了就是误判；每秒一次广播 × 玩家数，通道压力大。**否决** |
| C. 让 SSE 连接带实例归属，巡检只清本地 | presence 里加 `instanceId`，只清自己的 | 简单，但实例崩溃时它的玩家永远不被清理（正是兜底要解决的场景）。加实例状态表 + 交接的加强版同样否决，实测见 §2.1.1。**否决** |
| D. 不清理，只在大屏标「疑似离线」 | 不改 `leftAt` | 违背兜底初衷（员工端人数虚高、席位假占用）。**否决** |

选 **A**。理由：判定必须发生在共享存储上，否则任何「哪台实例看到了什么」的逻辑都会退化成脑裂。

### 2.1.1 「instance 归属 + 交接」加强版的评估（否决）

有人提过一个更完整的形态：presence 里记 `instanceId`，每个实例只清自己负责的人；再加一张实例状态表持久化实例心跳；实例启停时按这张表确认存活并交接用户。它看起来补上了 C 的短板（崩溃没人清），但修补方向是错的。**结论：不采用。**

#### 实测：崩溃实例的用户，现在是被「误判」救回来的

双实例同库，X 连 A、Y 连 B，`PRESENCE_TIMEOUT_MS=5000`，然后 `kill -9` 掉 A（等价于 OOM / 机器回收 / 网络分区）：

```
初始名单: [ '****H-A', '****H-B' ]
--- kill -9 实例 A ---
 5s 名单: ["****H-A","****H-B"] | B清理次数: 0
 6s 名单: ["****H-B"]           | B清理次数: 1
```

B 不认识 X 的活跃证据，退回 `registeredAt` 把他判了离场。**这个「缺陷」正好是崩溃场景下唯一的清理路径。** 加上 `instanceId` 归属之后，B 会判断「X 归 A 管，不关我事」并跳过——A 已经死了，于是 X 永远不被清理。

#### 三个问题

**1. 滞留不可自愈，误清可自愈。** 失败代价严重不对称：

| 失败方向 | 后果 | 能否自愈 |
|---|---|---|
| 误清（现状） | 玩家暂时从名单消失 | **能**。SSE 重连或带 pid 的请求会撤销 `leftAt`（`needsLeaveRevoke`），前端 EventSource 天然会重连 |
| 滞留（归属方案） | 玩家占着席位、人数虚高 | **不能**。只能等员工点「开始新一轮」 |

而且滞留会污染数据：`leftAt == null` 是在场、计数、自动提交、归档的唯一口径（`presentPlayers` / `sweepAutoSubmit` / 归档明细都读它）。一个崩溃离开的人留在名单里，会被自动提交草稿、进入开奖结果表和归档——**一个已经不存在的玩家出现在对账数据里**。

**2. 方案自相矛盾。** 归属要成立，前提是「玩家 → 实例」映射准确。但映射必然过期：崩溃、LB 重分配、实例重启都不通知任何人。所以任何正确实现都必须保留超时兜底。而**一旦保留超时兜底，判定就与归属无关了**——归属只剩一个作用：决定谁有权清。这个限制在崩溃场景下会直接关掉清理。

**3. 与服务架构不匹配。** `fly.toml` 是 `min_machines_running = 0` + `auto_stop_machines = 'stop'`：实例本来就是随时停启的短命计算单元，不是长期「住户」。停机交接在这种架构下不是边缘路径而是常态路径，且 `shutdown()` 目前只关 server / pubsub / pool，不做任何用户清理——交接要新写，还必须在 drain 窗口内完成一次批量写。

更关键的是**交接本身就是多余的**：实例停掉后玩家浏览器的 SSE 会自动重连到另一台，新实例收到连接就 `touchPresence`，自然接管。归属应当跟着连接走，而不是跟着进程走。强行交接反而制造一次多余的写和一次名单抖动。

#### 可以留下的部分

实例状态表本身有价值，但用途不是「归用户」：

- **运维可见性**：现在多实例出问题，很难判断是几台在跑、谁在处理哪个场次。
- **启动互斥**：见 §2.8，**已实现**（`pg_advisory_lock` 包住 `initDb`）。
- 若做状态表，只用于「谁在跑」，**不要让在场判定读它**。

### 2.2 表设计

```sql
CREATE UNLOGGED TABLE IF NOT EXISTS player_presence (
  session_id  TEXT    NOT NULL,
  player_id   TEXT    NOT NULL,   -- 会员号盲索引 ref（与 player.id 同口径）
  last_seen_at BIGINT NOT NULL,   -- 最后活跃时刻（毫秒）
  PRIMARY KEY (session_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_player_presence_seen
  ON player_presence (last_seen_at);
```

要点：

- **不放会员号明文**，用 `player.id` 同款 ref，与全库口径一致
- 主键就是查询条件，`UPSERT` 走主键索引，单次写入是 O(1)
- 不需要 `left_at`：离开与否仍然只看 `player.left_at`，这张表只回答「谁最近还活着」
- 不需要版本号：这是一份「观测值」，不参与 `session.version` 的 CAS
- 索引建在 `last_seen_at` 上（不带 session_id 前缀）：巡检的清理是全局按时间删，
  而按场次取活跃证据走的是主键前缀，两者各用各的

#### 为什么是 UNLOGGED

这份数据是**可重建的派生状态**，不是业务事实：玩家真实的在场事实是他「现在还在发心跳」，
表只是它的镜像。由此：

- 心跳是整个系统写入最密的操作（100 人 × 每 30 秒），普通表每次都要写 WAL 并 fsync，
  为一份可重建的数据付持久化代价不合理；UNLOGGED 直接跳过 WAL
- 代价是**崩溃恢复后 PostgreSQL 会清空 UNLOGGED 表**。这一点已实测确认：

  ```
  写入 UNLOGGED 表 2 行 → SIGKILL postmaster → 重启
  日志: database system was not properly shut down; automatic recovery in progress
  恢复后: count(*) = 0
  ```

- 所以必须配套 `reseedPresence()`（见 §2.4.1），否则一次库抖动会让全场被误判离场

### 2.4.1 崩溃恢复后的补救：reseedPresence

UNLOGGED 表被清空的那一刻，`player` 行还在（普通表），所以状态是「人还在、证据没了」。
不做处理的话，重启后第一轮巡检会把**全场在场玩家**判离场 —— 比不清理更糟。

处理方式：启动时（`initDb` 之后、巡检定时器之前）给所有「未锁定轮次、`leftAt == null`」
的玩家写一条当下时间的心跳，把起点重新对齐到「现在」。

这不是掩盖问题：真的已经离开的人不会再有心跳进来，一个超时窗后照样被清掉，
兜底并未失效（`test/presence-reseed.test.mjs` 的第二条用例专门钉住这一点）。

### 2.3 写入：节流后再落库

**不能每一次心跳都写库。** 玩家端每隔几秒就会发一次带 pid 的 state，全场 100 人叠起来
就是每秒几十次单行写。节流窗口的取法有一条硬约束，踩过一次坑：

> **节流窗口必须明显小于 SSE 心跳周期（15 秒）。**
> 证据点的实际密度 = `min(节流窗口, 心跳周期)`。窗口一旦 ≥ 15 秒，每个心跳都被上一跳
> 挡掉，表里就只剩「建连那一刻」一个点 —— 实测：节流窗口写成 `超时/3 = 1.6s` 时表不动，
> 写成 `超时/3 = 30s`（默认 90s 超时）时 6.5 秒后 `last_seen_at` 依然不动。

默认取 `min(超时/3, 心跳/2)`，两种配置下超时窗内都至少有 2~3 个证据点：

| PRESENCE_TIMEOUT_MS | 节流窗口 | 证据点/窗 |
|---|---|---|
| 90s（默认） | 7.5s | 12 |
| 5s（测试用） | 1.6s | 3 |

做法：

```js
// 每个 pid 在进程内记住「上次真正写库的时刻」，两次写库间隔 >= PRESENCE_WRITE_INTERVAL_MS
const lastFlush = new Map();   // `${sid}\u0000${pid}` -> Date.now()

function touchPresence(sid, pid) {
  if (!sid || !pid) return;
  const key = sid + '|' + pid;
  const now = Date.now();
  if (now - (lastFlush.get(key) || 0) < PRESENCE_WRITE_INTERVAL_MS) return;
  lastFlush.set(key, now);
  // fire-and-forget：心跳写失败不能影响 SSE 本身
  db.touchPresence(sid, pid, now).catch((e) => {
    lastFlush.delete(key);           // 失败就让下一次立刻重试
    console.error('[presence] 写库失败 sid=' + sid + ':', e && e.message);
  });
}
```

`db.touchPresence`：

```sql
INSERT INTO player_presence (session_id, player_id, last_seen_at)
VALUES ($1, $2, $3)
ON CONFLICT (session_id, player_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
WHERE player_presence.last_seen_at < EXCLUDED.last_seen_at;
```

`WHERE` 子句防止乱序覆盖：两次写入并发时，旧时间戳不会盖掉新的。

> 写库节流后的实际负载：一个 100 人场次，每 7.5 秒最多 100 次单行 UPSERT ≈ 13 次/秒。
> 对比现有 `commitSnapshot` 每次写**整场快照**（几百行 unnest），这是两个数量级的差异。

**另一条硬约束**：`PRESENCE_TIMEOUT_MS` 必须明显大于 SSE 心跳周期。
只挂着 SSE、不轮询的玩家，唯一证据就是 15 秒一次的心跳；超时若压到 5 秒，
他在两个心跳之间天然「没有证据」，误判就无从区分是 bug 还是配置太紧。
服务启动时会检查这一点并打警告（默认 90s vs 15s 有 6 倍余量，安全）。

### 2.4 巡检：只看库，不看本地

`sweepPresence()` 改成纯数据库判定：

```js
async function sweepPresence() {
  const now = Date.now();
  const cutoff = now - PRESENCE_TIMEOUT_MS;

  // 1. 候选场次：所有 open 场次 + 本地还有连接的场次（本地有连接说明这台机器
  //    有必要参与，但判定依据完全来自库）
  const sids = await store.list().then((l) => l.filter((s) => s.status === 'open').map((s) => s.id));

  for (const sid of sids) {
    const out = await store.mutate(sid, (s) => {
      if (s.number != null) return { skip: true, result: { pids: [] } };  // 锁定即冻结
      const pids = [];
      for (const p of Object.values(s.players)) {
        if (p.leftAt != null) continue;
        // 无活连接才继续判：有本地 SSE 连接的人一律豁免（只让判定更保守）
        if (connected.has(p.id)) continue;
        // 最后证据：库里的 last_seen_at；没有记录就退回登记时刻
        const dbSeen = presenceSeen.get(p.id);
        const seen = dbSeen != null ? dbSeen : (Number(p.registeredAt) || 0);
        if (!seen || now - seen <= PRESENCE_TIMEOUT_MS) continue;
        p.leftAt = now;
        pids.push(p.id);
      }
      ...
    });
  }
}
```

`presenceSeen` 是「在 `mutate` 之前先查好的一张 Map」，需要一次性批量查出来（避免 N+1）：

```sql
SELECT player_id, last_seen_at FROM player_presence
WHERE session_id = $1 AND last_seen_at > $2;   -- $2 = cutoff
```

查「还活着的人」，比查「所有已过期的人」更省：正常情况下结果集就是全场人数。

**关于时序**：先查 Map、再进 `mutate`，两者之间可能有新的心跳写进来。这**不需要处理**，因为：

- 新心跳只会让某个人的 `last_seen_at` 变新
- 我们的 Map 里那个人是「旧值」→ 可能被误判为过期
- 但此时「本地 SSE 还连着」的豁免会拦住他（心跳同时意味着连接活着）

所以只有「心跳已经写库、但连接刚好断了」这种极小窗口会误判，且下一轮就不会再误判（他已被清理，不会二次伤害）。如果要把这个窗口也堵死，可以在 `mutate` 的 mutator 里再查一次单行，但代价是「每次候选判定一次查询」，不值得。

**关键约束（必须保留）**：判定为「已过期」的那部分人，还需要额外排除「本地 SSE 仍连着」的。因为写库有 30 秒节流，最后 30 秒内的活跃可能还没落库。

```js
const connected = localConnectedPids(sid);          // 本地 SSE 里还挂着的
if (connected.has(p.id)) continue;                  // 有活连接 = 活着，无条件豁免
```

这一步允许读本地，因为它只会让判定**更保守**（少清人），不会造成误清。方向是对的：漏清可以等下一轮，误清无法挽回。

### 2.5 清理

- 判离场后同事务删除该玩家在 `player_presence` 里的行（或下一轮自然过期，二选一，建议删）
- 场次关闭时按 `session_id` 整批删（`dropSessionClients` 旁挂一行 `DELETE`）
- 新增启动时的一次性清理：`DELETE FROM player_presence WHERE last_seen_at < now - 24h`，防止异常数据堆积

### 2.6 代码改动清单

**已按本节实现完成**，实际改动如下（与最初设想略有出入，以代码为准）：

| 文件 | 改动 |
|---|---|
| `db.js` | `initDb()` 新增 `CREATE UNLOGGED TABLE player_presence` + `idx_player_presence_seen` |
| `db.js` | 新增 `touchPresence` / `touchPresenceMany`（批量 UPSERT）/ `presenceSince` / `activePresenceSids` / `clearPresence` / `sweepPresenceRows` |
| `store.js` | 上述函数直通转发（不走缓存、不进 `version` CAS、不触发广播） |
| `server.js` | `presence` Map 删除，改为 `presenceWrittenAt` / `presenceWriteFailed` 两张节流表（只做写库节流，不再作为判定依据） |
| `server.js` | `touchPresence()` 改为节流写库（fire-and-forget，失败下轮重试） |
| `server.js` | `sweepPresence()` 重写：候选场次来自 `activePresenceSids` ∪ 本地 SSE；判定读 `presenceSince`；保留「本地 SSE 连着则豁免」 |
| `server.js` | 新增 `reseedPresence()`，启动时补心跳起点（UNLOGGED 崩溃清空的补救） |
| `server.js` | `/api/reset` 与 `/api/session-close` 清该场次心跳 + 本地节流记录 |
| `server.js` | 删除不再使用的 `presenceExpired()` |
| `test/helpers.mjs` | `startServer` 返回值新增 `crash()`（SIGKILL，用于模拟实例崩溃） |

实际落地的测试（见 §3）：`multi-instance-presence`（跨实例不互杀）、
`multi-instance-crash`（崩溃实例的玩家被接手清理）、`presence-reseed`（库崩溃恢复后不误清全场）。

### 2.7 向后兼容

- 新表是 `CREATE TABLE IF NOT EXISTS`，老库直接补，无需迁移
- 上线瞬间老实例还在写内存、新实例写库：老实例的巡检会读不到新实例玩家的 `last_seen_at`，退回 `registeredAt` 判定 → **这正是当前的 bug**。因此建议：**滚动发布期间把 `PRESENCE_TIMEOUT_MS` 临时调大（比如 600 秒）**，等全部实例切换完再调回。或者干脆接受一个发布窗口内不清理（把巡检开关做成 env，`PRESENCE_ENABLED=0` 关掉，发完再开）

### 2.8 建表互斥（已实现）

#### 问题

`CREATE TABLE IF NOT EXISTS` **不是原子操作**：多个实例同时启动时，它们先都查到
「表不存在」，再一起去建，其中一个会在系统目录的唯一索引上撞车：

```
[db] 数据库初始化失败，应用无法启动: duplicate key value violates unique constraint "pg_type_typname_nsp_index"
```

实测（4 个实例在空库上同时启动，跑 5 轮）：

```
第 1 轮: 1/4 启动成功  失败 3 个
第 2 轮: 1/4 启动成功  失败 3 个
...
--- 累计失败实例数: 15 ---
```

15/20 失败。`fly.toml` 是 `auto_start_machines = true`，冷启动并发是常态，
等于每次扩容都在掷骰子。更糟的是错误信息是「数据库初始化失败」——
现场第一反应会是「数据库挂了」，排查方向直接跑偏。

#### 做法

`initDb()` 全程持有会话级 advisory lock（`db.js` 的 `withInitLock`）：

```js
async function withInitLock(fn) {
  const client = await getPool().connect();        // ① 独占一条连接
  try {
    await client.query('SELECT pg_advisory_lock($1)', [INIT_DB_LOCK_KEY]);
    try {
      return await fn(client);                     // ② DDL 用这条连接执行
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [INIT_DB_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}
```

两个实现要点，写错任一都会让锁形同虚设：

1. **必须是会话级锁，不能是事务级**（`pg_advisory_xact_lock`）。建表不在事务里
   （每条 DDL 自身隐式提交），事务级锁一出事务就释放了，等于没加。
2. **必须独占一条连接**。advisory lock 属于「会话」，而池里的连接是共享的：
   从池里借、用完还回去，锁可能还挂在一条正被别人使用的连接上。

DDL 也用加锁的那条连接执行（`initDbUnlocked(client)`），而不是另借一条池连接——
否则锁只约束了「谁进了这段代码」，没有约束「谁在改表结构」。

锁是**等**而不是**跳过**：并发启动时后来的实例排队等前一个建完，
然后它那一轮 `CREATE ... IF NOT EXISTS` 全部命中「已存在」，什么也不做。
单实例启动时这条锁没人竞争，代价是两次极轻的往返。

#### 验证

同样的并发场景，加锁后 4 实例 × 5 轮 = 20/20 成功，8 实例 × 3 轮 = 24/24 成功。

回归用例 `test/multi-instance-boot.test.mjs`：每轮从空库开始，4 个实例
`Promise.all` 同时启动，重复 3 轮，任一轮有实例失败即报错。
这个用例**必须验证过「修复前会失败」**才算数——已实测：去掉锁后每轮都挂，
失败信息就是上面那条 `pg_type_typname_nsp_index`。

> 注意：表已存在时 `CREATE ... IF NOT EXISTS` 直接跳过、根本不竞争，
> 所以用例**每轮都要 `resetSchema()`**，否则跑第二轮起就永远绿，测不出任何东西。

---

## 三、验证方案

### 3.1 现有用例（应全部继续通过）

`test/session-presence.test.mjs` 已有 7 项：有效期下发、静默续期、伪造令牌、关闭后不续、超时判离场、SSE 豁免、锁定冻结。

改造后这些用例的语义不变，只是判定依据从内存换成库。

### 3.2 必须新增的用例

> **落地情况**：三个用例已全部实现并通过（全量 134 项、133 通过、1 项原有 skip）。
> - `test/multi-instance-presence.test.mjs`：用例 A —— 修复前稳定失败（`名单：[]`），修复后转绿
> - `test/multi-instance-crash.test.mjs`：用例 B —— 用 `crash()`（SIGKILL）而非 `stop()`，
>   否则测不出「崩溃实例的玩家有没有人接手」，而那正是否决归属方案的理由
> - `test/presence-reseed.test.mjs`：UNLOGGED 崩溃清空后不误清全场 + 真走了的仍被清

**用例 A：跨实例不互杀（核心回归，直接对应 §1.2 实测场景）**

```
1. 起两个实例 A、B（沿用 multi-instance.test.mjs 的双实例模式）
2. X 在 A 上登记并连 SSE；Y 在 B 上登记并连 SSE
   —— 两者都保持连接、心跳正常，这是唯一能触发的分布形态
3. 等待 > PRESENCE_TIMEOUT_MS
4. 断言：X 和 Y 都还在名单里，leftAt 均为 null
```

注意：**只让员工端在 B 上拉 state 是不够的**（实测不触发），因为候选场次只来自本地 presence / 本地 SSE。必须让 B 上有真实玩家连接。这个细节如果写错，用例会在修复前也「通过」，等于没有保护。

**用例 B：跨实例正常清理**

```
1. X 在 A 上登记、连 SSE；Y 在 B 上登记、连 SSE（保证两台都参与巡检）
2. 关掉 X 的 SSE，X 不再发任何请求
3. 断言：超时后被 B（或 A）判离场
   —— 证明清理仍然有效，且不依赖「谁写的谁清」
```

**用例 C：写库节流不牺牲准确性**

```
1. PRESENCE_WRITE_INTERVAL_MS=200, PRESENCE_TIMEOUT_MS=3000
2. 玩家以 1 次/秒 的频率拉 state，持续 5 秒
3. 断言：不被判离场，且 player_presence 里的行数始终是 1（UPSERT 而非 INSERT）
```

**用例 D：锁定后冻结**

已有用例覆盖，但改造后要确认「库里有过期心跳 + 已锁定」时仍然不清理。

**用例 E：乱序写入不倒退**

```
直接调 db.touchPresence(sid, pid, now) 然后 db.touchPresence(sid, pid, now - 10000)
断言 last_seen_at 仍是 now
```

**用例 F：单实例行为不变**

现有 7 项 `session-presence.test.mjs` 全部继续通过即可。

### 3.3 手工验证

1. 本地起两实例（`PORT=3001` / `PORT=3002`，同一个库）
2. 玩家浏览器开 A，员工端浏览器开 B
3. 玩满 5 分钟，观察玩家是否被踢出名单
4. 关掉玩家标签页，等待超时，确认员工端人数下降

---

## 四、风险与取舍

| 风险 | 说明 | 应对 |
|---|---|---|
| 写库频率 | 100 人场次约 3.3 次/秒单行 UPSERT | 相比 `commitSnapshot` 可忽略；如需再降可把间隔调到 45s |
| 节流窗口内的误判 | 最后 30 秒的活跃可能未落库 | 本地 SSE 连接豁免兜住（只影响「刚断线的人」，晚一轮清，方向安全） |
| 巡检扫描所有 open 场次 | 场次数上限 4，单次遍历开销可忽略 | 无需优化 |
| 发布期新旧混跑 | 老实例读不到新实例的心跳 | §2.7 的临时开关 |
| `last_seen_at` 单调性 | 并发写可能乱序 | UPSERT 的 `WHERE last_seen_at < EXCLUDED` 已处理 |

---

## 五、工作量与顺序

**优先级：P0（阻断多实例上线）**。当前代码在单机运行下完全正常，但只要扩到两台且玩家分散，必然清空名单、丢成绩。要么先修这个再扩实例，要么明确把 `min_machines_running` 钉在 1 并关掉自动扩容。

1. `db.js`：建表 + 三个函数（约 60 行）
2. `server.js`：`touchPresence` 改节流写库（约 25 行）
3. `server.js`：`sweepPresence` 重写为库判定（约 50 行，替换原 60 行）
4. `server.js`：场次关闭时清表（3 行）
5. 测试：新增用例 A/B/C/E（约 120 行，A、B 需要双实例脚手架）

改动集中在两个文件，不动 `player` / `round` 表结构，不动归档与对账口径。

**建议顺序**：先写用例 A 让它在当前代码上失败（§1.2 的脚本已经证明会失败），再改实现让它通过。否则改完没有反证，等于凭感觉。

---

## 六、一句话总结

问题不是「presence 用了内存」，而是**判定读的数据源和写入的数据源不是同一个**。把两者统一到 Postgres，多实例下的行为就和单实例完全一致；顺带把心跳写入从「整场快照」降为「单行 UPSERT」，成本反而更低。
