/**
 * db.js — Postgres 持久化层（多场次版）
 * ------------------------------------------------------------
 * 全部运行态与归档数据都在 Postgres，应用重启后数据仍在。
 *
 * 数据实体与表结构（均含时间戳）：
 *   - game_session  场次实体（名称、状态、容纳人数、创建/关闭时间）—— 一个实例可并行承载 1–4 场
 *   - round         场次内的当前轮次状态（开奖数字、锁定时间），每场一行
 *   - session_seat  场次席位（座位号、绑定的设备、本轮坐在这里的会员），跨轮次保留
 *   - player        场次内每个玩家的登记与预测，主键 (session_id, id)
 *   - identity      场次内的跨轮次身份档案，主键 (session_id, id)
 *   - round_archive 竞猜归档表头（一轮一行，append-only）
 *   - round_archive_entry 归档明细（一人一行，append-only）
 *   - rule_version  规则版本（奖品四档 + 特殊数字，append-only；场次创建时锁定其中一版）
 *   - session_state 场次状态版本号（多实例乐观锁）
 *   - staff_session 员工登录会话（跨实例共享）
 *   - auth_throttle 登录/口令错误限频（跨实例共享）
 *
 * 所有业务表首列都是 session_id：任何读写都必须带 session_id，
 * 场次之间不共享任何可变状态（连「老玩家」累计轮次也按场次独立计数）。
 *
 * 会员号（二维码原文）不以明文入库：
 *    - `player.id` / `identity.id` / `round_archive_entry.member_id` 存的是**盲索引**
 *      ref = HMAC-SHA256(pepper, 会员号) 前 128 位（形如 m_3f2a…），确定性、不可逆，
 *      因此仍然可以当主键、仍然保证「同一个人重复扫码幂等」
 *    - 明文放在同表的 `member_enc` 列，公钥混合加密（`midp:v2:…`：带公钥指纹；兼容历史 v1。随机 DEK 用
 *      AES-256-GCM 加密会员号，DEK 由管理员浏览器生成的 RSA 公钥包裹）；
 *      **服务端只保存公钥、没有私钥**，无法解密（见 lib/member-id.js）
 *    - **每一行都有密文**：不存在「无密文的明文行」，读库时缺密文直接报错（拒绝降级）
 *    - 私钥明文只在管理员浏览器；密码经 Argon2id 加密成备份密文存 app_config，
 *      服务端只持密文备份，没有密码解不开
 *
 * 表结构由 initDb() 建出，CREATE ... IF NOT EXISTS 保证可反复执行；
 * 结构以这里的定义为准——本层不做任何回填或迁移。
 * 唯一的例外是「加列」：新增列一律用 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 幂等补齐，
 * 否则已经在跑的库拿不到新列（历史上就踩过）。改类型、加约束、回填数据仍然只能手工做。
 *
 * 多实例前提（本轮改造）：
 *   - 运行态不在任何进程内存里，Postgres 是唯一事实来源；实例只保留可随时丢弃的读缓存
 *   - session_state.version 是每个场次的乐观锁凭据，所有状态提交都是
 *     「先 CAS 抢版本，再写快照」，抢不到就重新读取重试（写覆盖不可能发生）
 *   - 员工登录会话（staff_session）与登录限频（auth_throttle）同样落库，
 *     因此任一实例签发的 token 在任意实例都有效
 *   - 跨实例通知不经过数据库表，走 LISTEN/NOTIFY（见 pubsub.js），本层只负责写与读
 *
 * 连接串来源：**只有 DATABASE_URL**。
 *   - 设了 DATABASE_URL 就用它（托管库如 Supabase 只给一条连接串）；
 *   - 没设则用本地默认值 LOCAL_DEFAULT_URL（本地开发用，部署环境必须显式配置）。
 *   - 不再支持 PG_HOST / PG_USER / PG_PASS / PG_PORT / PG_DB / PG_URL 等拆开写法：
 *     多来源拼装会让「换了库却连到旧库」这类事故极难排查，只剩一条串最省事。
 *
 * 托管 PgBouncer（Supabase pooler）注意点：
 *   - pooler 强制 TLS，连接串没写 sslmode 时这里自动补 `sslmode=require`；
 *   - 事务模式 pooler（端口 6543）不支持 LISTEN/NOTIFY，长连接订阅必须走
 *     会话模式（同一主机 5432），见 resolveListenConnectionString()；
 *   - 事务模式下连接是被多客户端复用的，池子不宜开大：默认 max=5，
 *     用 DB_POOL_MAX 覆盖。
 */
const { Pool, Client } = require('pg');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const memberId = require('./lib/member-id');
// 席位固定为 6 个（1、2、3、5、6、8），不再有「默认值 / 上下界」—— 只有 SEAT_COUNT 一个值
const { SEAT_COUNT, seatNos } = require('./lib/seats');

const LOCAL_DEFAULT_URL = 'postgres://postgres:postgres@localhost:5432/oddeven';

/** Supabase pooler 事务模式 / 会话模式端口。 */
const POOLER_TX_PORT = '6543';
const POOLER_SESSION_PORT = '5432';

let pool = null;

/** 唯一的连接串来源：DATABASE_URL，未配置则回落到本地默认值。 */
function rawConnectionString() {
  const url = (process.env.DATABASE_URL || '').trim();
  return url || LOCAL_DEFAULT_URL;
}

/** 当前生效的连接串（读写用，sslmode 已被摘掉，TLS 由 sslOption() 显式决定）。 */
function resolveConnectionString() {
  return stripSslMode(rawConnectionString()).url;
}

/** 是否托管 pooler 主机（Supabase pooler 形如 aws-1-xxx.pooler.supabase.com）。 */
function isSupabasePooler(url) {
  const m = /^postgres(?:ql)?:\/\/[^/]*@([^/:?]+)/i.exec(url || '');
  return !!m && /\.supabase\.com$/i.test(m[1]);
}

/**
 * 把 sslmode / uselibpqcompat 从连接串里摘出来单独处理。
 *
 * 为什么不直接丢给 pg：`sslmode` 的语义在 pg 8.23 里已经变了 ——
 * `require` / `prefer` / `verify-ca` 全被当成 `verify-full`（严格校验证书链），
 * 而 Supabase pooler 用的是自签证书链，于是报 self-signed certificate in
 * certificate chain。字符串解析不走 pg 的版本差异，行为才稳定。
 */
function stripSslMode(url) {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return { url, mode: null };
  const head = url.slice(0, qIdx);
  const kept = [];
  let mode = null;
  for (const pair of url.slice(qIdx + 1).split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = (eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
    if (key === 'sslmode') {
      mode = decodeURIComponent(eq === -1 ? '' : pair.slice(eq + 1)).toLowerCase() || null;
    } else if (key !== 'uselibpqcompat') {
      kept.push(pair);
    }
  }
  return { url: kept.length ? head + '?' + kept.join('&') : head, mode };
}

/**
 * 由 sslmode（或主机判定）算出 pg 的 ssl 选项。
 *   disable            → false（明文）
 *   verify-full/ca     → 严格校验证书（需要 sslrootcert）
 *   require/prefer/…   → 加密但不校验证书
 *   未写                → 托管库（Supabase）默认「加密不校验」，其余明文（本地/内网）
 */
function sslOption(url, mode) {
  switch (mode) {
    case 'disable': return false;
    case 'verify-full':
    case 'verify-ca': return { rejectUnauthorized: true };
    case 'allow':
    case 'prefer':
    case 'require':
    case 'no-verify': return { rejectUnauthorized: false };
    default: return isSupabasePooler(url) ? { rejectUnauthorized: false } : false;
  }
}

/** 当前生效的连接参数：读写与 LISTEN 长连接共用同一套 TLS 判定。 */
function resolveClientConfig() {
  const { url, mode } = stripSslMode(rawConnectionString());
  return { connectionString: url, ssl: sslOption(url, mode) };
}

/**
 * LISTEN/NOTIFY 专用的连接参数（见 pubsub.js）。
 * 事务模式 pooler（6543）会把连接随机分给不同客户端，LISTEN 订阅注定失效，
 * 因此同一主机改走会话模式 5432；非 pooler 主机原样返回。
 */
function resolveListenConfig() {
  const cfg = resolveClientConfig();
  if (!isSupabasePooler(cfg.connectionString)) return cfg;
  return {
    ...cfg,
    connectionString: cfg.connectionString.replace(':' + POOLER_TX_PORT + '/', ':' + POOLER_SESSION_PORT + '/')
  };
}

/** LISTEN 用的连接串（保留给需要纯字符串的调用方）。 */
function resolveListenConnectionString() {
  return resolveListenConfig().connectionString;
}

/** 日志用：抹掉连接串里的密码。 */
function maskUrl(url) {
  return String(url).replace(/^([a-z]+:\/\/[^:/@]+:)[^@]*@/i, '$1***@');
}

/** 懒加载连接池。池参数可用 DB_POOL_MAX 覆盖，方便本地/测试。 */
function getPool() {
  if (pool) return pool;
  const { connectionString, ssl } = resolveClientConfig();
  const max = Number(process.env.DB_POOL_MAX || 5);
  pool = new Pool({
    connectionString,
    ssl,
    max: Number.isFinite(max) && max > 0 ? max : 5,
    idleTimeoutMillis: 10000,       // pooler 会主动踢掉空闲连接，别攥太久
    connectionTimeoutMillis: 10000, // 跨区访问（如 ap-south-1）握手偏慢
    keepAlive: true
  });
  console.log('[db] 连接 ' + maskUrl(connectionString)
    + '（池上限 ' + pool.options.max + '，TLS ' + (ssl ? (ssl.rejectUnauthorized ? '校验' : '不校验证书') : '关闭') + '）');
  pool.on('error', (err) => {
    // 空闲连接出错不应导致进程崩溃，仅记录
    console.error('[db] 连接池空闲连接错误:', err.message);
  });
  return pool;
}

/* ============================================================
 * 竞猜归档（append-only）
 * ------------------------------------------------------------
 * 与运行态表彻底分开：round / player 是「当前一轮」的可变快照，
 * 每轮 reset 都会被清空重写；归档表只增不改，是一轮结束后的唯一留痕。
 *
 *   round_archive        一轮一行：场次快照 + 轮次号 + 开奖数字 + 锁定时间
 *   round_archive_entry  一人一行：会员号 + 预测内容 + 命中结果
 *
 * 写入时机：锁定（/api/confirm）那一刻，与运行态快照写在同一个事务里，
 * 所以「锁定成功」与「归档成功」要么同时成立，要么同时回滚。
 *
 * 不可变性：由数据库触发器兜底——任何 UPDATE / DELETE / TRUNCATE 直接抛错，
 * 不只是「代码里不写 delete」的口头约定。要更正只能追加新记录。
 * ============================================================ */

/** 数字 → 单/双（与前端、玩家端同一套字形；正文里只认这两个字面值） */
function lineOfNumber(n) {
  return Number(n) % 2 === 1 ? '单' : '双';
}

/** 建归档表 + append-only 触发器。可反复执行。 */
async function initArchiveTables(p) {
  await p.query(`
    CREATE TABLE IF NOT EXISTS round_archive (
      archive_id      BIGSERIAL PRIMARY KEY,
      session_id      TEXT    NOT NULL,   -- 场次 ID（对账/分账的唯一维度）
      session_name    TEXT    NOT NULL,   -- 场次名称快照（事后改名不影响历史）
      session_seq     INTEGER NOT NULL,   -- 场次显示序号快照
      round           INTEGER NOT NULL,   -- 场次内轮次号
      number          INTEGER NOT NULL,   -- 开奖数字 0–9
      odd_even        TEXT    NOT NULL,   -- 开奖单双（由 number 派生，便于直接对账）
      locked_at       BIGINT  NOT NULL,   -- 锁定时间戳（毫秒）—— 当日汇总按此列切分
      archived_at     BIGINT  NOT NULL,   -- 归档写入时间戳（毫秒）
      player_count    INTEGER NOT NULL DEFAULT 0, -- 本轮扫码人数
      submitted_count INTEGER NOT NULL DEFAULT 0, -- 本轮提交预测人数
      locked_by       TEXT    NOT NULL DEFAULT '', -- 锁定该轮开奖的账号（审计追溯用）
      rule_version    INTEGER                      -- 本轮所用规则版本（场次锁定的那一版；null = 版本化之前的历史行）
    );
  `);
  // 已有库补列：老归档行拿不到当时的规则版本（表是 append-only，不能回填），保持 null
  await p.query('ALTER TABLE round_archive ADD COLUMN IF NOT EXISTS rule_version INTEGER;');
  await p.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_round_archive_session_round
      ON round_archive (session_id, round);
  `);
  await p.query('CREATE INDEX IF NOT EXISTS idx_round_archive_locked ON round_archive (locked_at);');

  await p.query(`
    CREATE TABLE IF NOT EXISTS round_archive_entry (
      archive_id    BIGINT  NOT NULL REFERENCES round_archive (archive_id), -- 所属轮次（不级联删除：归档行永不被删）
      member_id     TEXT    NOT NULL,   -- 会员号盲索引 ref（m_…）；历史归档行为明文原文
      member_enc    TEXT,               -- 会员号密文（midp:v2:…，公钥加密、服务端不可解）；历史归档行为 NULL，不回填
      odd_even      TEXT,               -- 预测单双（null = 未选这一项或未提交）
      number        INTEGER,            -- 预测数字（null = 未选这一项或未提交）
      submitted     BOOLEAN NOT NULL DEFAULT FALSE, -- 是否提交过预测（部分提交也算）
      odd_even_hit  BOOLEAN NOT NULL DEFAULT FALSE, -- 单双是否命中（未提交 / 未选恒为 false）
      number_hit    BOOLEAN NOT NULL DEFAULT FALSE, -- 数字是否命中（未提交 / 未选恒为 false）
      registered_at BIGINT  NOT NULL,   -- 扫码登记时间戳（毫秒）
      submitted_at  BIGINT,             -- 提交预测时间戳（毫秒）
      archived_at   BIGINT  NOT NULL,   -- 归档写入时间戳（毫秒）
      PRIMARY KEY (archive_id, member_id)
    );
  `);
  await p.query('ALTER TABLE round_archive_entry ADD COLUMN IF NOT EXISTS member_enc TEXT;');
  await p.query('CREATE INDEX IF NOT EXISTS idx_round_archive_entry_member ON round_archive_entry (member_id);');
  await p.query('CREATE INDEX IF NOT EXISTS idx_round_archive_entry_session ON round_archive_entry (archive_id, submitted);');

  // append-only 兜底：任何改写历史的尝试在数据库层就被拒。
  // 归档表与规则版本表共用这一个函数：两者都是「只许追加」的历史记录。
  await p.query(`
    CREATE OR REPLACE FUNCTION archive_block_mutation() RETURNS trigger AS $fn$
    BEGIN
      RAISE EXCEPTION 'append-only 表 % 不允许 %', TG_TABLE_NAME, TG_OP
        USING HINT = '历史记录只允许 INSERT；需要更正请追加新记录，不要改写历史。';
    END;
    $fn$ LANGUAGE plpgsql;
  `);
  for (const table of ['round_archive', 'round_archive_entry', 'rule_version']) {
    await p.query(`DROP TRIGGER IF EXISTS trg_${table}_no_update_delete ON ${table};`);
    await p.query(
      `CREATE TRIGGER trg_${table}_no_update_delete
         BEFORE UPDATE OR DELETE ON ${table}
         FOR EACH ROW EXECUTE FUNCTION archive_block_mutation();`
    );
    await p.query(`DROP TRIGGER IF EXISTS trg_${table}_no_truncate ON ${table};`);
    await p.query(
      `CREATE TRIGGER trg_${table}_no_truncate
         BEFORE TRUNCATE ON ${table}
         FOR EACH STATEMENT EXECUTE FUNCTION archive_block_mutation();`
    );
  }
}

/** 审计表 append-only：审计要能当证据用，改得了就没意义。 */
async function initAuditTable(p) {
  for (const [name, ddl] of [
    ['trg_audit_log_no_update_delete', 'BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW'],
    ['trg_audit_log_no_truncate', 'BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT']
  ]) {
    await p.query(`DROP TRIGGER IF EXISTS ${name} ON audit_log;`);
    await p.query(
      `CREATE TRIGGER ${name} ${ddl} EXECUTE FUNCTION archive_block_mutation();`
    );
  }
}

/**
 * 建表锁的 advisory lock key（任意固定大整数，只要全项目唯一即可）。
 * 取 'OEINIT' 的 ASCII 拼成一个 64 位整数，避免与别处随手取的 key 撞车。
 */
const INIT_DB_LOCK_KEY = 0x4f45494e4954; // 'OEINIT'

/** 等锁上限：真有人卡在初始化里（或锁泄漏在后端上），启动要报错而不是无声挂起。 */
const INIT_LOCK_WAIT_MS = 30000;

/**
 * 初始化互斥锁（会话级 advisory lock）。
 *
 * 为什么需要它：**`CREATE TABLE IF NOT EXISTS` 不是原子操作，所有「先查后写」的
 * 初始化都不是**。多个实例同时冷启动时，它们会同时看到「表不存在 / 没有管理员 /
 * 没有绑定密钥」，然后一起去写，落到三种事故上：
 *   - 建表撞系统目录唯一索引：duplicate key ... "pg_type_typname_nsp_index"
 *   - 建管理员撞主键：duplicate key ... "staff_account_pkey"（count=0 都成立）
 *   - 各实例各生成一份 bindSecret，互相签发的令牌全部失效（不报错，更难查）
 * 这是实测结果，不是理论推测：4 个实例同时启动，5 轮里每轮都有 3 个起不来。
 * 在 Fly 的 `auto_start_machines = true` 下，冷启动并发是常态，等于每次扩容都在掷骰子。
 *
 * 实现要点：
 *   1. **必须用会话级锁**（pg_advisory_lock）而不是事务级（pg_advisory_xact_lock）：
 *      建表不包在事务里（每条 DDL 自身隐式提交），事务级锁一出事务就没了。
 *   2. **必须独占一条真正的会话连接**：advisory lock 属于「会话」。
 *      - 不能从池里借：多实例抢锁时，还回去的连接上可能还挂着未释放的锁。
 *      - 更不能走事务模式 pooler（Supabase 6543）：它在语句之间换后端，锁可能落在
 *        一条马上要被别人复用的后端上，解锁又打到另一条后端 —— 锁形同虚设。
 *        所以这里按 resolveListenConfig() 的同一套规则（6543 → 5432）单开一条会话连接。
 *      - 顺带的好处：锁不占应用连接池，`DB_POOL_MAX=1` 的小库也能完成启动。
 *   3. **必须可重入**：启动流程（server.js start()）已持锁，`initDb()` 内部又会再调一次。
 *      若嵌套调用去借第二条连接、再对同一把 advisory lock 调 pg_advisory_lock，
 *      就会**自己等自己**（同一 key 已被本进程另一条会话占住），直到等锁超时。
 *      因此用 AsyncLocalStorage 记录「本异步上下文已持锁」，嵌套调用直接复用外层 client。
 *   4. **等锁要有上限**：锁被卡住的实例或泄漏的后端会话占着时，启动应失败退出，
 *      而不是永久挂起，所以先设 lock_timeout（抢到锁后清零，避免误伤建表的等表锁）。
 *
 * 锁是「等」而不是「跳过」：并发启动时，后来的实例排队等前一个建完，
 * 然后它那一轮 CREATE ... IF NOT EXISTS / 查已有账号 全部命中「已存在」，什么也不做。
 * 单实例启动时这条锁没人竞争，代价是两次极轻的往返。
 */
const INIT_LOCK_STORE = new AsyncLocalStorage();

async function withInitLock(fn) {
  // 重入：外层已持锁，直接复用它的 client，不再单开连接（否则会自己等自己）
  const held = INIT_LOCK_STORE.getStore();
  if (held) return fn(held.client);

  // 会话模式连接（resolveListenConfig 会把 Supabase pooler 的 6543 改写成 5432）。
  // 锁必须待在这条连接上，所以不能借用应用池里的连接。
  const client = new Client(resolveListenConfig());
  // 空闲期被 pooler / 数据库踢掉时不要冒泡成未捕获异常（与池的处理保持一致）
  client.on('error', (e) => console.error('[db] 初始化锁连接错误:', e.message));
  await client.connect();
  try {
    await client.query("SET lock_timeout = '" + INIT_LOCK_WAIT_MS + "'");
    try {
      await client.query('SELECT pg_advisory_lock($1)', [INIT_DB_LOCK_KEY]);
    } catch (e) {
      throw new Error('等待初始化锁超过 ' + INIT_LOCK_WAIT_MS + 'ms'
        + '（可能已有实例卡在初始化里）：' + e.message);
    }
    // 已拿到锁：恢复默认（0 = 无限等）。建表/加列本身也可能要等表锁，
    // 不该被刚设的这个上限误伤。
    await client.query('SET lock_timeout = 0');
    try {
      return await INIT_LOCK_STORE.run({ client }, () => fn(client));
    } finally {
      // 释放失败不影响结果：连接关闭时 Postgres 会自动释放该会话的锁
      await client.query('SELECT pg_advisory_unlock($1)', [INIT_DB_LOCK_KEY]).catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 幂等建表：首次启动时创建全部表、索引与归档触发器，已存在则跳过。
 * 只保证「表结构存在」；加列由 ADD COLUMN IF NOT EXISTS 幂等补齐，不做数据回填。
 * 所有时间戳统一存毫秒（BIGINT），与 state 里的 Date.now() 语义一致。
 *
 * 整段在 advisory lock 内执行：多实例同时冷启动时串行建表，见 withInitLock。
 */
async function initDb() {
  return withInitLock((client) => initDbUnlocked(client));
}

/** 真正的建表逻辑。**只在持有 INIT_DB_LOCK 时调用**。
 *
 *  用加锁的那条连接执行 DDL（而不是另借一条池连接）：
 *  advisory lock 绑定的是会话，「持锁的会话在建表」这件事才是一句完整的话。
 *  从池里另拿一条连接去建，锁就只约束了「谁进了这段代码」，没有约束「谁在改表结构」——
 *  一旦有人绕开 initDb 直接建表，锁就形同虚设。 */
async function initDbUnlocked(p) {
  // 场次表
  await p.query(`
    CREATE TABLE IF NOT EXISTS game_session (
      session_id TEXT PRIMARY KEY,          -- 场次 ID（首个场次固定为 main，新建场次为随机短串）
      name       TEXT NOT NULL,             -- 场次名称（工作人员可命名）
      status     TEXT NOT NULL DEFAULT 'open', -- open | closed
      seq        INTEGER NOT NULL DEFAULT 1,   -- 显示顺序
      seat_count INTEGER NOT NULL DEFAULT ${SEAT_COUNT},  -- 固定为 6（席位总数不可调；定义见 lib/seats.js）
      created_at BIGINT NOT NULL,           -- 创建时间戳（毫秒）
      closed_at  BIGINT                     -- 关闭时间戳（毫秒，null 表示未关闭）
    );
  `);

  // 席位表：一场 N 行（编号取自 lib/seats.js 的席位清单），是「谁占用哪个座位」的唯一事实来源。
  //   - device_id  绑定到该席位的设备（浏览器本地随机串）；跨轮次保留，换轮次不用重选
  //   - member_id / member_enc  本轮坐在这里的会员（每轮 reset 清空，席位本身不清）
  //   - 席位由场次创建 / 扩缩容时物化出来，占用校验在 store.mutate 的同一把乐观锁内完成
  await p.query(`
    CREATE TABLE IF NOT EXISTS session_seat (
      session_id TEXT    NOT NULL,          -- 所属场次
      seat_no    INTEGER NOT NULL,          -- 席位号（取自席位清单，稳定不重排）
      device_id  TEXT,                      -- 绑定设备（null = 空席位）
      member_id  TEXT,                      -- 本轮该席位的会员 ref（null = 本轮未登记）
      member_enc TEXT,                      -- 会员号密文（midp:v2:…，与 player.member_enc 同格式）
      bound_at   BIGINT,                    -- 设备绑定时间戳（毫秒）
      PRIMARY KEY (session_id, seat_no)
    );
  `);
  await p.query(
    'CREATE INDEX IF NOT EXISTS idx_session_seat_device ON session_seat (session_id, device_id);'
  );

  // 轮次表：一场一行（当前轮）
  await p.query(`
    CREATE TABLE IF NOT EXISTS round (
      session_id TEXT PRIMARY KEY,          -- 所属场次
      round      INTEGER NOT NULL,          -- 场次内当前轮次序号
      number     INTEGER,                   -- 开奖数字（null 表示未锁定）
      locked_at  BIGINT,                    -- 锁定时间戳（毫秒）
      locked_by  TEXT NOT NULL DEFAULT '',  -- 锁定人账号（null/空 = 未知/历史数据）
      rule_version INTEGER                  -- 本轮所用规则版本（reset 时重绑最新版；null = 版本化之前的历史行）
      ,started_at  BIGINT                   -- 本局开始时间（员工端「开始本局」那一刻；null = 尚未开始）
    );
  `);
  // 已有库补列：规则版本是后加的，老库里没有这一列
  await p.query('ALTER TABLE round ADD COLUMN IF NOT EXISTS rule_version INTEGER;');
  // 同样补列：开本局的放行时间戳（老场次为 null，视为「未开始」，玩家端停在奖品页等待）
  await p.query('ALTER TABLE round ADD COLUMN IF NOT EXISTS started_at BIGINT;');

  // 玩家表：一场内一个玩家一行
  //   id        = 会员号的盲索引（ref），不是会员号本身
  //   member_enc= 会员号密文（信封加密），每一行都有；缺了 rowToSession 会直接报错
  await p.query(`
    CREATE TABLE IF NOT EXISTS player (
      session_id    TEXT NOT NULL,          -- 所属场次
      id            TEXT NOT NULL,          -- 会员号盲索引 ref（m_…）
      member_enc    TEXT,                   -- 会员号密文（midp:v2:…，公钥加密、服务端不可解）
      round         INTEGER NOT NULL,       -- 场次内所属轮次
      seat_no       INTEGER,                -- 本轮登记的席位号（null = 席位化之前的历史行）
      odd_even      TEXT,                   -- 预测单/双（null = 未选或未提交）
      number        INTEGER,                -- 预测数字（null = 未选或未提交）
      registered_at BIGINT NOT NULL,        -- 登记时间戳（毫秒）
      bet_started_at BIGINT,                -- 本轮下注倒计时起点（登记成功那一刻；null = 倒计时机制之前的历史行）
      submitted_at  BIGINT,                 -- 提交预测时间戳（毫秒；非空即「已提交」，是参赛的唯一凭据）
      left_at       BIGINT,                 -- 离开现场时间戳（null = 在场；仅大屏展示用）
      expired_at    BIGINT,                 -- 超时关闭时间戳（非空 = 本轮已过提交截止，再提交也不会被接受）
      PRIMARY KEY (session_id, id)          -- 同一 ID 可同时存在于多个场次
    );
  `);
  // 已有库补列：密文列、席位列、下注计时列都是后加的
  await p.query('ALTER TABLE player ADD COLUMN IF NOT EXISTS member_enc TEXT;');
  await p.query('ALTER TABLE player ADD COLUMN IF NOT EXISTS seat_no INTEGER;');
  await p.query('ALTER TABLE player ADD COLUMN IF NOT EXISTS bet_started_at BIGINT;');
  await p.query('ALTER TABLE player ADD COLUMN IF NOT EXISTS expired_at BIGINT;');

  // 身份档案：一场内一份，跨该场次的轮次累计
  await p.query(`
    CREATE TABLE IF NOT EXISTS identity (
      session_id       TEXT NOT NULL,       -- 所属场次
      id               TEXT NOT NULL,       -- 与 player.id 统一（ref）
      member_enc       TEXT,                -- 会员号密文（与 player.member_enc 同格式）
      last_seen_round  INTEGER NOT NULL,    -- 最近出现的轮次（场次内）
      completed_rounds INTEGER NOT NULL DEFAULT 0,
      created_at       BIGINT NOT NULL,     -- 首次建档时间戳（毫秒）
      updated_at       BIGINT NOT NULL,     -- 最近更新时间戳（毫秒）
      PRIMARY KEY (session_id, id)          -- 同一 ID 可同时存在于多个场次
    );
  `);
  await p.query('ALTER TABLE identity ADD COLUMN IF NOT EXISTS member_enc TEXT;');

  // 应用级键值配置：目前只存玩家端绑定令牌的 HMAC 签名密钥。
  // 不存任何口令：口令只在进程内存里保留 scrypt 哈希。
  await p.query(`
    CREATE TABLE IF NOT EXISTS app_config (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    );
  `);

  // 规则版本：**一次保存 = 一版**，四档奖品与特殊数字作为整体快照存下来，永不改写。
  // 规则按轮绑定：场次创建时首轮锁定当时最新版，新开一轮（reset）重新绑定最新版，
  // 因此改规则不影响正在进行的轮次，只对之后新建的场次 / 新开的轮次生效；
  // 对账表记下每轮用的是哪一版（round_archive.rule_version）。
  //   - version     人工可读的递增号（1,2,3…），不是在用的版本指针；在用版本 = max(version)
  //   - config_hash 规范化 JSON 的 sha256：内容没变就不新增版本（避免无意义地刷版本号）
  await p.query(`
    CREATE TABLE IF NOT EXISTS rule_version (
      version     INTEGER PRIMARY KEY,        -- 规则版本号（单调递增）
      prizes      JSONB   NOT NULL,           -- 四档奖品 { both|number|oddeven|miss: {title, desc} }
                                              --   title/desc 是**三语对象** { zh-CN, zh-HK, en-US }
      bonus       JSONB   NOT NULL,           -- 全员额外奖励 { number: 0-9|null, title, desc }（同样三语）
      config_hash TEXT    NOT NULL,           -- 规范化快照的 sha256（判「这次保存是否真的改了规则」）
      source      TEXT    NOT NULL DEFAULT '',-- 这一版由哪次保存产生：prize | bonus | seed
      created_by  TEXT    NOT NULL DEFAULT '',-- 操作账号（seed 写 bootstrap）
      created_at  BIGINT  NOT NULL            -- 生效起始时间（毫秒；实际生效要看场次锁定）
    );
  `);

  // 场次状态版本号：多实例乐观锁的唯一凭据。
  // 每次状态提交都在事务里先做 `UPDATE ... WHERE version = $expected`，
  // 更新不到行就说明别的实例抢先提交过，调用方重新读取后重试（见 store.js）。
  // 只加不覆盖，版本号单调递增，可直接用作 SSE 的 Last-Event-ID。
  await p.query(`
    CREATE TABLE IF NOT EXISTS session_state (
      session_id TEXT PRIMARY KEY,          -- 所属场次
      version    BIGINT NOT NULL DEFAULT 1,  -- 状态版本号（每次提交 +1）
      updated_at BIGINT NOT NULL             -- 最近提交时间戳（毫秒）
    );
  `);

  // 员工登录会话：跨实例共享，任一实例签发的 token 在任意实例都有效。
  // 过期行按需清理（读取时顺手删），不做定时任务。
  await p.query(`
    CREATE TABLE IF NOT EXISTS staff_session (
      token      TEXT PRIMARY KEY,
      session_id TEXT NOT NULL DEFAULT '',  -- 该员工当前归属的场次
      expires_at BIGINT NOT NULL,           -- 过期时间戳（毫秒）
      created_at BIGINT NOT NULL,
      username   TEXT NOT NULL              -- 登录账号（鉴权与审计的唯一依据，必填）
    );
  `);
  await p.query('CREATE INDEX IF NOT EXISTS idx_staff_session_expires ON staff_session(expires_at);');

  // 员工账号：一个账号一份独立密码，角色区分「员工端」与「管理界面」。
  // 密码只存 scrypt 派生值（scrypt$N$r$p$salt$hash），永不存明文、不进日志、不下发。
  await p.query(`
    CREATE TABLE IF NOT EXISTS staff_account (
      username      TEXT PRIMARY KEY,          -- 登录账号（大小写敏感，建号时归一化校验）
      display_name  TEXT NOT NULL DEFAULT '',  -- 显示名（对账/日志里给人看）
      role          TEXT NOT NULL DEFAULT 'staff',  -- staff | admin
      status        TEXT NOT NULL DEFAULT 'active', -- active | disabled
      password_hash TEXT NOT NULL,             -- scrypt 派生值
      created_at    BIGINT NOT NULL,
      created_by    TEXT NOT NULL DEFAULT '',  -- 建号人账号（首个管理员为 bootstrap）
      updated_at    BIGINT NOT NULL,
      last_login_at BIGINT                     -- 最近登录时间（null = 从未登录）
    );
  `);
  await p.query('CREATE INDEX IF NOT EXISTS idx_staff_account_role ON staff_account(role, status);');

  // 操作日志：登录、切场次、锁定开奖、新一轮、关闭场次、账号变更、对账导出全部落这里。
  // 与归档表一样 append-only（触发器在 initAuditTable 里装），保证「谁做了什么」改不掉。
  await p.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id       BIGSERIAL PRIMARY KEY,
      at       BIGINT NOT NULL,               -- 发生时间（毫秒）
      actor    TEXT   NOT NULL DEFAULT '',    -- 操作账号（未登录的失败尝试写尝试名）
      role     TEXT   NOT NULL DEFAULT '',    -- 操作时角色
      action   TEXT   NOT NULL,               -- login / logout / round_lock / export ...
      sid      TEXT   NOT NULL DEFAULT '',    -- 相关场次
      target   TEXT   NOT NULL DEFAULT '',    -- 被操作对象（账号名 / 场次名 / 明细行数）
      detail   JSONB,                         -- 附加信息（不含任何密码）
      ip       TEXT   NOT NULL DEFAULT ''
    );
  `);
  await p.query('CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log (at DESC);');
  await p.query('CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log (actor, at DESC);');

  // 登录 / 场次口令的错误计数：key = 'login:<账号>' | 'switch:<账号>' | 'player:<ip>'。
  // 放库里是为了让「连续 N 次错误锁 M 秒」在多实例下仍然是全局口径，
  // 而不是每个实例各算一遍（那样等于把阈值放大 N 倍）。
  await p.query(`
    CREATE TABLE IF NOT EXISTS auth_throttle (
      key          TEXT PRIMARY KEY,
      fails        INTEGER NOT NULL DEFAULT 0,
      locked_until BIGINT  NOT NULL DEFAULT 0,
      updated_at   BIGINT  NOT NULL
    );
  `);

  // 玩家在场心跳：多实例下「谁还活着」的唯一共享口径。
  //
  // 用 UNLOGGED 而不是普通表：这份数据是**可重建的派生状态**，不是业务事实。
  //   - 玩家真实的在场事实 = 他的 SSE 连接有没有心跳写成功；这张表只是它的镜像
  //   - 崩溃恢复（崩溃后 PostgreSQL 会 TRUNCATE 所有 unlogged 表）后表是空的，
  //     后果只是「少判一轮离场」：下一批心跳进来又会填满，巡检等下一个周期照常工作
  //   - 反过来，普通表每个心跳都要写 WAL 并 fsync，而心跳是整个系统写入最密的操作
  //     （100 人 × 每 30 秒），为一份可重建的数据付持久化代价没有意义
  //
  // 只在「主库之外还有副本」时才有差异：副本上没有这张表，但它也不该有 ——
  // 在场判定只发生在主库这一侧（巡检和写入都在应用进程里）。
  //
  // 本表不参与归档、对账、任何统计口径；它唯一的读者是 sweepPresence()。
  await p.query(`
    CREATE UNLOGGED TABLE IF NOT EXISTS player_presence (
      session_id   TEXT   NOT NULL,       -- 所属场次
      player_id    TEXT   NOT NULL,       -- 玩家 ref（与 player.id 同口径）
      last_seen_at BIGINT NOT NULL,       -- 最后一次活跃证据时刻（毫秒）
      PRIMARY KEY (session_id, player_id)
    );
  `);
  // 巡检按「场次 + 时间窗」扫，主键前缀已经够用；再加一条按时间清理的索引
  await p.query(
    'CREATE INDEX IF NOT EXISTS idx_player_presence_seen ON player_presence (last_seen_at);'
  );

  await p.query('CREATE INDEX IF NOT EXISTS idx_player_session ON player(session_id, registered_at);');
  await p.query('CREATE INDEX IF NOT EXISTS idx_round_session ON round(session_id);');
  await p.query('CREATE INDEX IF NOT EXISTS idx_session_status ON game_session(status, seq);');

  await initArchiveTables(p);
  await initAuditTable(p);
}

/* ============================================================
 * 运行态读写：快照 + 乐观锁
 * ------------------------------------------------------------
 * 每个场次的运行态由四张表拼成一份快照（round / player / identity / session_state）。
 * 读：一条 SQL 用 LATERAL 聚合出整场快照，避免多次查询之间出现撕裂读。
 * 写：同一事务内先 CAS 版本号，再写快照；版本被别的实例改过就整体回滚，
 *     由调用方重新读取后重试（store.js 的重试循环）。
 * 归档：在同一个事务里用 SAVEPOINT 包住，归档写失败只回滚归档这一段，
 *     锁定本身照常提交 —— 这与改造前「锁定生效但如实返回 archived:false」的语义一致。
 * ============================================================ */

/** 快照行 → 场次对象（与改造前内存里的结构完全一致，前端/SSE 负载不用改）。 */
function rowToSession(r) {
  // 席位固定：无论库里存的是什么（历史场次可能是别的值），一律按 SEAT_COUNT 处理
  const seatCount = SEAT_COUNT;
  const s = {
    id: r.session_id,
    name: r.name,
    status: r.status,
    seq: Number(r.seq),
    seatCount,
    createdAt: Number(r.created_at),
    closedAt: r.closed_at != null ? Number(r.closed_at) : null,
    round: r.round_no != null ? Number(r.round_no) : 1,
    number: r.round_number != null ? Number(r.round_number) : null,
    lockedAt: r.locked_at != null ? Number(r.locked_at) : null,
    lockedBy: r.locked_by || '',
    startedAt: r.started_at != null ? Number(r.started_at) : null,
    // 规则随快照一起读出来（同一条 SQL 的 JOIN），调用方不需要再查一次、也不该缓存：
    // 规则版本不可变，而这条快照本来就是「这一次读库」的结果
    ruleVersion: r.rule_version != null ? Number(r.rule_version) : null,
    rule: r.rule_version != null
      ? { version: Number(r.rule_version), prizes: r.rule_prizes, bonus: r.rule_bonus }
      : null,
    players: {},
    identities: {},
    seats: {},
    version: r.version != null ? Number(r.version) : 1
  };
  // 席位先按 seat_count 对应的编号清单铺满，再用库里的行覆盖：
  // 老场次（席位化之前建的、或编号还是连续 1…N 的）没有对应行时也必须能正常读出「N 个空席位」，
  // 否则第一次 join 会因为快照里没有 seat 而误判越界。
  for (const no of seatNos()) {
    s.seats[no] = { no, deviceId: '', memberId: '', memberEnc: null, boundAt: null };
  }
  for (const row of r.seats || []) {
    const no = Number(row.seat_no);
    if (!Number.isInteger(no) || no < 1) continue;
    // 清单之外的库行：有设备绑定的必须保留（老编号的席位不能因为换了清单就丢），
    // 空席位则忽略——本场次的席位集合以当前清单为准
    if (!s.seats[no] && !row.device_id) continue;
    s.seats[no] = {
      no,
      deviceId: row.device_id || '',
      memberId: row.member_id || '',
      memberEnc: row.member_enc || null,
      boundAt: row.bound_at != null ? Number(row.bound_at) : null
    };
  }
  for (const p of r.players || []) {
    // 只解析密文结构里的 ref + 脱敏 ID，不解密（服务端没有私钥）；
    // 缺密文/格式异常/ref 错配由 decodeRow 直接抛错，不做任何降级。
    const mid = memberId.decodeRow(p.id, p.enc);
    s.players[mid.id] = {
      id: mid.id,
      enc: mid.enc,
      maskedId: mid.maskedId,
      seatNo: p.seat_no != null ? Number(p.seat_no) : null,
      oddEven: p.odd_even,
      number: p.number != null ? Number(p.number) : null,
      registeredAt: Number(p.registered_at),
      betStartedAt: p.bet_started_at != null ? Number(p.bet_started_at) : null,
      submittedAt: p.submitted_at != null ? Number(p.submitted_at) : null,
      leftAt: p.left_at != null ? Number(p.left_at) : null,
      expiredAt: p.expired_at != null ? Number(p.expired_at) : null
    };
  }
  for (const it of r.identities || []) {
    const mid = memberId.decodeRow(it.id, it.enc);
    s.identities[mid.id] = {
      lastSeenRound: Number(it.last_seen_round),
      completedRounds: Number(it.completed_rounds),
      enc: mid.enc
    };
  }
  return s;
}

/* 规则跟着快照一起查：规则版本取 `round.rule_version`（当前这一轮绑定的版本，reset 时重绑），
 * 兜底 `max(version)`（版本化之前建、round 列为 null 的历史行，读到最新一版）。
 * 这样规则永远是「这一次读库」的结果，不需要进程内缓存，也没有 TTL 可言。 */
const SNAPSHOT_SQL = `
  SELECT gs.session_id, gs.name, gs.status, gs.seq, gs.seat_count, gs.created_at, gs.closed_at,
         rv.version AS rule_version, rv.prizes AS rule_prizes, rv.bonus AS rule_bonus,
         st.version AS version,
         r.round AS round_no, r.number AS round_number, r.locked_at, r.locked_by, r.started_at,
         pl.j AS players, idt.j AS identities, stt.j AS seats
    FROM game_session gs
    LEFT JOIN session_state st ON st.session_id = gs.session_id
    LEFT JOIN round r ON r.session_id = gs.session_id
    LEFT JOIN rule_version rv
           ON rv.version = COALESCE(r.rule_version, (SELECT max(version) FROM rule_version))
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
               'id', p.id, 'enc', p.member_enc, 'seat_no', p.seat_no,
               'odd_even', p.odd_even, 'number', p.number,
               'registered_at', p.registered_at, 'bet_started_at', p.bet_started_at,
               'submitted_at', p.submitted_at,
               'left_at', p.left_at,
               'expired_at', p.expired_at) ORDER BY p.registered_at ASC) AS j
        FROM player p WHERE p.session_id = gs.session_id
    ) pl ON TRUE
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
               'id', i.id, 'enc', i.member_enc, 'last_seen_round', i.last_seen_round,
               'completed_rounds', i.completed_rounds)) AS j
        FROM identity i WHERE i.session_id = gs.session_id
    ) idt ON TRUE
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
               'seat_no', ss.seat_no, 'device_id', ss.device_id, 'member_id', ss.member_id,
               'member_enc', ss.member_enc, 'bound_at', ss.bound_at) ORDER BY ss.seat_no ASC) AS j
        FROM session_seat ss WHERE ss.session_id = gs.session_id
    ) stt ON TRUE
`;

/**
 * 读取单个场次的完整快照（含版本号）。不存在返回 null。
 * 若该场次没有 session_state 行（只能是被人工改动过），补一行版本 1，保证后续 CAS 有行可更。
 */
async function loadSessionSnapshot(sessionId) {
  const p = getPool();
  const r = await p.query(SNAPSHOT_SQL + ' WHERE gs.session_id = $1', [sessionId]);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  if (row.version == null) {
    await p.query(
      `INSERT INTO session_state (session_id, version, updated_at) VALUES ($1, 1, $2)
       ON CONFLICT (session_id) DO NOTHING`,
      [sessionId, Date.now()]
    );
  }
  return rowToSession(row);
}

/**
 * 场次摘要列表（不含 players 明细）—— 列表页、准入判定、上限计数都用它。
 * 返回 [{ id, name, status, seq, createdAt, closedAt, round, number, lockedAt, ruleVersion, playerCount, version }]。
 */
async function listSessionSummaries() {
  const p = getPool();
  const r = await p.query(`
    SELECT gs.session_id, gs.name, gs.status, gs.seq, gs.seat_count, gs.created_at, gs.closed_at,
           rv.version AS rule_version,
           st.version, r.round AS round_no, r.number AS round_number, r.locked_at, r.locked_by, r.started_at,
           (SELECT count(*)::int FROM player p
             WHERE p.session_id = gs.session_id AND p.left_at IS NULL) AS player_count,
           (SELECT count(*)::int FROM session_seat ss
             WHERE ss.session_id = gs.session_id AND ss.device_id IS NOT NULL) AS seat_occupied
      FROM game_session gs
      LEFT JOIN session_state st ON st.session_id = gs.session_id
      LEFT JOIN round r ON r.session_id = gs.session_id
      LEFT JOIN rule_version rv
             ON rv.version = COALESCE(r.rule_version, (SELECT max(version) FROM rule_version))
     ORDER BY gs.seq ASC, gs.created_at ASC
  `);
  return r.rows.map((x) => ({
    id: x.session_id,
    name: x.name,
    status: x.status,
    seq: Number(x.seq),
    seatCount: SEAT_COUNT,
    seatOccupied: Number(x.seat_occupied || 0),
    createdAt: Number(x.created_at),
    closedAt: x.closed_at != null ? Number(x.closed_at) : null,
    round: x.round_no != null ? Number(x.round_no) : 1,
    number: x.round_number != null ? Number(x.round_number) : null,
    lockedAt: x.locked_at != null ? Number(x.locked_at) : null,
    lockedBy: x.locked_by || '',
    startedAt: x.started_at != null ? Number(x.started_at) : null,
    ruleVersion: x.rule_version != null ? Number(x.rule_version) : null,
    playerCount: Number(x.player_count || 0),
    version: x.version != null ? Number(x.version) : 1
  }));
}


/**
 * 把「当前这一轮」追加进归档（调用方事务内）。
 *
 * 只在轮次已锁定（number 与 lockedAt 都有值）时写入；未锁定的轮次没有任何留痕价值，
 * 也避免把 staff 正在录号的中间态写进归档表。
 *
 * 幂等：表头按 (session_id, round) 唯一，明细按 (archive_id, member_id) 唯一，
 * 全部 ON CONFLICT DO NOTHING —— 重复保存同一轮不会产生第二份归档，
 * 也不会覆盖既有行的任何字段（append-only 的前提）。
 *
 * 返回 archive_id（未锁定返回 null）。
 */
async function archiveRoundInTx(client, session) {
  if (session.number == null || session.lockedAt == null) return null;

  // 归档只记录锁定那一刻仍在场的玩家：已登出 / 已离开的人不算本轮参与，
  // 与实时大屏、员工端使用的是同一口径（见 server.presentPlayers）。
  const players = Object.values(session.players).filter((pl) => pl.leftAt == null);
  // 「已提交」的唯一凭据是 submitted_at：允许只选单双或只选数字的部分提交，
  // 所以不能再用 odd_even 是否非空来判断参赛。
  const submitted = players.filter((pl) => pl.submittedAt != null).length;
  const oddEven = lineOfNumber(session.number);
  const now = Date.now();

  const ins = await client.query(
    `INSERT INTO round_archive
       (session_id, session_name, session_seq, round, number, odd_even,
        locked_at, archived_at, player_count, submitted_count, locked_by, rule_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (session_id, round) DO NOTHING
     RETURNING archive_id`,
    [
      session.id, session.name, Number(session.seq) || 1, session.round,
      session.number, oddEven, session.lockedAt, now, players.length, submitted,
      session.lockedBy || '',
      // 规则版本取场次锁定的那一版（不是「保存时的最新版」）：对账要能回答
      // 「这一轮按哪一版规则发的奖」。版本化之前建的场次没有版本，如实留 null。
      session.ruleVersion != null ? Number(session.ruleVersion) : null
    ]
  );

  let archiveId;
  if (ins.rows.length) {
    archiveId = Number(ins.rows[0].archive_id);
  } else {
    const ex = await client.query(
      'SELECT archive_id FROM round_archive WHERE session_id = $1 AND round = $2',
      [session.id, session.round]
    );
    if (!ex.rows.length) return null; // 理论上不可达：唯一索引冲突必然能查到
    archiveId = Number(ex.rows[0].archive_id);
  }

  if (!players.length) return archiveId;

  // 分批插明细：每批 200 行，避免单条 SQL 参数过多
  const BATCH = 200;
  for (let i = 0; i < players.length; i += BATCH) {
    const chunk = players.slice(i, i + BATCH);
    const params = [];
    const tuples = [];
    for (const pl of chunk) {
      // 已提交 = submitted_at 非空；两项各自独立判定，缺哪项就按「未中」落库
      // （没选数字但单双猜对，单双照样算命中，只是数字一栏 false）。
      const hasPred = pl.submittedAt != null;
      const hasOE = hasPred && (pl.oddEven === '单' || pl.oddEven === '双');
      const hasNum = hasPred && pl.number != null;
      const base = params.length;
      tuples.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},` +
        `$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11})`
      );
      params.push(
        archiveId,
        pl.id,
        pl.enc || null,
        hasOE ? pl.oddEven : null,
        hasNum ? Number(pl.number) : null,
        hasPred,
        // 命中判定：单双按开奖数字奇偶性，数字按相等。未选/未提交一律 false
        hasOE && pl.oddEven === oddEven,
        hasNum && Number(pl.number) === Number(session.number),
        pl.registeredAt,
        pl.submittedAt != null ? pl.submittedAt : null,
        now
      );
    }
    await client.query(
      `INSERT INTO round_archive_entry
         (archive_id, member_id, member_enc, odd_even, number, submitted,
          odd_even_hit, number_hit, registered_at, submitted_at, archived_at)
       VALUES ${tuples.join(',')}
       ON CONFLICT (archive_id, member_id) DO NOTHING`,
      params
    );
  }
  return archiveId;
}

/** 全局锁键：新建场次时用它把「数上限 + 分配序号 + 插入」串成临界区（跨实例）。 */
const SESSION_CREATE_LOCK = 882014501;

/** 把快照里的玩家数组摊成批量写入用的并列数组。 */
function playerColumns(players) {
  const ids = [];
  const encs = [];
  const rounds = [];
  const seats = [];
  const oes = [];
  const nums = [];
  const regs = [];
  const betStarts = [];
  const subs = [];
  const lefts = [];
  const expiries = [];
  for (const pl of players) {
    ids.push(pl.id);
    // enc 由扫码建档 / decodeRow 填充，正常情况必有。缺了就是代码 bug：
    // 宁可让这次提交失败，也不能落一行「有 ref 没密文」的数据 —— 那种行读回来会直接
    // 报错（decodeRow 不接受缺密文），等于把整个场次卡死。
    if (!pl.enc) throw new Error('player ' + pl.id + ' 缺少会员号密文，拒绝写入');
    encs.push(pl.enc);
    rounds.push(pl.round);
    seats.push(pl.seatNo != null ? Number(pl.seatNo) : null);
    oes.push(pl.oddEven);
    nums.push(pl.number);
    regs.push(pl.registeredAt);
    betStarts.push(pl.betStartedAt != null ? Number(pl.betStartedAt) : null);
    subs.push(pl.submittedAt != null ? pl.submittedAt : null);
    lefts.push(pl.leftAt != null ? pl.leftAt : null);
    expiries.push(pl.expiredAt != null ? Number(pl.expiredAt) : null);
  }
  return { ids, encs, rounds, seats, oes, nums, regs, betStarts, subs, lefts, expiries };
}

/**
 * 提交一个场次的完整快照 —— 多实例下唯一的状态写入口。
 *
 * 事务结构（顺序即正确性）：
 *   1. CAS：`UPDATE session_state SET version = version + 1 WHERE session_id = $1 AND version = $2`
 *      更新不到行 → 说明别的实例在这期间提交过，整体回滚并返回 { conflict: true }
 *      （此后的快照写入根本不会执行，所以不存在「盖掉别人写入」的可能）
 *   2. 抢到版本后再写 game_session / round / player / identity
 *   3. 归档用 SAVEPOINT 隔开：归档失败只回滚归档这一段，锁定照常提交，
 *      调用方据此返回 archived:false（可稍后由 archive-sync 补齐）
 *
 * 玩家行改成「批量 unnest upsert + 删掉不在快照里的行」：
 * 一场 N 人从 N 条 SQL 降到 2 条，锁持有时间不再随人数线性增长（多实例下这点很关键）。
 *
 * 返回：
 *   成功 { ok: true, version, archived, archiveError }
 *   冲突 { ok: false, conflict: true }
 */
async function commitSnapshot(sessionId, expectedVersion, session) {
  const p = getPool();
  const client = await p.connect();
  const now = Date.now();
  let archived = false;
  let archiveError = null;

  try {
    await client.query('BEGIN');

    // 1. 抢版本（乐观锁）。先抢再写，避免半场数据落库。
    const cas = await client.query(
      `UPDATE session_state
          SET version = version + 1, updated_at = $2
        WHERE session_id = $1 AND version = $3
        RETURNING version`,
      [sessionId, now, expectedVersion]
    );
    if (!cas.rowCount) {
      await client.query('ROLLBACK');
      return { ok: false, conflict: true };
    }
    const version = Number(cas.rows[0].version);

    // 2. 元信息 + 轮次 + 玩家 + 身份档案
    await client.query(
      `INSERT INTO game_session (session_id, name, status, seq, seat_count, created_at, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (session_id) DO UPDATE SET
         name=EXCLUDED.name, status=EXCLUDED.status, seq=EXCLUDED.seq,
         seat_count=EXCLUDED.seat_count, closed_at=EXCLUDED.closed_at`,
      [session.id, session.name, session.status, session.seq,
        SEAT_COUNT, session.createdAt, session.closedAt]
    );

    await client.query(
      `INSERT INTO round (session_id, round, number, locked_at, locked_by, rule_version, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (session_id) DO UPDATE SET
         round=EXCLUDED.round, number=EXCLUDED.number, locked_at=EXCLUDED.locked_at,
         locked_by=EXCLUDED.locked_by, rule_version=EXCLUDED.rule_version,
         started_at=EXCLUDED.started_at`,
      [session.id, session.round, session.number, session.lockedAt, session.lockedBy || '',
        session.ruleVersion != null ? Number(session.ruleVersion) : null,
        session.startedAt != null ? Number(session.startedAt) : null]
    );

    // 席位：与轮次同一个事务、同一把版本锁。
    // 缩容只允许删「空席位」（业务侧已校验），这里按快照对齐即可；
    // 绑定关系（device_id）跨轮次保留，reset 只清 member 两列。
    const seats = Object.values(session.seats || {});
    const seatNos = seats.map((x) => Number(x.no));
    await client.query(
      'DELETE FROM session_seat WHERE session_id = $1 AND NOT (seat_no = ANY($2::int[]))',
      [session.id, seatNos]
    );
    if (seats.length) {
      await client.query(
        `INSERT INTO session_seat (session_id, seat_no, device_id, member_id, member_enc, bound_at)
         SELECT $1, u.seat_no, u.device_id, u.member_id, u.member_enc, u.bound_at
           FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::bigint[])
             AS u(seat_no, device_id, member_id, member_enc, bound_at)
         ON CONFLICT (session_id, seat_no) DO UPDATE SET
           device_id=EXCLUDED.device_id, member_id=EXCLUDED.member_id,
           member_enc=EXCLUDED.member_enc, bound_at=EXCLUDED.bound_at`,
        [
          session.id, seatNos,
          seats.map((x) => x.deviceId || null),
          seats.map((x) => x.memberId || null),
          seats.map((x) => x.memberEnc || null),
          seats.map((x) => (x.boundAt != null ? Number(x.boundAt) : null))
        ]
      );
    }

    const players = Object.values(session.players).map((pl) => ({
      ...pl,
      round: session.round
    }));
    const cols = playerColumns(players);

    // 快照里没有的玩家行要删掉（reset 清场就靠这一句）
    await client.query(
      'DELETE FROM player WHERE session_id = $1 AND NOT (id = ANY($2::text[]))',
      [session.id, cols.ids]
    );

    if (players.length) {
      await client.query(
        `INSERT INTO player
           (session_id, id, member_enc, round, seat_no, odd_even, number, registered_at,
            bet_started_at, submitted_at, left_at, expired_at)
         SELECT $1, u.id, u.enc, u.round, u.seat_no, u.odd_even, u.number, u.registered_at,
                u.bet_started_at, u.submitted_at, u.left_at, u.expired_at
           FROM unnest($2::text[], $3::text[], $4::int[], $5::int[],
                       $6::text[], $7::int[],
                       $8::bigint[], $9::bigint[], $10::bigint[], $11::bigint[],
                       $12::bigint[])
             AS u(id, enc, round, seat_no, odd_even, number, registered_at,
                  bet_started_at, submitted_at, left_at, expired_at)
         ON CONFLICT (session_id, id) DO UPDATE SET
           member_enc=EXCLUDED.member_enc,
           round=EXCLUDED.round, seat_no=EXCLUDED.seat_no,
           odd_even=EXCLUDED.odd_even, number=EXCLUDED.number,
           bet_started_at=EXCLUDED.bet_started_at,
           submitted_at=EXCLUDED.submitted_at, left_at=EXCLUDED.left_at,
           expired_at=EXCLUDED.expired_at`,
        [session.id, cols.ids, cols.encs, cols.rounds, cols.seats, cols.oes, cols.nums,
          cols.regs, cols.betStarts, cols.subs, cols.lefts, cols.expiries]
      );
    }

    const identities = Object.entries(session.identities).map(([id, it]) => {
      // 与 player 同一条规矩：没有密文就不写。identity 是跨轮档案，写进一行没密文的
      // 记录等于给以后每一次读库埋一个必炸的雷（decodeRow 直接抛错，整个场次打不开）。
      if (!it.enc) throw new Error('identity ' + id + ' 缺少会员号密文，拒绝写入');
      return {
        id,
        enc: it.enc,
        lastSeenRound: it.lastSeenRound,
        completedRounds: it.completedRounds || 0
      };
    });
    if (identities.length) {
      await client.query(
        `INSERT INTO identity
           (session_id, id, member_enc, last_seen_round, completed_rounds, created_at, updated_at)
         SELECT $1, u.id, u.enc, u.last_seen_round, u.completed_rounds, $2, $2
           FROM unnest($3::text[], $4::text[], $5::int[], $6::int[]) AS u(id, enc, last_seen_round, completed_rounds)
         ON CONFLICT (session_id, id) DO UPDATE SET
           member_enc=EXCLUDED.member_enc,
           last_seen_round=EXCLUDED.last_seen_round,
           completed_rounds=EXCLUDED.completed_rounds,
           updated_at=EXCLUDED.updated_at`,
        [session.id, now,
          identities.map((x) => x.id), identities.map((x) => x.enc),
          identities.map((x) => x.lastSeenRound), identities.map((x) => x.completedRounds)]
      );
    }

    // 3. 归档：只有 INSERT，没有 DELETE / UPDATE。
    // reset 走的是同一条路径，它清的是 round / player，碰不到归档表。
    if (session.number != null && session.lockedAt != null) {
      await client.query('SAVEPOINT archive_write');
      try {
        await archiveRoundInTx(client, session);
        archived = true;
      } catch (e) {
        // 归档写不进去（表缺失 / 磁盘满 / 触发器异常）不能让锁定白做：
        // 回滚归档这一段，锁定继续提交，由调用方返回 archived:false。
        await client.query('ROLLBACK TO SAVEPOINT archive_write');
        archiveError = e.message;
        console.error('[db] 归档写入失败 sid=' + session.id + ' round=' + session.round + ': ' + e.message);
      }
    }

    await client.query('COMMIT');
    return { ok: true, version, archived, archiveError };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 连接已断 */ }
    return { ok: false, error: e.message };
  } finally {
    client.release();
  }
}

/**
 * 新建场次：跨实例临界区。
 * 在全局 advisory lock 内「数进行中场次 → 分配序号 → 插入」，因此两台实例同时点「新建」
 * 也不会突破上限、不会撞序号。名称留空时按序号自动命名（与员工端默认名一致）。
 *
 * **规则版本在这一步锁定（首轮）**：取当时的最新版本写进 round.rule_version。
 * 由 SQL 里的子查询算 max(version) 而不是由调用方传值——多实例下调用方手里的
 * 「最新版」可能是几毫秒前的旧值，让数据库自己算才是唯一口径。
 * 之后新开一轮（reset）会重新绑定最新版（见 server.js /api/reset），
 * 所以新规则只对之后新建的场次 / 新开的轮次生效，正在进行的轮次不受影响。
 *
 * 返回 { ok:true, session } / { ok:false, code:'session_limit', open } / { ok:false, error }
 */
async function createSessionRow({ id, name, maxOpen }) {
  const p = getPool();
  const client = await p.connect();
  const now = Date.now();
  const seats = SEAT_COUNT;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [SESSION_CREATE_LOCK]);

    const cnt = await client.query("SELECT count(*)::int AS n FROM game_session WHERE status = 'open'");
    const open = cnt.rows[0].n;
    if (open >= maxOpen) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'session_limit', open };
    }

    const seqRes = await client.query('SELECT coalesce(max(seq), 0)::int AS s FROM game_session');
    const seq = Number(seqRes.rows[0].s) + 1;
    const finalName = name || '第 ' + seq + ' 场';

    await client.query(
      `INSERT INTO game_session (session_id, name, status, seq, seat_count, created_at, closed_at)
       VALUES ($1,$2,'open',$3,$4,$5,NULL)`,
      [id, finalName, seq, seats, now]
    );
    await client.query(
      'INSERT INTO session_state (session_id, version, updated_at) VALUES ($1, 1, $2)',
      [id, now]
    );
    await client.query(
      `INSERT INTO round (session_id, round, number, locked_at, rule_version)
       VALUES ($1, 1, NULL, NULL, (SELECT max(version) FROM rule_version))`,
      [id]
    );
    // 席位物化：固定六个席位一次建齐（1、2、3、5、6、8），之后占用校验只改行、不改结构
    await client.query(
      `INSERT INTO session_seat (session_id, seat_no)
       SELECT $1, u FROM unnest($2::int[]) AS u
       ON CONFLICT (session_id, seat_no) DO NOTHING`,
      [id, seatNos()]
    );

    await client.query('COMMIT');
    return { ok: true, session: { id, name: finalName, seq, seatCount: seats } };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    return { ok: false, error: e.message, code: e.code };
  } finally {
    client.release();
  }
}

/**
 * 单独把某个场次「已锁定但未归档」的轮次补写进归档表（幂等）。
 * 不碰运行态、不递增版本号：它只追加归档，供 archive-sync / 启动补齐 / reset 前兜底使用。
 * 冲突由唯一索引 + ON CONFLICT DO NOTHING 吸收，多实例同时补写不会产生第二份。
 */
async function archiveSnapshot(session) {
  if (session.number == null || session.lockedAt == null) return { ok: true, skipped: true };
  const p = getPool();
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['archive:' + session.id]);
    await archiveRoundInTx(client, session);
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    console.error('[db] 归档补写失败 sid=' + session.id + ' round=' + session.round + ': ' + e.message);
    return { ok: false, error: e.message };
  } finally {
    client.release();
  }
}


/* ============================================================
 * 规则版本（append-only）
 * ------------------------------------------------------------
 * 奖品四档 + 全员额外奖励（特殊数字）合起来才算一套「规则」，因此按整体快照存版本：
 * 改任意一项 → 产生新的一版，旧版本原样留着。
 *
 * 生效时机由**轮次**决定：建场次时把当时的最新版本写进 round.rule_version（首轮），
 * 新开一轮（reset）时重新绑定最新版。所以「保存新规则」不影响正在进行的轮次，
 * 只对保存之后新建的场次 / 新开的轮次生效；对账表也记下每轮用的是哪一版。
 *
 * 为什么不在服务里维护「当前版本指针」：多实例下指针对不上就是对账对不上。
 * 在用版本 = `max(version)`，由数据库算，天然只有一份口径。
 * ============================================================ */

/** 规则版本分配的临界区：两个实例同时保存时，只有一个能拿到下一个版本号。 */
const RULE_VERSION_LOCK = 882014502;

/** 稳定序列化：键名递归排序，保证「内容相同 → 字符串相同 → 哈希相同」，与对象字面量写法无关。 */
function stableJson(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

/** 规则快照的指纹：用来判「这次保存是不是真的改了内容」。 */
function ruleDigest(prizes, bonus) {
  return crypto.createHash('sha256').update(stableJson({ prizes, bonus })).digest('hex');
}

/** 规则行 → 对外结构（prizes/bonus 原样返回，归一化由调用方负责）。 */
function rowToRule(r) {
  return {
    version: Number(r.version),
    prizes: r.prizes,
    bonus: r.bonus,
    source: r.source || '',
    createdBy: r.created_by || '',
    createdAt: Number(r.created_at)
  };
}

/**
 * 保存一版规则（入参是已经归一化的一块或两块，**未传的那块沿用最新一版**）。
 *
 * 语义：
 *   - prizes / bonus 可只传一个：管理界面的两个区块各管一块，但落库永远是一整套快照。
 *     「沿用最新版」必须在事务里读最新行来合并，不能用调用方内存里的那份 ——
 *     多实例下调用方的缓存可能是几秒前的旧值，那样会把别人刚改的另一块悄悄回滚。
 *   - 合并后内容与最新一版相同 → **不新增版本**，返回 { created:false, rule: 现有最新版 }
 *     （管理员反复点保存不该刷出一堆空版本，否则对账里的版本号就失去意义）
 *   - 内容不同 → 版本号 = max+1（对之后新建的场次生效）
 *
 * 返回 { ok:true, created, rule } / { ok:false, error }。
 * 合并、判重、分配版本号在同一个事务 + advisory lock 里完成，多实例并发保存不会撞号、不会漏判重、不会互相覆盖。
 */
async function saveRuleVersion({ prizes, bonus, source = '', createdBy = '' }) {
  const p = getPool();
  const client = await p.connect();
  const now = Date.now();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [RULE_VERSION_LOCK]);

    const cur = await client.query(
      `SELECT version, prizes, bonus, config_hash, source, created_by, created_at
         FROM rule_version ORDER BY version DESC LIMIT 1`
    );
    const latest = cur.rows.length ? cur.rows[0] : null;
    const nextPrizes = prizes === undefined ? (latest ? latest.prizes : null) : prizes;
    const nextBonus = bonus === undefined ? (latest ? latest.bonus : null) : bonus;
    if (nextPrizes == null || nextBonus == null) {
      // 第一次落库必须给全（启动引导会同时提供两块），否则规则不完整
      await client.query('ROLLBACK');
      return { ok: false, error: 'rule_incomplete' };
    }
    const hash = ruleDigest(nextPrizes, nextBonus);

    if (latest && latest.config_hash === hash) {
      await client.query('COMMIT');
      return { ok: true, created: false, rule: rowToRule(latest) };
    }

    const version = latest ? Number(latest.version) + 1 : 1;
    const ins = await client.query(
      `INSERT INTO rule_version (version, prizes, bonus, config_hash, source, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING version, prizes, bonus, source, created_by, created_at`,
      [version, JSON.stringify(nextPrizes), JSON.stringify(nextBonus), hash, source, createdBy, now]
    );
    await client.query('COMMIT');
    return { ok: true, created: true, rule: rowToRule(ins.rows[0]) };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 连接已断 */ }
    return { ok: false, error: e.message };
  } finally {
    client.release();
  }
}

/** 最新一版（= 之后新建场次会锁定的那一版）。每次调用都直查库，不做进程内缓存。 */
async function getLatestRule() {
  const r = await getPool().query(
    `SELECT version, prizes, bonus, source, created_by, created_at
       FROM rule_version ORDER BY version DESC LIMIT 1`
  );
  return r.rows.length ? rowToRule(r.rows[0]) : null;
}

/** 全部规则版本（升序）。启动引导时用来判断「库里有没有版本」。 */
async function listRuleVersions() {
  const r = await getPool().query(
    `SELECT version, prizes, bonus, source, created_by, created_at
       FROM rule_version ORDER BY version ASC`
  );
  return r.rows.map(rowToRule);
}

/**
 * 把「没有规则版本」的轮次挂到最早一版上（只在升级瞬间有意义）。
 * 版本化之前建的场次用的是当时那份就地覆盖的配置，而那正是升级时落成 v1 的那份，
 * 所以挂到 min(version) 是对历史最接近的还原。已有的值不动，可反复执行。
 * 规则版本只存在 round 表（game_session 不再有这一列）。
 */
async function pinSessionsWithoutRule() {
  const r = await getPool().query(`
    UPDATE round
       SET rule_version = (SELECT min(version) FROM rule_version)
     WHERE rule_version IS NULL
       AND EXISTS (SELECT 1 FROM rule_version)
    RETURNING session_id
  `);
  return r.rowCount || 0;
}

/** 读取一个配置项，不存在返回 null。 */
async function getConfig(key) {
  const p = getPool();
  const r = await p.query('SELECT value FROM app_config WHERE key = $1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}

/** 写入配置项（存在则覆盖）；只用于非机密公共配置（如会员号加密公钥）。 */
async function setConfig(key, value) {
  await getPool().query(
    `INSERT INTO app_config (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, value, Date.now()]
  );
  return value;
}

/**
 * 只在键不存在时写入，返回最终生效的值（已存在则原样读回）。
 *
 * 为什么不用 upsert（`ON CONFLICT DO UPDATE`）：冷启动时每个实例都会生成一份候选
 * 密钥，upsert 是「后写的赢」—— 先启动的实例内存里还是自己那份，两个实例签发的
 * 令牌于是互相不认。`ON CONFLICT DO NOTHING` + 读回则谁先写谁生效，后来者复用同一份；
 * 这层保证不依赖分布式锁，事务模式 pooler 下也同样成立。
 */
async function insertConfigIfAbsent(key, value) {
  const r = await getPool().query(
    `INSERT INTO app_config (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO NOTHING
     RETURNING value`,
    [key, value, Date.now()]
  );
  if (r.rows.length) return { inserted: true, value: r.rows[0].value };
  return { inserted: false, value: await getConfig(key) };
}

/** 删除一个配置项（仅用于会员号加密密钥重置）；返回是否真的删掉了行。 */
async function deleteConfig(key) {
  const r = await getPool().query('DELETE FROM app_config WHERE key = $1', [key]);
  return r.rowCount > 0;
}

/* ============================================================
 * 员工账号 + 登录会话（跨实例共享）
 * ------------------------------------------------------------
 * 改造前是「一个共享密码 → token」，谁登进来都分不清是谁；
 * 现在是「账号 + 独立密码 → token」，会话里带账号，审计才追得下去。
 * token 仍落库：A 实例签发、B 实例认可，实例重启也不掉登录。
 * ============================================================ */

/** 账号行 → 对外结构（**不含 password_hash**，接口与日志都用它）。 */
function rowToAccount(r) {
  return {
    username: r.username,
    displayName: r.display_name || '',
    role: r.role,
    status: r.status,
    createdAt: Number(r.created_at),
    createdBy: r.created_by || '',
    updatedAt: Number(r.updated_at),
    lastLoginAt: r.last_login_at != null ? Number(r.last_login_at) : null
  };
}

async function listAccounts() {
  const r = await getPool().query(
    `SELECT username, display_name, role, status, created_at, created_by, updated_at, last_login_at
       FROM staff_account ORDER BY role DESC, username ASC`
  );
  return r.rows.map(rowToAccount);
}

/** 取账号（含密码派生值），只给登录校验用；不要把它返回给任何接口。 */
async function getAccountWithSecret(username) {
  const r = await getPool().query(
    `SELECT username, display_name, role, status, password_hash,
            created_at, created_by, updated_at, last_login_at
       FROM staff_account WHERE username = $1`,
    [username]
  );
  if (!r.rows.length) return null;
  return { ...rowToAccount(r.rows[0]), passwordHash: r.rows[0].password_hash };
}

async function countAccounts(filter = {}) {
  const params = [];
  const where = [];
  if (filter.role) { params.push(filter.role); where.push('role = $' + params.length); }
  if (filter.status) { params.push(filter.status); where.push('status = $' + params.length); }
  const r = await getPool().query(
    'SELECT count(*)::int AS n FROM staff_account' + (where.length ? ' WHERE ' + where.join(' AND ') : ''),
    params
  );
  return r.rows[0].n;
}

/**
 * 新建员工账号。
 * `ifAbsent=true` 时撞已有用户名不报错（冷启动并发建初始管理员用），
 * 返回「这一次是否真的插入了」—— 没插入说明别的实例先建好了。
 */
async function createAccount({ username, displayName, role, passwordHash, createdBy, ifAbsent = false }) {
  const now = Date.now();
  const r = await getPool().query(
    `INSERT INTO staff_account
       (username, display_name, role, status, password_hash, created_at, created_by, updated_at)
     VALUES ($1,$2,$3,'active',$4,$5,$6,$5)
     ${ifAbsent ? 'ON CONFLICT (username) DO NOTHING' : ''}
     RETURNING username`,
    [username, displayName || '', role, passwordHash, now, createdBy || '']
  );
  return r.rowCount > 0;
}

/** 改显示名 / 角色 / 状态。未传的字段保持原值。 */
async function updateAccount(username, fields) {
  const sets = [];
  const params = [username];
  const push = (col, val) => { params.push(val); sets.push(col + ' = $' + params.length); };
  if (fields.displayName !== undefined) push('display_name', fields.displayName);
  if (fields.role !== undefined) push('role', fields.role);
  if (fields.status !== undefined) push('status', fields.status);
  if (!sets.length) return;
  params.push(Date.now());
  sets.push('updated_at = $' + params.length);
  await getPool().query(
    'UPDATE staff_account SET ' + sets.join(', ') + ' WHERE username = $1',
    params
  );
}

async function setAccountPassword(username, passwordHash) {
  await getPool().query(
    'UPDATE staff_account SET password_hash = $2, updated_at = $3 WHERE username = $1',
    [username, passwordHash, Date.now()]
  );
}

async function touchAccountLogin(username) {
  await getPool().query(
    'UPDATE staff_account SET last_login_at = $2 WHERE username = $1',
    [username, Date.now()]
  );
}

/**
 * 签发登录会话。账号必填——会话的有效性与角色一律回查 staff_account，
 * 因此停用账号或调整角色立即生效，不必等 token 过期。
 */
async function createStaffSession(token, sessionId, expiresAt, username) {
  await getPool().query(
    `INSERT INTO staff_session (token, session_id, expires_at, created_at, username)
     VALUES ($1, $2, $3, $4, $5)`,
    [token, sessionId || '', expiresAt, Date.now(), username]
  );
}

/**
 * 取有效会话（过期 / 账号已停用 一律视为未登录）。
 * 返回 { token, sessionId, expiresAt, username, role, displayName } 或 null。
 * 角色以账号表当前值为准，不是签发时的快照——降级立即生效。
 */
async function getStaffSession(token) {
  if (!token) return null;
  const p = getPool();
  const now = Date.now();
  const r = await p.query(
    `SELECT s.token, s.session_id, s.expires_at, s.username,
            a.display_name, a.role, a.status
       FROM staff_session s
       JOIN staff_account a ON a.username = s.username
      WHERE s.token = $1 AND s.expires_at > $2`,
    [token, now]
  );
  if (!r.rows.length) {
    p.query('DELETE FROM staff_session WHERE token = $1 AND expires_at <= $2', [token, now])
      .catch(() => { /* 清理失败不影响判定 */ });
    return null;
  }
  const row = r.rows[0];
  if (row.status !== 'active') {
    p.query('DELETE FROM staff_session WHERE token = $1', [token])
      .catch(() => { /* 清理失败不影响判定 */ });
    return null;
  }
  return {
    token: row.token,
    sessionId: row.session_id || '',
    expiresAt: Number(row.expires_at),
    username: row.username,
    role: row.role,
    displayName: row.display_name || ''
  };
}

/** 踢掉某个账号的所有会话（改密码 / 停用 / 降级时用，立即生效）。 */
async function deleteStaffSessionsByUser(username) {
  if (!username) return 0;
  const r = await getPool().query('DELETE FROM staff_session WHERE username = $1', [username]);
  return r.rowCount || 0;
}

async function deleteStaffSession(token) {
  if (!token) return;
  await getPool().query('DELETE FROM staff_session WHERE token = $1', [token]);
}

/** 改绑某个员工会话的场次归属（切换场次 / 场次关闭后回退）。 */
async function setStaffSessionScope(token, sessionId) {
  await getPool().query(
    'UPDATE staff_session SET session_id = $2 WHERE token = $1',
    [token, sessionId || '']
  );
}

/** 场次关闭后，把所有归属该场次的员工会话统一改绑到下一个场次。 */
async function rebindStaffSessions(fromSid, toSid) {
  await getPool().query(
    'UPDATE staff_session SET session_id = $2 WHERE session_id = $1',
    [fromSid, toSid || '']
  );
}

/* ============================================================
 * 登录 / 口令错误限频（跨实例共享）
 * ------------------------------------------------------------
 * key = 'staff' 或 'player:<ip>'。放在库里是为了让「连续 N 次错锁 M 秒」
 * 在多实例下仍是全局口径，而不是每台实例各算一遍（那等于把阈值放大 N 倍）。
 * ============================================================ */

/** 当前计数与锁定状态。 */
async function throttleState(key) {
  const r = await getPool().query(
    'SELECT fails, locked_until FROM auth_throttle WHERE key = $1',
    [key]
  );
  if (!r.rows.length) return { fails: 0, lockedUntil: 0 };
  return { fails: Number(r.rows[0].fails), lockedUntil: Number(r.rows[0].locked_until) };
}

/**
 * 记一次失败。达到阈值即锁定，计数归零（与改造前的语义一致：
 * 锁定期间不再继续累加，锁满一轮重新从 0 开始数）。
 * 返回记完之后的状态。
 */
async function throttleFail(key, maxFails, lockMs) {
  const now = Date.now();
  const r = await getPool().query(
    `INSERT INTO auth_throttle (key, fails, locked_until, updated_at)
     VALUES ($1, 1, 0, $2)
     ON CONFLICT (key) DO UPDATE SET
       fails = CASE
                 WHEN auth_throttle.locked_until > $2 THEN auth_throttle.fails
                 WHEN auth_throttle.fails + 1 >= $3 THEN 0
                 ELSE auth_throttle.fails + 1
               END,
       locked_until = CASE
                 WHEN auth_throttle.locked_until > $2 THEN auth_throttle.locked_until
                 WHEN auth_throttle.fails + 1 >= $3 THEN $2 + $4
                 ELSE 0
               END,
       updated_at = $2
     RETURNING fails, locked_until`,
    [key, now, maxFails, lockMs]
  );
  return { fails: Number(r.rows[0].fails), lockedUntil: Number(r.rows[0].locked_until) };
}

/** 清空某个 key 的失败计数（验证通过时调用）。 */
async function throttleClear(key) {
  await getPool().query('DELETE FROM auth_throttle WHERE key = $1', [key]);
}


/* ============================================================
 * 玩家在场心跳（player_presence，UNLOGGED）
 * ------------------------------------------------------------
 * 「谁还活着」必须有一个跨实例共享的答案，否则每台实例只能看到
 * 自己那张连接表，巡检就会互相把对方的人判离场（见
 * docs/multi-instance-presence-fix.md §1.2，已实测复现）。
 *
 * 写入策略：调用方按 PRESENCE_WRITE_INTERVAL_MS 节流（server.js），
 * 这里只保证「一笔写、不倒退」：
 *   - UPSERT 单行，不碰整场快照（commitSnapshot 每次要写整场 JSON，差两个数量级）
 *   - WHERE last_seen_at < EXCLUDED.last_seen_at：乱序到达的旧时间戳盖不掉新的
 * ============================================================ */

/** 记一次活跃。upsert，乱序不倒退。 */
async function touchPresence(sessionId, playerId, at = Date.now()) {
  if (!sessionId || !playerId) return;
  await getPool().query(
    `INSERT INTO player_presence (session_id, player_id, last_seen_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (session_id, player_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
     WHERE player_presence.last_seen_at < EXCLUDED.last_seen_at`,
    [sessionId, playerId, at]
  );
}

/** 批量写。一次往返写完整批，避免巡检/心跳抖动时逐个往返。 */
async function touchPresenceMany(sessionId, playerIds, at = Date.now()) {
  const ids = Array.from(new Set((playerIds || []).filter(Boolean)));
  if (!sessionId || !ids.length) return;
  await getPool().query(
    `INSERT INTO player_presence (session_id, player_id, last_seen_at)
     SELECT $1, x, $3 FROM unnest($2::text[]) AS x
     ON CONFLICT (session_id, player_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
     WHERE player_presence.last_seen_at < EXCLUDED.last_seen_at`,
    [sessionId, ids, at]
  );
}

/** 该场次里 last_seen_at >= since 的玩家（= 还有活跃证据的人）。返回 Map<pid, at>。 */
async function presenceSince(sessionId, since) {
  const r = await getPool().query(
    'SELECT player_id, last_seen_at FROM player_presence WHERE session_id = $1 AND last_seen_at >= $2',
    [sessionId, since]
  );
  const m = new Map();
  for (const row of r.rows) m.set(row.player_id, Number(row.last_seen_at));
  return m;
}

/** 场次关闭 / 换轮次时清空。切轮次必须清：新一轮的人是新登记的，旧心跳不该继承。 */
async function clearPresence(sessionId) {
  if (!sessionId) return;
  await getPool().query('DELETE FROM player_presence WHERE session_id = $1', [sessionId]);
}

/** 清掉过期行（只保留最近 timeoutMs 内的），防止长期运行后表无限长。 */
async function sweepPresenceRows(before) {
  const r = await getPool().query('DELETE FROM player_presence WHERE last_seen_at < $1', [before]);
  return r.rowCount || 0;
}

/** 最近 since 之后还有心跳的场次（去重）。巡检靠它识别候选场次。 */
async function activePresenceSids(since) {
  const r = await getPool().query(
    'SELECT DISTINCT session_id FROM player_presence WHERE last_seen_at >= $1',
    [since]
  );
  return r.rows.map((x) => x.session_id);
}


/* ============================================================
 * 操作日志（append-only）
 * ------------------------------------------------------------
 * 只写不改：谁登入、谁切了场次、谁锁定了哪一轮、谁导出了哪份对账。
 * detail 里绝不放密码、口令、token —— 只放业务字段（数字、场次名、CSV 行数等）。
 * 写入失败不能拖累主流程：调用方一律 fire-and-forget + 本地 console.error。
 * ============================================================ */

async function appendAudit(e) {
  await getPool().query(
    `INSERT INTO audit_log (at, actor, role, action, sid, target, detail, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      e.at || Date.now(),
      e.actor || '',
      e.role || '',
      e.action,
      e.sid || '',
      e.target || '',
      e.detail == null ? null : JSON.stringify(e.detail),
      e.ip || ''
    ]
  );
}

/**
 * 查日志（新的在前）。from/to 为毫秒半开区间；actor 为精确匹配。
 * limit 默认 200、上限 1000（导出走的是另一个函数，不吃这个上限）。
 */
async function listAudit({ from, to, actor, action, limit } = {}) {
  const params = [];
  const where = [];
  if (from != null) { params.push(from); where.push('at >= $' + params.length); }
  if (to != null) { params.push(to); where.push('at < $' + params.length); }
  if (actor) { params.push(actor); where.push('actor = $' + params.length); }
  if (action) { params.push(action); where.push('action = $' + params.length); }
  const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  params.push(n);
  const r = await getPool().query(
    `SELECT id, at, actor, role, action, sid, target, detail, ip
       FROM audit_log` +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ` ORDER BY at DESC, id DESC LIMIT $${params.length}`,
    params
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    at: Number(x.at),
    actor: x.actor,
    role: x.role,
    action: x.action,
    sid: x.sid || '',
    target: x.target || '',
    detail: x.detail || null,
    ip: x.ip || ''
  }));
}

/** 导出用：区间内全量（新的在前），不分页。 */
async function allAudit({ from, to, actor, action } = {}) {
  const params = [];
  const where = [];
  if (from != null) { params.push(from); where.push('at >= $' + params.length); }
  if (to != null) { params.push(to); where.push('at < $' + params.length); }
  if (actor) { params.push(actor); where.push('actor = $' + params.length); }
  if (action) { params.push(action); where.push('action = $' + params.length); }
  const r = await getPool().query(
    `SELECT id, at, actor, role, action, sid, target, detail, ip FROM audit_log` +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY at DESC, id DESC',
    params
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    at: Number(x.at),
    actor: x.actor,
    role: x.role,
    action: x.action,
    sid: x.sid || '',
    target: x.target || '',
    detail: x.detail || null,
    ip: x.ip || ''
  }));
}

/* ============================================================
 * 归档读取：当日聚合 + 对账导出
 * ------------------------------------------------------------
 * 所有查询都以 locked_at ∈ [from, to) 为口径（毫秒时间戳半开区间），
 * 由上层按运营时区算好边界，数据库只做区间比较，不做时区换算。
 * ============================================================ */

/** 某一轮是否已归档（用于启动补齐与诊断，不参与写入路径）。 */
async function archiveExists(sessionId, round) {
  const r = await getPool().query(
    'SELECT 1 FROM round_archive WHERE session_id = $1 AND round = $2 LIMIT 1',
    [sessionId, round]
  );
  return (r.rowCount || 0) > 0;
}

/**
 * 时间区间内的汇总：场次数、轮次数、去重参与人数，以及分场次明细。
 * 「场次数」= 区间内有已归档轮次的场次数（不是当前进行中的场次数）。
 */
async function archiveSummary(from, to) {
  const p = getPool();

  const t = await p.query(
    `SELECT count(*)::int                              AS rounds,
            count(DISTINCT session_id)::int             AS sessions,
            coalesce(sum(player_count), 0)::int         AS entries,
            coalesce(sum(submitted_count), 0)::int      AS submitted
       FROM round_archive
      WHERE locked_at >= $1 AND locked_at < $2`,
    [from, to]
  );

  /* 参与人数：member_id 恒为 ref（同一会员号在任何场次、任何密钥版本下都是同一个 ref），
   * 所以 count(DISTINCT) 就是准的，不需要在应用层再折算一次。 */
  const m = await p.query(
    `SELECT count(DISTINCT e.member_id)::int AS members,
            count(DISTINCT e.member_id) FILTER (WHERE e.submitted)::int AS predicted_members
       FROM round_archive a
       JOIN round_archive_entry e ON e.archive_id = a.archive_id
      WHERE a.locked_at >= $1 AND a.locked_at < $2`,
    [from, to]
  );

  // 分场次：表头聚合与人数分别算再合并。
  // 不能直接 LEFT JOIN 明细后 count(*)——一轮 N 人会被放大成 N 行，轮次与人数全错。
  const s = await p.query(
    `SELECT h.session_id, h.session_name, h.session_seq, h.rounds, h.entries, h.submitted,
            h.first_locked_at, h.last_locked_at, coalesce(m.members, 0)::int AS members
       FROM (
         SELECT session_id,
                (array_agg(session_name ORDER BY locked_at DESC, round DESC))[1] AS session_name,
                max(session_seq)::int                    AS session_seq,
                count(*)::int                            AS rounds,
                coalesce(sum(player_count), 0)::int      AS entries,
                coalesce(sum(submitted_count), 0)::int   AS submitted,
                min(locked_at)                           AS first_locked_at,
                max(locked_at)                           AS last_locked_at
           FROM round_archive
          WHERE locked_at >= $1 AND locked_at < $2
          GROUP BY session_id
       ) h
       LEFT JOIN (
         SELECT a.session_id, count(DISTINCT e.member_id)::int AS members
           FROM round_archive a
           JOIN round_archive_entry e ON e.archive_id = a.archive_id
          WHERE a.locked_at >= $1 AND a.locked_at < $2
          GROUP BY a.session_id
       ) m ON m.session_id = h.session_id
      ORDER BY h.first_locked_at ASC, h.session_id ASC`,
    [from, to]
  );

  return {
    rounds: t.rows[0].rounds,
    sessions: t.rows[0].sessions,
    entries: t.rows[0].entries,
    submitted: t.rows[0].submitted,
    members: m.rows[0].members,
    predictedMembers: m.rows[0].predicted_members,
    bySession: s.rows.map((r) => ({
      sessionId: r.session_id,
      sessionName: r.session_name,
      sessionSeq: Number(r.session_seq),
      rounds: r.rounds,
      entries: r.entries,
      submitted: r.submitted,
      members: r.members,
      firstLockedAt: Number(r.first_locked_at),
      lastLockedAt: Number(r.last_locked_at)
    }))
  };
}

/**
 * 逐人逐轮明细：一人一轮一行，跨场次全部返回。
 * 排序按「会员号 → 锁定时间」：同一玩家的跨场记录连续排列，方便逐人核对；
 * 但**不做任何合并或汇总**——每行就是一次猜测及其与实际开奖结果的匹配情况。
 * sessionIds 为空数组/undefined 表示不按场次筛选；传数组时按 session_id ANY 过滤（多选）。
 * 一并 JOIN 该轮绑定的规则版本（奖品四档 + 特殊数字），供导出计算奖品与特殊数字命中。
 */
async function archiveEntryRows(from, to, sessionIds) {
  const p = getPool();
  const params = [from, to];
  let sql = `
    SELECT a.session_id, a.session_name, a.session_seq, a.round, a.number AS drawn_number,
           a.odd_even AS drawn_odd_even, a.locked_at, a.archived_at, a.locked_by, a.rule_version,
           rv.prizes AS rule_prizes, rv.bonus AS rule_bonus,
           e.member_id, e.member_enc, e.odd_even, e.number, e.submitted, e.odd_even_hit, e.number_hit,
           e.registered_at, e.submitted_at
      FROM round_archive a
      JOIN round_archive_entry e ON e.archive_id = a.archive_id
      LEFT JOIN rule_version rv ON rv.version = a.rule_version
     WHERE a.locked_at >= $1 AND a.locked_at < $2`;
  const sids = Array.isArray(sessionIds)
    ? sessionIds
    : (sessionIds ? [sessionIds] : []);
  if (sids.length) {
    params.push(sids);
    sql += ` AND a.session_id = ANY($${params.length}::text[])`;
  }
  sql += ' ORDER BY e.member_id ASC, a.locked_at ASC, a.session_id ASC, a.round ASC, e.registered_at ASC';
  const res = await p.query(sql, params);
  return res.rows;
}

/** 导出文件名用：按场次 id 取显示序号。查不到的历史场次由调用方用 id 兜底。 */
async function sessionSeqsByIds(sessionIds) {
  const ids = Array.isArray(sessionIds) ? sessionIds : [];
  if (!ids.length) return {};
  const r = await getPool().query(
    'SELECT session_id, seq FROM game_session WHERE session_id = ANY($1::text[])',
    [ids]
  );
  const out = {};
  for (const row of r.rows) out[row.session_id] = Number(row.seq);
  return out;
}

module.exports = {
  initDb,
  /**
   * 初始化互斥锁。启动期的 bootstrap 步骤（建表 / 绑定密钥 / 规则版本 / 初始管理员）
   * 全是「先查后写」，必须整段串行，否则多实例冷启动会互相踩（见函数注释）。
   * 可重入：嵌套调用复用外层锁，调用方不必关心自己是不是已经在锁里。
   */
  withInitLock,
  getPool,
  lineOfNumber,

  // 连接串解析（pubsub 需要一条独立的 LISTEN 长连接）
  resolveConnectionString,
  resolveClientConfig,
  resolveListenConfig,
  resolveListenConnectionString,
  maskUrl,

  // 运行态（快照 + 乐观锁）
  loadSessionSnapshot,
  listSessionSummaries,
  commitSnapshot,
  createSessionRow,
  archiveSnapshot,

  // 员工账号 / 会话
  listAccounts,
  getAccountWithSecret,
  countAccounts,
  createAccount,
  updateAccount,
  setAccountPassword,
  touchAccountLogin,
  createStaffSession,
  getStaffSession,
  deleteStaffSessionsByUser,
  deleteStaffSession,
  setStaffSessionScope,
  rebindStaffSessions,

  // 操作日志
  appendAudit,
  listAudit,
  allAudit,

  // 限频
  throttleState,
  throttleFail,
  throttleClear,

  // 玩家在场心跳
  touchPresence,
  touchPresenceMany,
  presenceSince,
  clearPresence,
  sweepPresenceRows,
  activePresenceSids,

  // 配置
  getConfig,
  setConfig,
  insertConfigIfAbsent,
  deleteConfig,

  // 规则版本（奖品四档 + 特殊数字，按场次锁定）
  saveRuleVersion,
  getLatestRule,
  listRuleVersions,
  pinSessionsWithoutRule,

  // 归档读取
  archiveExists,
  archiveSummary,
  archiveEntryRows,
  sessionSeqsByIds
};
