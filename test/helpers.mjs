/**
 * 测试基座：起服务、发请求、连库、解析 CSV。
 *
 * 设计约束：
 *  - 每个测试文件独占一个数据库 schema（public 全清），只在 `node --test --test-concurrency=1`
 *    下运行，避免并发互相清库。入口见 test/run.mjs。
 *  - 服务端只通过环境变量配置，测试不 mock 任何业务逻辑：跑的是真实 server.js + 真实 Postgres。
 *  - 不引入测试框架依赖，使用 Node 内置 node:test。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** lib/ 下是 CommonJS，测试是 ESM：显式 require 回来，不为了一个 import 去改 lib。 */
const memberId = createRequire(import.meta.url)('../lib/member-id.js');

/**
 * 会员号加密的测试密钥：每个测试进程自己生成一套 RSA-2048 密钥对。
 * 服务端只拿到公钥（MEMBER_VAULT_PUBLIC_KEY），私钥仅留在测试进程内用于断言；
 * 生产环境私钥只在管理员浏览器里生成并由「会员号加密密码」加密保存。
 * 生成后在同一进程内固定，`memberRef()` 才能和子进程里服务端算出的 ref 对上。
 */
const MEMBER_KEY = (() => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    env: {
      MEMBER_VAULT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      MEMBER_ID_PEPPER: crypto.randomBytes(32).toString('base64')
    },
    privateKeyB64: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  };
})();

/** 服务端启动时必须带上的密钥 env（公钥 + 盲索引 pepper，无私钥）。 */
export const MEMBER_ENV = MEMBER_KEY.env;
/** 测试侧持有的私钥（PKCS8 base64），用于模拟管理员浏览器解密 midp 令牌。 */
export const MEMBER_VAULT_PRIVATE_KEY = MEMBER_KEY.privateKeyB64;

/** 会员号 → 盲索引 ref（与 lib/member-id.js 同一算法，供断言用）。 */
export function memberRef(plain) {
  const h = crypto.createHmac('sha256', Buffer.from(MEMBER_KEY.env.MEMBER_ID_PEPPER, 'base64'))
    .update(plain, 'utf8').digest('hex');
  return 'm_' + h.slice(0, 32);
}

/** 会员号 → 页面展示的脱敏 ID（后 3 位）。 */
export function memberMaskedId(plain) {
  const chars = Array.from(plain);
  return chars.length <= 3 ? '****' : '****' + chars.slice(-3).join('');
}

const TEST_PRIVATE_KEY = crypto.createPrivateKey({
  key: Buffer.from(MEMBER_KEY.privateKeyB64, 'base64'),
  format: 'der', type: 'pkcs8'
});

/**
 * 会员号 → 公钥指纹 keyId（SPKI DER 的 SHA-256 前 16 个 hex 字符，与 lib/member-id.js 一致）。
 */
export function memberKeyId(publicKeyB64) {
  return crypto.createHash('sha256')
    .update(Buffer.from(publicKeyB64, 'base64'))
    .digest('hex').slice(0, 16);
}

/**
 * 用测试私钥解开一条 `midp:v2:…`（或历史 `midp:v1:…`）令牌，返回会员号原文。
 * 只用于验证「持私钥 + 令牌能还原原文」；服务端代码中不存在等价能力。
 */
export function openMember(token) {
  if (token === '') return '';
  if (typeof token !== 'string') throw new Error('非法会员号密文');
  const parts = token.split(':');
  if (parts[0] !== 'midp') throw new Error('不是 midp 令牌');
  let version;
  let keyId = '';
  let off = 2;
  if (parts[1] === 'v2') {
    if (parts.length !== 9) throw new Error('不是 midp:v2 令牌');
    version = 'v2';
    keyId = parts[2];
    off = 3;
  } else if (parts[1] === 'v1') {
    if (parts.length !== 8) throw new Error('不是 midp:v1 令牌');
    version = 'v1';
  } else {
    throw new Error('不支持的 midp 令牌版本：' + parts[1]);
  }
  const ref = parts[off];
  const maskB64 = parts[off + 1];
  const wrappedB64 = parts[off + 2];
  const ivB64 = parts[off + 3];
  const ctB64 = parts[off + 4];
  const tagB64 = parts[off + 5];
  const dek = crypto.privateDecrypt(
    { key: TEST_PRIVATE_KEY, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(wrappedB64, 'base64url')
  );
  try {
    if (dek.length !== 32) throw new Error('DEK 长度异常');
    const ct = Buffer.from(ctB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, Buffer.from(ivB64, 'base64url'), { authTagLength: 16 });
    const aad = version === 'v2'
      ? 'member_id|midp|v2|' + keyId + '|' + ref
      : 'member_id|midp|v1|' + ref;
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const expectedMask = Buffer.from(maskB64, 'base64url').toString('utf8');
    if (memberMaskedId(plain) !== expectedMask) throw new Error('脱敏标签不符');
    return plain;
  } finally {
    dek.fill(0);
  }
}

export const ADMIN_USERNAME = 'admin';
export const ADMIN_PASSWORD = 'test-admin-pw';
export const PLAYER_PASSWORD = 'test-player-pw';

/** 员工 token 缓存（按实例）。scan() 需要「员工开始本局」才能登记成功。 */
const staffTokenCache = new WeakMap();
/**
 * 测试库连接串。**必须**由 test/run.mjs 注入（它会起临时容器并算好端口）。
 * 不设默认值：宁可报错，也不要让测试误连到开发库上执行 DROP SCHEMA。
 */
export function databaseUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      '未设置 TEST_DATABASE_URL。请用 `npm test` 运行（会自动起临时数据库），'
      + '或显式指定一个可清空的库：TEST_DATABASE_URL=postgres://... node --test test/'
    );
  }
  return url;
}

/** 清空 public schema：每个测试文件从零开始，避免上一轮残留影响计数断言。 */
export async function resetSchema(url = databaseUrl()) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  } finally {
    await c.end();
  }
}

/** 直接连库执行一段查询（用于验证触发器、制造「已锁定但未归档」等状态）。 */
export async function withDb(fn, url = databaseUrl()) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 启动 server.js 子进程并等待 /api/sessions 可用。
 * 失败时把子进程日志一并抛出——启动阶段最常见的错误是库连不上。
 */
export async function startServer({ port, databaseUrl: dbUrl = databaseUrl(), env = {} } = {}) {
  const listenPort = port || await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PORT: String(listenPort),
      ADMIN_USERNAME,
      ADMIN_PASSWORD,
      PLAYER_SESSION_PASSWORD: PLAYER_PASSWORD,
      ARCHIVE_TZ_OFFSET_MIN: '480',
      // 下注倒计时默认拉到 10 分钟：绝大多数用例验证的是草稿/提交/归档语义，
      // 不希望「到点自动提交」的定时器在测试跑到一半时插手。
      // 需要验证倒计时的用例自己传短窗口（见 bet-timer.test.mjs）。
      BET_WINDOW_MS: '600000',
      ...MEMBER_ENV,
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });

  let exited = false;
  child.once('exit', () => { exited = true; });

  const base = 'http://127.0.0.1:' + listenPort;
  const deadline = Date.now() + 20000;
  for (;;) {
    if (exited) {
      throw new Error('服务启动即退出：\n' + log);
    }
    try {
      const r = await fetch(base + '/api/sessions', { signal: AbortSignal.timeout(1000) });
      if (r.ok) break;
    } catch {
      /* 未就绪，继续等 */
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('服务 20 秒内未就绪：\n' + log);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    base,
    port: listenPort,
    get log() { return log; },
    /**
     * 模拟实例**崩溃**：SIGKILL，不给优雅退出的机会。
     *
     * 与 stop() 的区别是本文件里最要紧的一处：stop 走 SIGTERM，进程还有机会
     * 收尾（关连接、落盘）；而 OOM、机器被回收、网络分区都是「没有遗言」。
     * 带归属的方案（presence 记 instanceId）在这里就会露馅 —— 崩溃实例的玩家
     * 没人接手。用例必须用 crash() 才能测出这一点。
     */
    async crash() {
      if (exited) return;
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await done;
      exited = true;
    },
    async stop() {
      if (exited) return;
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await done;
      clearTimeout(timer);
      exited = true;
    }
  };
}

/** 极简 HTTP 客户端：JSON 接口返回 { status, body }，CSV 接口返回 { status, text, headers }。 */
export function makeClient(base) {
  const call = async (method, p, body) => {
    const opt = { method, signal: AbortSignal.timeout(15000) };
    if (body !== undefined) {
      opt.headers = { 'Content-Type': 'application/json' };
      opt.body = JSON.stringify(body);
    }
    const r = await fetch(base + p, opt);
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('text/csv')) {
      // 用 Buffer 解码而不是 res.text()：fetch 的 text() 会按规范吃掉 BOM，
      // 而「CSV 必须带 BOM」正是要验的契约。
      const buffer = Buffer.from(await r.arrayBuffer());
      return { status: r.status, headers: r.headers, text: buffer.toString('utf8'), buffer, body: null };
    }
    return { status: r.status, headers: r.headers, text: null, body: await r.json() };
  };

  return {
    get: (p) => call('GET', p),
    post: (p, body = {}) => call('POST', p, body),
    put: (p, body = {}) => call('PUT', p, body),
    del: (p, body = {}) => call('DELETE', p, body)
  };
}

/* ---------- SSE ---------- */

/**
 * 极简 SSE 客户端：按帧解析 event / id / data，支持等待条件成立。
 *  - headers 用于模拟 EventSource 自动重连：浏览器会把上次的 id 放进 Last-Event-ID
 *  - 每条事件的 id 就是该帧的 `id:` 行；没有该行时为 null（未推进断点）
 *  - retry：服务端下发的重连间隔（毫秒），没下发时为 null
 */
export function openSse(url, { headers = {} } = {}) {
  const events = [];
  const ctrl = new AbortController();
  let retry = null;

  const ready = (async () => {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error('SSE 连接失败：' + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const lines = chunk.split('\n');
            const ev = lines.find((l) => l.startsWith('event: '));
            const data = lines.find((l) => l.startsWith('data: '));
            const id = lines.find((l) => l.startsWith('id: '));
            const rt = lines.find((l) => l.startsWith('retry: '));
            if (rt) retry = Number(rt.slice(7));
            if (!ev) continue; // retry / 心跳注释不是事件
            events.push({
              event: ev.slice(7),
              id: id ? id.slice(4) : null,
              data: data ? JSON.parse(data.slice(6)) : null
            });
          }
        }
      } catch {
        /* abort 或断连，正常结束 */
      }
    })();
    return res;
  })();

  return {
    events,
    ready,
    get retry() { return retry; },
    close: () => ctrl.abort(),
    async waitFor(pred, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (events.some(pred)) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    }
  };
}

/* ---------- 领域动作：与前端调用的是同一批接口 ---------- */

/** 用启动时引导创建的管理员账号登录（管理员免场次口令，操作类用例都走它）。 */
export async function login(api, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  const r = await api.post('/api/staff-login', { username, password });
  if (!r.body || !r.body.token) throw new Error('登录失败：' + JSON.stringify(r.body));
  return r.body; // { token, sid, sessions, user }
}

export async function unlock(api, sid, password = PLAYER_PASSWORD) {
  return api.post('/api/session-unlock', { sid, password });
}

/* ---------- 席位（每个「设备」一个固定 deviceId，跨轮次复用） ---------- */

let deviceSeq = 0;
/** 生成测试用设备标识（形如 d1-xxxx，符合 [A-Za-z0-9_-]{8,64}）。 */
export function newDeviceId() {
  deviceSeq += 1;
  return 'd' + deviceSeq + '-' + crypto.randomBytes(6).toString('hex');
}

/** 占一个席位；返回 { status, body, deviceId }。 */
export async function joinSeat(api, sid, ut, seatNo, deviceId = newDeviceId()) {
  const r = await api.post('/api/join', { sid, ut, deviceId, seatNo });
  return { ...r, deviceId };
}

/** 场内第一个空席位号；没有空位返回 0。 */
export async function firstFreeSeat(api, sid, ut, deviceId = '') {
  const q = '/api/seats?sid=' + encodeURIComponent(sid) + '&ut=' + encodeURIComponent(ut)
    + (deviceId ? '&deviceId=' + encodeURIComponent(deviceId) : '');
  const r = await api.get(q);
  const seats = (r.body && r.body.seats) || [];
  const free = seats.find((s) => !s.occupied);
  return free ? free.no : 0;
}

/**
 * 扫码登记：自动完成「设备选席位 → 扫码」两步。
 * 同一 (场次, 会员号) 复用同一个虚拟设备与席位，重复调用保持幂等（与真实浏览器一致）。
 */
const deviceSeats = new Map(); // `${sid}|${content}` -> { deviceId, seatNo }

export async function scanWithDevice(api, sid, ut, content, deviceId, seatNo) {
  const key = sid + '|' + content;
  let binding = deviceSeats.get(key);
  if (!binding || (deviceId && deviceId !== binding.deviceId)) {
    const dev = deviceId || newDeviceId();
    const no = seatNo || await firstFreeSeat(api, sid, ut);
    if (!no) throw new Error('场次 ' + sid + ' 没有空席位');
    const j = await joinSeat(api, sid, ut, no, dev);
    if (!j.body || !j.body.ok) throw new Error('选座失败：' + JSON.stringify(j.body));
    binding = { deviceId: dev, seatNo: j.body.seatNo };
    deviceSeats.set(key, binding);
  }
  return api.post('/api/scan', { sid, ut, content, deviceId: binding.deviceId });
}

/** 用管理员登录并缓存 token（scan 自动开本局用）。 */
async function adminTokenFor(api) {
  if (staffTokenCache.has(api)) return staffTokenCache.get(api);
  const r = await api.post('/api/staff-login', { username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  const tk = r.body && r.body.token;
  if (tk) staffTokenCache.set(api, tk);
  return tk;
}

export function scan(api, sid, ut, content) {
  return scanWithDevice(api, sid, ut, content).then(async (r) => {
    // 场次被重建 / 席位被清掉时，重新走一遍选座（测试文件之间会 DROP SCHEMA）
    if (r.body && r.body.code === 'seat_required') {
      deviceSeats.delete(sid + '|' + content);
      return scanWithDevice(api, sid, ut, content);
    }
    // 本局还没开始（员工端没点「开始本局」）：玩家端此时不能登记。
    // 绝大多数用例验证的是登记之后的语义，这里替员工把开局补上再重试一次。
    if (r.body && r.body.code === 'round_not_started') {
      const tk = await adminTokenFor(api);
      if (tk) {
        await startRound(api, tk, sid);
        return scanWithDevice(api, sid, ut, content);
      }
    }
    return r;
  });
}

/** pid 入参统一按「会员号原文」传，内部折算成接口里的盲索引 ref。 */
export function predict(api, sid, ut, pid, oddEven, number) {
  return api.post('/api/predict', { sid, ut, pid: memberRef(pid), oddEven, number });
}

export function confirm(api, token, sid, number) {
  return api.post('/api/confirm', { token, sid, number });
}

export function resetRound(api, token, sid) {
  return api.post('/api/reset', { token, sid });
}

/** 员工端点「开始本局」：玩家端从奖品页放行到提交预测的唯一信号。
 *  大多数用例只关心「登记 → 提交 → 开奖」，不关心等待态，所以 scan() 会在
 *  被 round_not_started 挡住时自动补这一下（见下面的 ensureStarted）。 */
export function startRound(api, token, sid) {
  return api.post('/api/start', { token, sid });
}

export function summary(api, token, query = '') {
  return api.get('/api/archive/summary?token=' + encodeURIComponent(token) + query);
}

export function exportCsv(api, token, { level = 'detail', query = '' } = {}) {
  return api.get(
    '/api/archive/export.csv?token=' + encodeURIComponent(token)
    + '&level=' + encodeURIComponent(level) + query
  );
}

/* ---------- CSV ---------- */

/** RFC 4180 解析：支持引号包裹、内部双写引号、CRLF/LF 混排。 */
export function parseCsv(text) {
  const s = String(text).replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 1; } else { quoted = false; }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\r' && s[i + 1] === '\n') {
      row.push(cell); rows.push(row); row = []; cell = ''; i += 1; continue;
    }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** CSV → { header, rows, records }；records 为按列名取值的对象数组。 */
export function toTable(text) {
  const rows = parseCsv(text);
  const header = rows[0] || [];
  const body = rows.slice(1);
  return {
    header,
    rows: body,
    records: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])))
  };
}

/**
 * 按会员号筛出明细行：CSV 的「會員號密文」列是 midp 令牌，服务端不解密；
 * 测试用测试私钥解开后按原文/ref 匹配（空密文的历史行不参与匹配）。
 */
export function rowsOf(table, memberId) {
  return table.records.filter((r) => {
    const token = r['會員號密文'];
    if (!token) return false;
    let plain;
    try { plain = openMember(token); } catch { return false; }
    if (plain === memberId) return true;
    try { return memberRef(plain) === memberId; } catch { return false; }
  });
}

/** 按会员号取一行，找不到直接报错（避免断言在 undefined 上静默通过）。 */
export function rowOf(table, memberId) {
  const found = rowsOf(table, memberId)[0];
  if (!found) throw new Error('CSV 中找不到会员号 ' + memberId + '；实际：' + JSON.stringify(table.records));
  return found;
}
