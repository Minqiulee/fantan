#!/usr/bin/env node
/**
 * member-decrypt.mjs — 会员号（用户 ID）密文解密命令行
 * ==================================================================
 * 与 lib/member-id.js 的 seal() 严格对称：`mid:v<版本>:<iv>:<密文>:<tag>`，
 * AES-256-GCM，AAD = `member_id|v<版本>`，版本号决定用哪把密钥。
 *
 * 为什么单独做一个脚本，而不是让运维去 node -e 拼几行：
 *   拼出来的解密代码没有输入校验、没有格式校验、失败时报错信息含糊，
 *   而且随手就把密钥和明文写进 shell 历史。解密是「把隐私还原成原文」
 *   的动作，越少临时脚本越好。
 *
 * 用法：
 *   node scripts/member-decrypt.mjs 'mid:v1:...'                     # 单条
 *   node scripts/member-decrypt.mjs --env .env 'mid:v1:...'           # 从 .env 取密钥
 *   node scripts/member-decrypt.mjs --env .env --file enc.txt          # 批量（每行一条）
 *   node scripts/member-decrypt.mjs --env .env --csv 导出.csv --column 会员号密文  # 直接读导出的列
 *   cat enc.txt | node scripts/member-decrypt.mjs --env .env -          # 管道
 *   node scripts/member-decrypt.mjs --dek <base64-32B> 'mid:v1:...'     # 裸 DEK 直给
 *   node scripts/member-decrypt.mjs --env .env --ref m_3f2a... 'mid:v1:...'  # 顺带校验身份
 *   node scripts/member-decrypt.mjs --env .env --json 'mid:v1:...'      # 结构化输出
 *   node scripts/member-decrypt.mjs --selftest                          # 无需密钥的自检
 *
 * 密钥来源（优先级从高到低）：
 *   1. 命令行：--dek / --wrapped + --private
 *   2. 环境变量：MEMBER_ID_DEK_<n> / MEMBER_ID_KEY_<n> + MEMBER_ID_KEY_<n>_PRIVATE
 *   3. --env <文件>：只补齐环境变量里没有的键（shell 里已有的优先）
 *
 * 退出码：
 *   0 成功    1 内部错误    2 参数/输入不合法
 *   3 密钥配置缺失或损坏     4 解密失败（认证不过/格式坏）
 *   5 ref 校验不一致
 *
 * 注意：明文一旦打上屏幕就会留痕（终端回滚、审计日志、CI 输出）。
 * 生产环境解密请配 --out，并只对具体工单涉及的那几条密文操作。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import process from 'node:process';

/* ---------------- 与 lib/member-id.js 对齐的格式常量 ---------------- */
const CIPHER_PREFIX = 'mid';
const SEALED_RE = /^mid:v(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;
const AAD_PREFIX = 'member_id|v';
const IV_LEN = 12;
const TAG_LEN = 16;
const REF_PREFIX = 'm_';
const REF_HEX_LEN = 32;
/** 明文上限：与 lib 的 MAX_PLAIN_LEN 一致。超长一定是拿错了密文。 */
const MAX_PLAIN_LEN = 1024;
/** 密文总长上限：正常一条 < 200 字符，给足余量，防止把整行日志当密文喂进来。 */
const MAX_CIPHER_LEN = 4096;

const EXIT = { OK: 0, INTERNAL: 1, USAGE: 2, KEY: 3, DECRYPT: 4, REF: 5 };

class CliError extends Error {
  constructor(message, code, hint) {
    super(message);
    this.name = 'CliError';
    this.exitCode = code;
    this.hint = hint || '';
  }
}
const usageError = (m, h) => new CliError(m, EXIT.USAGE, h);
const keyError = (m, h) => new CliError(m, EXIT.KEY, h);
const decryptError = (m, h) => new CliError(m, EXIT.DECRYPT, h);

/* ---------------- 参数解析 ---------------- */

const HELP = `
用法: node scripts/member-decrypt.mjs [选项] [密文 ...]

输入:
  密文 ...              一条或多条 mid:v<版本>:<iv>:<ct>:<tag>
  -                     从 stdin 读（每行一条，忽略空行与 # 开头的注释）
  --file <路径>         从文件读密文，每行一条
  --csv <路径>          从导出 CSV 直接取一列（RFC 4180 解析，能处理引号内逗号/换行/BOM）
  --column <列名|序号>  配 --csv 用：列名（如「会员号密文」）或 1 起的列序号

密钥:
  --dek <值>            裸 DEK（base64，32 字节）；多版本写 v1:<b64>,v2:<b64>
  --wrapped <值>        RSA-OAEP 包裹后的 DEK（base64），需配 --private
  --private <值>        RSA 私钥（PEM 文本，或 base64 后的 PEM），需配 --wrapped
  --env <路径>          读取 .env 补齐环境变量（可重复或逗号分隔，不覆盖已存在的同名变量）
  --pepper <值>         ref 校验用（base64）；也可由 MEMBER_ID_PEPPER 提供

输出:
  --json                输出 JSON 数组：cipher/version/plain/ref
  --out <路径>          明文写入文件（权限 0600），不回显到终端
  --quiet               不输出提示，只输出结果
  --verbose             在 stderr 打印密钥版本与耗时

其他:
  --ref <值>            校验解出的明文是否对应这个 ref（可逗号分隔，或重复给）
  --selftest            用随机密钥跑一遍加解密，验证脚本本身可用
  -h, --help            显示本帮助

示例:
  node scripts/member-decrypt.mjs --env .env 'mid:v1:xxxxxxxx:yyyy:zzzz'
  node scripts/member-decrypt.mjs --env .env --file enc.txt --json
  node scripts/member-decrypt.mjs --env .env --csv archive-detail.csv --column 会员号密文 --out plain.txt
  node scripts/member-decrypt.mjs --env .env --ref m_3f2a1b... 'mid:v1:...'
  MEMBER_ID_DEK_1=... node scripts/member-decrypt.mjs 'mid:v1:...'
`;

function takeValue(argv, i, flag) {
  const v = argv[i];
  if (v === undefined || v.startsWith('--')) throw usageError(flag + ' 缺少参数值');
  return v;
}

function parseArgs(argv) {
  const out = {
    inputs: [], file: '', csv: '', column: '', envs: [], pepper: '',
    dek: '', wrapped: '', privateKey: '',
    refs: [], json: false, out: '', quiet: false, verbose: false, selftest: false, help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '-h': case '--help': out.help = true; break;
      case '--selftest': out.selftest = true; break;
      case '--json': out.json = true; break;
      case '--quiet': out.quiet = true; break;
      case '--verbose': out.verbose = true; break;
      case '--file': out.file = takeValue(argv, ++i, a); break;
      case '--csv': out.csv = takeValue(argv, ++i, a); break;
      case '--column': out.column = takeValue(argv, ++i, a); break;
      case '--out': out.out = takeValue(argv, ++i, a); break;
      case '--env':
        for (const p of String(takeValue(argv, ++i, a)).split(',')) {
          if (p.trim()) out.envs.push(p.trim());
        }
        break;
      case '--dek': out.dek = takeValue(argv, ++i, a); break;
      case '--wrapped': out.wrapped = takeValue(argv, ++i, a); break;
      case '--private': out.privateKey = takeValue(argv, ++i, a); break;
      case '--pepper': out.pepper = takeValue(argv, ++i, a); break;
      case '--ref':
        for (const r of String(takeValue(argv, ++i, a)).split(',')) {
          if (r.trim()) out.refs.push(r.trim());
        }
        break;
      case '--': out.inputs.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a === '-') out.inputs.push('-');
        else if (a.startsWith('--')) throw usageError('未知选项 ' + a, '用 --help 看可用选项');
        else out.inputs.push(a);
    }
  }
  return out;
}

/* ---------------- .env 读取（不覆盖已有环境变量） ---------------- */

function parseEnvFile(path) {
  if (!fs.existsSync(path)) throw usageError('--env 文件不存在：' + path);
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (e) {
    throw usageError('--env 文件读不出来：' + path + '（' + e.code + '）');
  }
  const pairs = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    pairs[m[1]] = value;
  }
  return pairs;
}

function applyEnvFile(path) {
  const pairs = parseEnvFile(path);
  let n = 0;
  for (const [k, v] of Object.entries(pairs)) {
    if (!k.startsWith('MEMBER_ID_')) continue;              // 只认这一族的键，不污染其他环境
    if (process.env[k] === undefined || process.env[k] === '') {
      process.env[k] = v;
      n += 1;
    }
  }
  return n;
}

/* ---------------- 密钥 ---------------- */

function decodeB64(name, raw, { urlSafe = false } = {}) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) throw keyError(name + ' 为空');
  if (!/^[A-Za-z0-9+/=_-]+$/.test(s)) throw keyError(name + ' 不是合法的 base64');
  let buf;
  try {
    buf = Buffer.from(s, urlSafe ? 'base64url' : 'base64');
  } catch (e) {
    throw keyError(name + ' 解不出字节');
  }
  if (!buf.length) throw keyError(name + ' 解出 0 字节');
  return buf;
}

/** 裸 PEM 或 base64(PEM) 都认。 */
function pemFromValue(raw, name) {
  const s = String(raw || '').trim();
  if (!s) throw keyError(name + ' 为空');
  if (s.includes('-----BEGIN')) return s.replace(/\\n/g, '\n');
  const text = decodeB64(name, s).toString('utf8');
  if (!text.includes('-----BEGIN')) throw keyError(name + ' 里没有 PEM 头');
  return text;
}

/** 解析 CLI 的 --dek/--wrapped：`<b64>` 或 `v1:<b64>,v2:<b64>`。 */
function parseVersionedArg(flag, raw, defaultVersion) {
  const map = new Map();
  for (const chunk of String(raw).split(',')) {
    const item = chunk.trim();
    if (!item) continue;
    const m = /^v?(\d+)\s*[:=]\s*(.+)$/i.exec(item);
    if (m) map.set(Number(m[1]), m[2].trim());
    else map.set(defaultVersion, item);
  }
  if (!map.size) throw usageError(flag + ' 没有解析出任何值');
  for (const v of map.keys()) {
    if (!Number.isInteger(v) || v < 1 || v > 9999) throw usageError(flag + ' 的版本号不合法：' + v);
  }
  return map;
}

/**
 * 组装 { 版本 -> DEK }。
 *
 * 与 lib 的差异：lib 在启动时要求**全部**版本可用（服务缺任何一版就起不来，这是对的）；
 * 这个脚本只解一条密文，某个版本配置坏了不该拦住别的版本，所以坏版本先记进
 * problems，等真的要用它时报错，错误信息里带上原因。
 */
function buildKeyring(cli, problems) {
  const keys = new Map();

  // 1) 环境变量
  const versions = new Set();
  for (const name of Object.keys(process.env)) {
    const m = /^MEMBER_ID_(?:KEY|DEK)_(\d+)(?:_PRIVATE)?$/.exec(name);
    if (m) versions.add(Number(m[1]));
  }
  for (const v of Array.from(versions).sort((a, b) => a - b)) {
    const rawDek = process.env['MEMBER_ID_DEK_' + v];
    const wrapped = process.env['MEMBER_ID_KEY_' + v];
    const privRaw = process.env['MEMBER_ID_KEY_' + v + '_PRIVATE'];
    try {
      if (rawDek) {
        const dek = decodeB64('MEMBER_ID_DEK_' + v, rawDek);
        if (dek.length !== 32) throw new Error('必须是 32 字节，实际 ' + dek.length);
        keys.set(v, dek);
        continue;
      }
      if (!wrapped || !privRaw) {
        throw new Error('需要 MEMBER_ID_KEY_' + v + ' 与 MEMBER_ID_KEY_' + v + '_PRIVATE（或 MEMBER_ID_DEK_' + v + '）');
      }
      keys.set(v, unwrapDek(wrapped, privRaw, 'v' + v));
    } catch (e) {
      problems.set(v, e.message);
    }
  }

  // 2) CLI 覆盖
  if (cli.dek) {
    for (const [v, raw] of parseVersionedArg('--dek', cli.dek, 1)) {
      const dek = decodeB64('--dek(v' + v + ')', raw);
      if (dek.length !== 32) throw usageError('--dek 必须是 32 字节的 DEK，实际 ' + dek.length + ' 字节');
      keys.set(v, dek);
      problems.delete(v);
    }
  }
  if (cli.wrapped || cli.privateKey) {
    if (!cli.wrapped || !cli.privateKey) throw usageError('--wrapped 与 --private 必须同时提供');
    for (const [v, raw] of parseVersionedArg('--wrapped', cli.wrapped, 1)) {
      keys.set(v, unwrapDek(raw, cli.privateKey, 'v' + v));
      problems.delete(v);
    }
  }

  if (!keys.size) {
    throw keyError(
      '没有可用的解密密钥',
      '三种给法：--env .env / --dek <base64> / MEMBER_ID_DEK_1=<base64> 环境变量'
    );
  }
  return keys;
}

function unwrapDek(wrappedB64, privRaw, label) {
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(pemFromValue(privRaw, label + ' 私钥'));
  } catch (e) {
    throw keyError(label + ' 私钥无法解析：' + e.message);
  }
  let dek;
  try {
    dek = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      decodeB64(label + ' 包裹后的 DEK', wrappedB64)
    );
  } catch (e) {
    throw keyError(label + ' 解不开包裹的 DEK（私钥不匹配或密文损坏）：' + e.message);
  }
  if (dek.length !== 32) throw keyError(label + ' 解出的 DEK 不是 32 字节（' + dek.length + '）');
  return dek;
}

/* ---------------- 解密 ---------------- */

/** 输入清洗：去空白、去可能被复制的引号/JSON 引号。 */
function normalizeInput(raw, where) {
  let s = String(raw == null ? '' : raw);
  s = s.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  s = s.trim();
  if (!s) throw usageError(where + ' 是空字符串');
  if (s.length > MAX_CIPHER_LEN) throw usageError(where + ' 过长（' + s.length + '），正常密文不到 200 字符');
  if (/[\r\n\t]/.test(s)) throw usageError(where + ' 含换行或制表符，看起来不像单条密文');
  return s;
}

function parseCipher(cipher, where) {
  if (cipher === REF_PREFIX || cipher.startsWith(REF_PREFIX)) {
    throw usageError(
      where + ' 是盲索引 ref，不是密文：ref 由 HMAC 生成，不可逆，无法还原会员号',
      '要用 ref 找原文，只能拿库里的 member_enc 字段来解'
    );
  }
  if (!cipher.startsWith(CIPHER_PREFIX + ':v')) {
    throw usageError(
      where + ' 不是本系统产生的密文（应以 mid:v<版本>: 开头）',
      '确认取的是 member_enc 字段，不是 pid / maskedId'
    );
  }
  const m = SEALED_RE.exec(cipher);
  if (!m) {
    throw decryptError(
      where + ' 密文格式不合法，应为 mid:v<版本>:<iv>:<密文>:<tag> 五段',
      '常见原因：字段被截断、被 URL 编码过、或多行拼接时断在了中间'
    );
  }
  const version = Number(m[1]);
  if (!Number.isInteger(version) || version < 1 || version > 9999) {
    throw decryptError(where + ' 的密钥版本号不合法：v' + m[1]);
  }

  const iv = decodeCipherField(m[2], 'iv', where);
  const ct = decodeCipherField(m[3], '密文', where);
  const tag = decodeCipherField(m[4], 'tag', where);
  if (iv.length !== IV_LEN) throw decryptError(where + ' 的 iv 应为 ' + IV_LEN + ' 字节，实际 ' + iv.length);
  if (tag.length !== TAG_LEN) throw decryptError(where + ' 的 auth tag 应为 ' + TAG_LEN + ' 字节，实际 ' + tag.length);
  if (!ct.length) throw decryptError(where + ' 的密文段为空');
  return { version, iv, ct, tag };
}

function decodeCipherField(seg, label, where) {
  if (!/^[A-Za-z0-9_-]+$/.test(seg)) {
    throw decryptError(where + ' 的' + label + '段含非法字符（base64url 之外）');
  }
  const buf = Buffer.from(seg, 'base64url');
  if (!buf.length) throw decryptError(where + ' 的' + label + '段解出 0 字节');
  return buf;
}

/** 明文合理性校验：解出来的东西必须是一个「像会员号」的字符串。 */
function validatePlain(plain, where) {
  if (!plain.length) throw decryptError(where + ' 解出空明文（密钥或版本号可能对不上）');
  if (plain.length > MAX_PLAIN_LEN) {
    throw decryptError(where + ' 解出的明文超过 ' + MAX_PLAIN_LEN + ' 字符，疑似密文/密钥不匹配');
  }
  if (plain.includes('\uFFFD')) {
    throw decryptError(where + ' 解出的字节不是合法 UTF-8，密钥或版本号很可能不对');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(plain)) {
    throw decryptError(where + ' 解出的明文含控制字符，拒绝输出（疑似密钥不匹配）');
  }
  return plain;
}

function decryptOne(cipher, keys, problems, where) {
  const { version, iv, ct, tag } = parseCipher(cipher, where);
  const dek = keys.get(version);
  if (!dek) {
    const why = problems.get(version);
    throw keyError(
      where + ' 缺少 v' + version + ' 的密钥',
      (why ? '该版本配置有问题：' + why + '；' : '')
      + '已配置版本：' + Array.from(keys.keys()).sort((a, b) => a - b).join(', ')
      + '。轮换期间必须保留旧版本密钥，否则旧密文永远解不开'
    );
  }

  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(AAD_PREFIX + version, 'utf8'));
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) {
    throw decryptError(
      where + ' 解密失败：GCM 认证不通过（密钥不对 / 密文被改动 / 版本号被改）',
      'AES-GCM 不做「猜」，认证失败就是失败，不会输出垃圾明文'
    );
  }
  return { version, plain: validatePlain(plain, where) };
}

/** ref 校验：解出来的明文必须能算出同一个 ref。 */
function refOf(plain, pepper) {
  return REF_PREFIX + crypto.createHmac('sha256', pepper).update(plain, 'utf8').digest('hex').slice(0, REF_HEX_LEN);
}

/* ---------------- 输入收集 ---------------- */

function readLines(path, fromStdin) {
  let text;
  try {
    text = fromStdin ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path, 'utf8');
  } catch (e) {
    throw usageError((fromStdin ? 'stdin' : path) + ' 读不出来：' + e.code);
  }
  const lines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    lines.push(line);
  }
  return lines;
}

function collectInputs(cli) {
  const items = [];   // { cipher, where }
  const positional = cli.inputs.filter((v) => v !== '-');
  positional.forEach((v, idx) => {
    items.push({ cipher: v, where: '第 ' + (idx + 1) + ' 条参数' });
  });
  if (cli.file) {
    readLines(cli.file, false).forEach((line, idx) => {
      items.push({ cipher: line, where: cli.file + ' 第 ' + (idx + 1) + ' 行' });
    });
  }
  if (cli.csv) {
    if (!cli.column) {
      throw usageError('--csv 需要配 --column', '例：--csv 导出.csv --column 会员号密文');
    }
    const { items: csvItems, skipped } = readCsvColumn(cli.csv, cli.column);
    items.push(...csvItems);
    if (skipped.length) {
      cli.csvSkipped = skipped.length;
      if (cli.verbose) {
        process.stderr.write('[csv] ' + skipped.length + ' 行该列为空，已跳过（第 '
          + skipped.slice(0, 10).join(', ') + (skipped.length > 10 ? ' …' : '') + ' 行）\n');
      }
    }
  }
  const wantsStdin = cli.inputs.includes('-') || (!items.length && !process.stdin.isTTY);
  if (wantsStdin) {
    readLines('', true).forEach((line, idx) => {
      items.push({ cipher: line, where: 'stdin 第 ' + (idx + 1) + ' 行' });
    });
  }
  return items;
}

/* ---------------- CSV 读取（--csv） ---------------- */

/**
 * 解析 CSV，返回「记录行 → 字段数组」。
 *
 * 为什么不用 split(','):会员号来自二维码原文，可能包含逗号、引号甚至换行
 * （服务端 buildCsv 会按 RFC 4180 加引号、内部引号双写）。用 split 切会把
 * 一条记录拆成两半，然后把半截密文喂进解密——报错还算好的，怕的是错位之后
 * 解出来的是**另一个人的**会员号。所以这里老老实实按 RFC 4180 逐个字符走。
 *
 * 顺带处理：
 *   - UTF-8 BOM（服务端导出固定带 BOM，否则第一列的列名会变成 '\ufeff会员号'）
 *   - CRLF / LF 混用
 *   - 引号内的换行与逗号
 */
function parseCsv(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);   // 剥 BOM

  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }  // 双写的引号
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === ',') { row.push(field); field = ''; i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      // 吃掉 CRLF 里的 LF
      if (ch === '\r' && s[i + 1] === '\n') i += 2;
      else i += 1;
      row.push(field); field = '';
      records.push(row); row = [];
      continue;
    }
    field += ch; i += 1;
  }
  // 末行没有换行符时补上；但整体以换行结尾时不要多出一条空记录
  if (field !== '' || row.length) { row.push(field); records.push(row); }
  return records;
}

/** 列名归一：去空白、去 BOM 残留，便于「会员号密文」这种中文列名稳定匹配。 */
function normalizeHeaderName(v) {
  return String(v == null ? '' : v).replace(/^\ufeff/, '').trim();
}

/**
 * 从 CSV 的指定列取出所有非空值。
 * 列可用列名（推荐）或 1 起的序号指定；列名找不到直接报错并列出实际列头，
 * 免得运维对着一个拼错的列名反复试。
 */
function readCsvColumn(path, column) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (e) {
    throw usageError('--csv 文件读不出来：' + path + '（' + e.code + '）');
  }
  const records = parseCsv(text);
  if (!records.length) throw usageError('--csv 文件是空的：' + path);

  const header = records[0].map(normalizeHeaderName);
  let index = -1;
  if (/^\d+$/.test(column)) {
    index = Number(column) - 1;
    if (index < 0 || index >= header.length) {
      throw usageError('--column ' + column + ' 超出范围（该文件共 ' + header.length + ' 列）');
    }
  } else {
    index = header.indexOf(normalizeHeaderName(column));
    if (index < 0) {
      throw usageError(
        'CSV 里没有名为「' + column + '」的列',
        '实际列头：' + header.join(' / ')
      );
    }
  }

  const items = [];
  const skipped = [];
  for (let r = 1; r < records.length; r += 1) {
    const cells = records[r];
    // 整行皆空（尾部空行等）跳过
    if (!cells.some((c) => String(c).trim() !== '')) continue;
    if (cells.length !== header.length) {
      throw decryptError(
        path + ' 第 ' + (r + 1) + ' 行字段数 ' + cells.length + ' 与列头 ' + header.length + ' 不符',
        '文件可能被 Excel 另存过或手工改坏；对照列头确认哪一行少了/多了逗号'
      );
    }
    const value = normalizeHeaderName(cells[index]);
    if (!value) { skipped.push(r + 1); continue; }   // 历史归档行 member_enc 为空
    items.push({ cipher: value, where: path + ' 第 ' + (r + 1) + ' 行' });
  }

  // 列选错了要在**列名阶段**就拦下，而不是每行报一次错刷屏。
  // 最常见的误选是把「会员号」列（ref）当密文列——ref 永不可逆，早点说清楚。
  if (items.length && items.every((it) => String(it.cipher).startsWith(REF_PREFIX))) {
    const guess = header.find((h) => /密文|member_enc/i.test(h));
    throw usageError(
      '「' + header[index] + '」列是盲索引 ref（' + REF_PREFIX + '…），不是密文，解不出原文',
      guess
        ? '这一列解不回去。改用 --column ' + guess + '（导出文件里的密文列）'
        : '导出文件里没有密文列。确认导出的是含「会员号密文」列的新版本 CSV'
    );
  }

  if (!items.length) {
    throw usageError(
      '「' + (header[index] || column) + '」列里没有任何非空值'
      + (skipped.length ? '（' + skipped.length + ' 行该列为空）' : ''),
      '加密改造之前的历史归档行该列为空（不回填），确认取的是含密文的新导出'
    );
  }
  return { items, skipped };
}

/* ---------------- 输出 ---------------- */

function writeOutput(text, cli) {
  if (cli.out) {
    try {
      fs.writeFileSync(cli.out, text, { mode: 0o600 });
      fs.chmodSync(cli.out, 0o600);
    } catch (e) {
      throw new CliError('--out 写入失败：' + e.code + ' ' + (e.path || ''), EXIT.INTERNAL);
    }
    return;
  }
  process.stdout.write(text);
}

/* ---------------- 自检 ---------------- */

function sealForTest(plain, dek) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(AAD_PREFIX + 1, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['mid', 'v1', iv.toString('base64url'), ct.toString('base64url'),
    cipher.getAuthTag().toString('base64url')].join(':');
}

function runSelfTest() {
  const checks = [];
  const dek = crypto.randomBytes(32);
  const keys = new Map([[1, dek]]);
  const problems = new Map();
  const SAMPLE = 'VIP00887766';

  const enc = sealForTest(SAMPLE, dek);
  checks.push(['往返解密', decryptOne(enc, keys, problems, 'selftest').plain === SAMPLE]);

  // 篡改密文首字节，必须失败
  const parts = enc.split(':');
  const bad = Buffer.from(parts[3], 'base64url');
  bad[0] ^= 0xff;
  parts[3] = bad.toString('base64url');
  let tamperRejected = false;
  try { decryptOne(parts.join(':'), keys, problems, 'selftest'); } catch (e) { tamperRejected = e.exitCode === EXIT.DECRYPT; }
  checks.push(['篡改密文被拒绝', tamperRejected]);

  // 错密钥必须失败
  let wrongKeyRejected = false;
  try { decryptOne(enc, new Map([[1, crypto.randomBytes(32)]]), problems, 'selftest'); } catch (e) { wrongKeyRejected = e.exitCode === EXIT.DECRYPT; }
  checks.push(['错密钥被拒绝', wrongKeyRejected]);

  // 缺版本密钥必须报 key 错误，而不是「解出乱码」
  let missingKeyRejected = false;
  try { decryptOne(enc.replace('mid:v1:', 'mid:v7:'), new Map(), problems, 'selftest'); } catch (e) { missingKeyRejected = e.exitCode === EXIT.KEY; }
  checks.push(['缺版本密钥被拒绝', missingKeyRejected]);

  // 格式与 ref 输入的校验
  let formatRejected = false;
  try { decryptOne('mid:v1:abc', keys, problems, 'selftest'); } catch (e) { formatRejected = e.exitCode === EXIT.DECRYPT; }
  checks.push(['截断密文被拒绝', formatRejected]);

  let refRejected = false;
  try { decryptOne('m_' + 'a'.repeat(REF_HEX_LEN), keys, problems, 'selftest'); } catch (e) { refRejected = e.exitCode === EXIT.USAGE; }
  checks.push(['ref 输入被拒绝并说明不可逆', refRejected]);

  const pepper = crypto.randomBytes(32);
  checks.push(['ref 计算与 lib 规则一致', /^m_[0-9a-f]{32}$/.test(refOf(SAMPLE, pepper))]);

  let failed = 0;
  for (const [name, ok] of checks) {
    if (!ok) failed += 1;
    process.stdout.write((ok ? 'PASS  ' : 'FAIL  ') + name + '\n');
  }
  process.stdout.write('\n' + (failed ? failed + ' 项失败' : '全部 ' + checks.length + ' 项通过') + '\n');
  return failed ? EXIT.INTERNAL : EXIT.OK;
}

/* ---------------- 主流程 ---------------- */

function main(argv) {
  const cli = parseArgs(argv);
  if (cli.help) {
    process.stdout.write(HELP.trimStart() + '\n');
    return EXIT.OK;
  }
  if (cli.selftest) return runSelfTest();

  if (cli.envs.length) {
    let n = 0;
    for (const p of cli.envs) {
      const added = applyEnvFile(p);
      n += added;
      if (cli.verbose) process.stderr.write('[env] ' + p + ' 载入 ' + added + ' 个 MEMBER_ID_* 变量\n');
    }
    if (cli.verbose) process.stderr.write('[env] 合计新增 ' + n + ' 个变量\n');
  }

  const inputs = collectInputs(cli);
  if (!inputs.length) {
    throw usageError(
      '没有输入密文',
      '给一个密文参数、用 --file 指定文件、或把密文管道进来（-）；用 --help 看示例'
    );
  }

  const problems = new Map();
  const keys = buildKeyring(cli, problems);

  // ref 校验参数预处理
  const pepperRaw = cli.pepper || process.env.MEMBER_ID_PEPPER || '';
  let pepper = null;
  if (cli.refs.length) {
    if (!pepperRaw) {
      throw usageError('--ref 校验需要 pepper', '补 --pepper <base64> 或设 MEMBER_ID_PEPPER');
    }
    pepper = decodeB64('pepper', pepperRaw);
    if (pepper.length < 32) throw usageError('pepper 至少 32 字节，实际 ' + pepper.length + ' 字节');
    if (cli.refs.length !== 1 && cli.refs.length !== inputs.length) {
      throw usageError('--ref 给了 ' + cli.refs.length + ' 个，但密文有 ' + inputs.length + ' 条');
    }
  }

  const results = [];
  const failures = [];
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < inputs.length; i += 1) {
    const { cipher, where } = { cipher: normalizeInput(inputs[i].cipher, inputs[i].where), where: inputs[i].where };
    try {
      const { version, plain } = decryptOne(cipher, keys, problems, where);
      const entry = { where, cipher, version: 'v' + version, plain };
      if (pepper) {
        const expected = cli.refs.length === 1 ? cli.refs[0] : cli.refs[i];
        const actual = refOf(plain, pepper);
        entry.ref = actual;
        if (actual !== expected) {
          throw new CliError(
            where + ' 解出的明文与给定 ref 不一致：期望 ' + expected + '，实得 ' + actual,
            EXIT.REF,
            '两者必须一致。不一致说明密文对应的不是这个 ref（串行/错密钥），明文已扣下不输出'
          );
        }
      }
      results.push(entry);
    } catch (e) {
      if (e instanceof CliError) failures.push(e);
      else failures.push(new CliError(where + ' 解密异常：' + e.message, EXIT.INTERNAL));
    }
  }

  // ---- 成功结果输出 ----
  if (results.length) {
    if (cli.json) {
      const payload = results.map((r) => ({
        version: r.version,
        plain: r.plain,
        ref: r.ref || undefined,
        cipher: r.cipher
      }));
      writeOutput(JSON.stringify(payload.length === 1 ? payload[0] : payload, null, 2) + '\n', cli);
    } else if (cli.out) {
      writeOutput(results.map((r) => r.plain).join('\n') + '\n', cli);
      if (!cli.quiet) process.stderr.write('[out] ' + results.length + ' 条明文已写入 ' + cli.out + '（0600）\n');
    } else {
      writeOutput(results.map((r) => r.plain).join('\n') + '\n', cli);
    }
    if (cli.verbose && !cli.json) {
      const vers = Array.from(new Set(results.map((r) => r.version))).join(', ');
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      process.stderr.write('[ok] ' + results.length + ' 条，版本 ' + vers + '，' + ms.toFixed(1) + 'ms\n');
    }
  }

  // ---- 失败汇报：写 stderr，一条不漏 ----
  if (failures.length) {
    for (const f of failures) {
      process.stderr.write('错误：' + f.message + '\n');
      if (f.hint) process.stderr.write('  提示：' + f.hint + '\n');
    }
    process.stderr.write('\n' + failures.length + '/' + inputs.length + ' 条失败\n');
    const code = failures.some((f) => f.exitCode === EXIT.REF) ? EXIT.REF
      : failures.some((f) => f.exitCode === EXIT.KEY) ? EXIT.KEY
        : failures.some((f) => f.exitCode === EXIT.DECRYPT) ? EXIT.DECRYPT
          : EXIT.USAGE;
    return code;
  }
  return EXIT.OK;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (e instanceof CliError) {
    process.stderr.write('错误：' + e.message + '\n');
    if (e.hint) process.stderr.write('  提示：' + e.hint + '\n');
    process.exitCode = e.exitCode;
  } else {
    process.stderr.write('内部错误：' + (e && e.stack ? e.stack : e) + '\n');
    process.exitCode = EXIT.INTERNAL;
  }
}
