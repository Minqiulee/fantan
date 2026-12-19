#!/usr/bin/env node
/**
 * dev-local.mjs — 一键起本地开发环境（Postgres + 应用）
 * ------------------------------------------------------------------
 *   npm run dev:local                          起库 + 起服务，等 /readyz 通过后打印入口
 *   npm run dev:local -- status                查看容器 / 配置 / 应用状态
 *   npm run dev:local -- down                  停应用与库（数据保留）
 *   npm run dev:local -- down --reset          删除容器（需再加 --yes-reset，数据不可恢复）
 *   npm run dev:local -- --port 3001           指定应用端口
 *   node scripts/dev-local.mjs --help
 *
 * 设计约束：
 *  - MEMBER_ID_PEPPER 首次随机生成后写入 .env.local，之后只复用。改了等于剪断所有会员号身份线。
 *  - 不生成也不保存会员号私钥：RSA 密钥对由管理员在 /admin 设置密码时由浏览器本地生成，
 *    服务端只收公钥与 Argon2id 加密的私钥备份。脚本不碰这一块。
 *  - .env.local 权限 0600 且必须进 .gitignore；管理员密码只在首次生成时打印一次。
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env.local');
const CONTAINER = 'oddeven-pg';
const DB_NAME = 'oddeven';
const DB_USER = 'postgres';
const DB_PASS = 'postgres';
const DB_PORT = 5432;
const PG_IMAGE = 'postgres:16';

const HELP = `用法: npm run dev:local -- [up|down|status] [选项]

命令:
  up        起 Postgres + 应用（默认），等待 /readyz 通过后打印入口
  down      停应用与 Postgres 容器（数据保留）
  status    查看容器、配置与应用就绪状态

选项:
  --port N        应用端口，默认 3000（也读 .env.local 的 PORT）
  --reset         配合 down：删除 Postgres 容器，数据全部丢失
  --yes-reset     配合 down --reset：确认删除（不加不会执行）
  -h, --help      显示帮助

首次启动会生成 .env.local（0600，勿提交）：
  MEMBER_ID_PEPPER      随机生成一次，之后复用，不可更换
  ADMIN_PASSWORD        随机生成一次，只打印一次
  DATABASE_URL          指向本脚本起的本地 Postgres
  其余场景口令用本地默认值，可在 .env.local 里自行改

首次扫码前，必须先登录 /admin →「会员号加密密码」设置密码，
由浏览器生成 RSA 密钥对并把公钥上传服务端；否则 /api/scan 返回 503。`;

const argv = process.argv.slice(2);
let command = 'up';
const opts = { port: null, reset: false, yesReset: false, help: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === 'up' || a === 'start') command = 'up';
  else if (a === 'down' || a === 'status') command = a;
  else if (a === '--port') opts.port = Number(argv[++i]);
  else if (a === '--reset') opts.reset = true;
  else if (a === '--yes-reset') opts.yesReset = true;
  else if (a === '-h' || a === '--help') opts.help = true;
  else fail(`未知参数：${a}（用 --help 看用法）`);
}
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}
if (opts.port !== null && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
  fail('--port 必须是 1–65535 的整数');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message, code = 1) {
  console.error(`[dev] ${message}`);
  process.exit(code);
}

function readEnvFile() {
  const out = {};
  if (!fs.existsSync(ENV_FILE)) return out;
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return out;
}

const KNOWN_KEYS = [
  'DATABASE_URL', 'PORT', 'ADMIN_USERNAME', 'ADMIN_PASSWORD',
  'PLAYER_SESSION_PASSWORD', 'STAFF_SESSION_PASSWORD',
  'ARCHIVE_TZ_OFFSET_MIN', 'MEMBER_ID_PEPPER',
];

function writeEnvFile(env) {
  const extras = Object.keys(env).filter((k) => !KNOWN_KEYS.includes(k) && k);
  const lines = [
    '# 由 scripts/dev-local.mjs 生成，勿提交到仓库',
    '# MEMBER_ID_PEPPER 一旦生成不可更换，换了等于剪断会员号身份线',
    ...KNOWN_KEYS.filter((k) => env[k] !== undefined).map((k) => `${k}=${env[k]}`),
    ...extras.map((k) => `${k}=${env[k]}`),
  ];
  fs.writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(ENV_FILE, 0o600);
}

function ensureConfig() {
  const env = readEnvFile();
  const fresh = {};
  if (!env.MEMBER_ID_PEPPER) {
    env.MEMBER_ID_PEPPER = crypto.randomBytes(32).toString('base64');
    fresh.pepper = true;
  }
  if (!env.ADMIN_PASSWORD) {
    env.ADMIN_PASSWORD = crypto.randomBytes(18).toString('base64url');
    fresh.adminPassword = env.ADMIN_PASSWORD;
  }
  const port = opts.port ?? Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('PORT 配置非法，请用 --port 指定');
  env.PORT = String(port);
  env.DATABASE_URL = `postgres://${DB_USER}:${DB_PASS}@127.0.0.1:${DB_PORT}/${DB_NAME}`;
  env.ADMIN_USERNAME ||= 'admin';
  env.PLAYER_SESSION_PASSWORD ||= '8888';
  env.STAFF_SESSION_PASSWORD ||= '7777';
  env.ARCHIVE_TZ_OFFSET_MIN ||= '480';
  writeEnvFile(env);
  return { env, port, fresh };
}

function docker(args) {
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  if (r.error) fail(`Docker 不可用：${r.error.message}。请安装 Docker 并启动 daemon`);
  return r;
}

function run(cmd, args, extra = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...extra });
  if (r.error) fail(`${cmd} 执行失败：${r.error.message}`);
  return r.status === 0;
}

function containerRunning() {
  const r = docker(['inspect', '-f', '{{.State.Running}}', CONTAINER]);
  if (r.status !== 0) return { exists: false, running: false };
  return { exists: true, running: r.stdout.trim() === 'true' };
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function waitPostgres(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = docker(['exec', CONTAINER, 'pg_isready', '-U', DB_USER, '-d', DB_NAME]);
    if (r.status === 0 && /accepting connections/.test(r.stdout)) return;
    await sleep(500);
  }
  fail(`Postgres 在 ${timeoutMs / 1000}s 内未就绪，执行 docker logs ${CONTAINER} 看原因`);
}

async function waitReady(port, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) fail(`应用在就绪前退出，退出码 ${child.exitCode}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return;
    } catch {
      // 还没起来，继续等
    }
    await sleep(300);
  }
  fail(`应用在 ${timeoutMs / 1000}s 内未通过 /readyz，检查上面的启动日志`);
}

function startContainer() {
  const { exists, running } = containerRunning();
  if (running) {
    console.log(`[dev] Postgres 容器 ${CONTAINER} 已在运行`);
    return;
  }
  if (exists) {
    console.log(`[dev] 启动已有 Postgres 容器 ${CONTAINER}`);
    if (!run('docker', ['start', CONTAINER])) fail('启动 Postgres 容器失败');
    return;
  }
  if (!isPortFree(DB_PORT)) {
    fail(`本机 ${DB_PORT} 端口已被占用，且没有 ${CONTAINER} 容器。先释放端口或停掉占用它的服务`);
  }
  console.log(`[dev] 起 Postgres 容器 ${CONTAINER}（${PG_IMAGE}）`);
  const ok = run('docker', [
    'run', '-d', '--name', CONTAINER,
    '-e', `POSTGRES_PASSWORD=${DB_PASS}`,
    '-e', `POSTGRES_DB=${DB_NAME}`,
    '-p', `${DB_PORT}:5432`,
    PG_IMAGE,
  ]);
  if (!ok) fail('创建 Postgres 容器失败');
}

function doUp() {
  const { env, port, fresh } = ensureConfig();
  if (fresh.pepper) console.log('[dev] 已生成 MEMBER_ID_PEPPER，写入 .env.local（不可更换）');
  if (fresh.adminPassword) {
    console.log(`[dev] 首次生成管理员密码（${env.ADMIN_USERNAME}）：${fresh.adminPassword}`);
    console.log('[dev] 已写入 .env.local，之后不再打印，请自行保管');
  }
  if (docker(['info'], { encoding: 'utf8' }).status !== 0) fail('Docker daemon 不可用，请先启动 Docker');
  if (!isPortFree(port)) fail(`应用端口 ${port} 已被占用，用 --port 换一个`);

  startContainer();

  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'pg'))) {
    console.log('[dev] 安装依赖 ...');
    if (!run('npm', ['install'], { cwd: ROOT })) fail('npm install 失败');
  }

  // 必须先等库真的能连，再拉应用：server.js 启动即做 initDb + bootstrap，
  // 容器刚起来时连接会被 reset，直接退出（ECONNRESET）。
  waitPostgres()
    .then(() => {
      console.log(`[dev] 启动应用（端口 ${port}）...`);
      const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        stdio: 'inherit',
      });

      let stopping = false;
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
          if (stopping) return;
          stopping = true;
          console.log('\n[dev] 收到 ' + sig + '，停止应用（Postgres 容器保留）');
          child.kill(sig);
        });
      }
      child.on('error', (e) => fail(`应用启动失败：${e.message}`));
      child.on('exit', (code) => {
        if (stopping) process.exit(0);
        process.exit(code ?? 1);
      });
      return waitReady(port, child).then(() => child);
    })
    .then(() => {
      console.log('\n[dev] 本地环境就绪：');
      console.log(`  玩家端  http://localhost:${port}/`);
      console.log(`  员工端  http://localhost:${port}/staff`);
      console.log(`  管理端  http://localhost:${port}/admin`);
      console.log(`  大屏    http://localhost:${port}/bigscreen`);
      console.log('  首次扫码前须在 /admin →「会员号加密密码」设置密码（浏览器生成 RSA 密钥对并上传公钥）');
      console.log('  Ctrl+C 停应用；停库用 npm run dev:local -- down\n');
    })
    .catch((e) => fail(e.message));
}

async function doStatus() {
  const env = readEnvFile();
  const port = opts.port ?? Number(env.PORT || 3000);
  const { exists, running } = containerRunning();
  console.log(`[dev] Postgres 容器 ${CONTAINER}: ${exists ? (running ? '运行中' : '已停止') : '不存在'}`);
  console.log(`[dev] .env.local: ${fs.existsSync(ENV_FILE) ? '存在' : '不存在'}`);
  console.log(`[dev] MEMBER_ID_PEPPER: ${env.MEMBER_ID_PEPPER ? '已配置' : '未配置'}`);
  console.log(`[dev] 应用端口: ${port}`);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(1500) });
    console.log(`[dev] 应用 /readyz: ${r.status} ${r.ok ? 'ready' : 'not ready'}`);
  } catch {
    console.log('[dev] 应用 /readyz: 不可达');
  }
}

function doDown() {
  if (opts.reset) {
    if (!opts.yesReset) {
      fail('删除容器会丢掉本地全部数据且不可恢复；确认请加 --yes-reset', 2);
    }
    console.warn(`[dev] 警告：删除容器 ${CONTAINER}，本地数据全部丢失且不可恢复`);
    if (containerRunning() && !run('docker', ['stop', CONTAINER])) fail('停止容器失败');
    if (!run('docker', ['rm', '-f', CONTAINER])) fail('删除容器失败');
    console.log('[dev] 容器已删除，.env.local 未改动（pepper 仍沿用，但旧数据已不存在）');
    return;
  }
  const { exists, running } = containerRunning();
  if (exists && running) {
    if (!run('docker', ['stop', CONTAINER])) fail('停止容器失败');
    console.log('[dev] Postgres 容器已停止，数据保留');
  } else {
    console.log(`[dev] Postgres 容器 ${exists ? '已停止' : '不存在'}，无需操作`);
  }
}

if (command === 'up') doUp();
else if (command === 'status') doStatus().catch((e) => fail(e.message));
else doDown();
