/**
 * 会员号加密：算法层单测 + 落库/出网端到端断言（midp:v2 公钥混合加密，兼容读取 v1）。
 *
 * 安全模型：
 *   - 服务端只持盲索引 pepper 与 RSA 公钥，**没有任何解密能力**；
 *   - 密文 `midp:v2:<keyId>:<ref>:<mask>:<wrappedDEK>:<iv>:<ct>:<tag>` 由随机 DEK（AES-256-GCM，
 *     AAD 绑定 keyId+ref）加密会员号、RSA-OAEP-SHA256 公钥包裹 DEK 生成；
 *     keyId 为公钥 SPKI DER 的 SHA-256 前 16 hex，用于区分密钥纪元；
 *   - 私钥只在管理员浏览器生成，由「会员号加密密码」经 Argon2id 派生密钥加密成备份后上传；
 *     服务端只保存这份密文备份，拿不到密码也解不开；任意浏览器输入正确密码可解出同一把私钥；
 *   - 读取路径只解析密文结构/标签，不接受的输入一律报错，不做明文降级。
 *
 *   A. lib/member-id.js 纯函数行为（不需要数据库、不起服务）
 *   B. 集成：真实 server + Postgres（服务端公钥来自环境变量）
 *   C. 集成：无公钥冷启动 → 拒绝扫码（503）→ 浏览器上传公钥后才允许写入
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';

import {
  databaseUrl,
  exportCsv,
  login,
  makeClient,
  MEMBER_ENV, MEMBER_VAULT_PRIVATE_KEY,
  memberKeyId,
  memberMaskedId,
  memberRef,
  openMember,
  predict,
  resetSchema,
  scan,
  startServer,
  summary,
  toTable,
  unlock,
  withDb
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const MC = require('../public/shared/member-vault-crypto.js');

const lib = await import('../lib/member-id.js');
const { createCodec, KeyConfigError, normalizePublicKey } = lib;

/* ---------------- 测试工具 ---------------- */

function genRsa(bits = 2048) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: bits });
  return {
    publicKeyB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey
  };
}

function decryptToken(token, privateKey) {
  const parts = token.split(':');
  assert.equal(parts.length, 9, '应为 midp:v2 九段令牌');
  assert.equal(parts[0], 'midp');
  assert.equal(parts[1], 'v2');
  assert.match(parts[2], /^[0-9a-f]{16}$/, '令牌必须带公钥指纹 keyId');
  const [, , keyId, ref, maskB64, wrappedB64, ivB64, ctB64, tagB64] = parts;
  const dek = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(wrappedB64, 'base64url')
  );
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', dek, Buffer.from(ivB64, 'base64url'), { authTagLength: 16 }
  );
  decipher.setAAD(Buffer.from('member_id|midp|v2|' + keyId + '|' + ref, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()
  ]).toString('utf8');
  assert.equal(Buffer.from(maskB64, 'base64url').toString('utf8'), '****' + Array.from(plain).slice(-3).join(''));
  return plain;
}

/** 手搓一条历史 midp:v1 八段令牌（无 keyId、AAD 不带指纹），用于兼容读取测试。 */
function sealLegacyV1(codec, plain, publicKey) {
  const keyObj = typeof publicKey === 'string' ? crypto.createPublicKey(publicKey) : publicKey;
  const ref = codec.ref(plain);
  const mask = codec.mask(plain);
  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from('member_id|midp|v1|' + ref, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrapped = crypto.publicEncrypt(
    { key: keyObj, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, dek
  );
  return ['midp', 'v1', ref, Buffer.from(mask, 'utf8').toString('base64url'),
    wrapped.toString('base64url'), iv.toString('base64url'),
    ct.toString('base64url'), tag.toString('base64url')].join(':');
}

function openLegacyV1(token, privateKey) {
  const parts = token.split(':');
  assert.equal(parts.length, 8);
  assert.equal(parts[0], 'midp');
  assert.equal(parts[1], 'v1');
  const [, , ref, , wrappedB64, ivB64, ctB64, tagB64] = parts;
  const dek = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(wrappedB64, 'base64url')
  );
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', dek, Buffer.from(ivB64, 'base64url'), { authTagLength: 16 }
  );
  decipher.setAAD(Buffer.from('member_id|midp|v1|' + ref, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()
  ]).toString('utf8');
}

/* ---------------- A. 算法层 ---------------- */

describe('会员号加密：算法层（公钥混合加密）', () => {
  const pepper = crypto.randomBytes(32).toString('base64');
  const rsa = genRsa();
  const env = { MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: rsa.publicKeyB64 };
  const codec = createCodec(env);
  const PLAIN = 'VIP00887766';

  it('ref：确定性、不可逆、带前缀，不同会员号不撞', () => {
    const a = codec.ref(PLAIN);
    assert.equal(a, codec.ref(PLAIN), '同一个会员号必须得到同一个 ref（幂等扫码靠它）');
    assert.match(a, /^m_[0-9a-f]{32}$/);
    assert.ok(!a.includes(PLAIN), 'ref 里不能残留原文');
    assert.notEqual(codec.ref(PLAIN), codec.ref(PLAIN + ' '));
    assert.notEqual(codec.ref(PLAIN), codec.ref('VIP00887767'), '尾号不同必须算出不同 ref');
    assert.ok(codec.isRef(a));
    assert.equal(codec.isRef(PLAIN), false);
  });

  it('pepper 变了 ref 就变：所以 pepper 只能首建、不能随密钥轮换', () => {
    const other = createCodec({ MEMBER_ID_PEPPER: crypto.randomBytes(32).toString('base64'), MEMBER_VAULT_PUBLIC_KEY: rsa.publicKeyB64 });
    assert.notEqual(other.ref(PLAIN), codec.ref(PLAIN));
  });

  it('mask：只露后 3 位，不足 4 位全遮', () => {
    assert.equal(codec.mask(PLAIN), '****766');
    assert.equal(codec.mask('1234'), '****234');
    assert.equal(codec.mask('888'), '****');
    assert.equal(codec.mask('000'), '****');
    assert.match(codec.mask(PLAIN), /^\*{4}.{3}$/);
    assert.match(codec.mask('ABCDEFGHIJ'), /^\*{4}.{3}$/);
  });

  it('模块不再提供任何解密能力：无 open/decrypt 导出', () => {
    for (const name of ['open', 'decrypt', 'unseal', 'privateKey']) {
      assert.equal(typeof lib[name], 'undefined', 'lib/member-id.js 不得导出解密能力：' + name);
      assert.equal(typeof codec[name], 'undefined', 'codec 不得提供解密方法：' + name);
    }
  });

  it('seal：输出 midp:v2 九段令牌（带公钥指纹），不含原文，附带的 ref/脱敏标签可读库校验', () => {
    const enc = codec.seal(PLAIN);
    assert.match(enc, /^midp:v2:[0-9a-f]{16}:m_[0-9a-f]{32}:/);
    const parts = enc.split(':');
    assert.equal(parts.length, 9);
    assert.equal(parts[2], codec.publicKeyId(), '令牌 keyId 必须等于当前公钥指纹');
    assert.equal(parts[2], memberKeyId(rsa.publicKeyB64), 'keyId 算法=SPKI DER SHA-256 前 16 hex');
    assert.equal(parts[3], codec.ref(PLAIN));
    assert.equal(Buffer.from(parts[4], 'base64url').toString('utf8'), codec.mask(PLAIN));
    assert.ok(!enc.includes(PLAIN));
    assert.ok(codec.isSealed(enc));
    assert.equal(codec.publicKey(), rsa.publicKeyB64);
    assert.equal(codec.hasPublicKey(), true);
    const row = codec.decodeRow(codec.ref(PLAIN), enc);
    assert.deepEqual(Object.keys(row).sort(), ['enc', 'id', 'maskedId']);
    assert.equal(row.maskedId, '****766');
    assert.ok(!JSON.stringify(row).includes(PLAIN));
    // 只有持有私钥的浏览器侧才能还原
    assert.equal(decryptToken(enc, rsa.privateKey), PLAIN);
  });

  it('每次加密 DEK/IV 随机：同一会员号两条密文不同，但都能解出同一原文', () => {
    const a = codec.seal(PLAIN);
    const b = codec.seal(PLAIN);
    assert.notEqual(a, b);
    assert.notEqual(a.split(':')[5], b.split(':')[5], 'wrappedDEK 必须随机');
    assert.notEqual(a.split(':')[6], b.split(':')[6], 'IV 必须随机');
    assert.equal(decryptToken(a, rsa.privateKey), PLAIN);
    assert.equal(decryptToken(b, rsa.privateKey), PLAIN);
  });

  it('篡改密文/标签/包裹密钥/ref/脱敏标签都必须解不出来', () => {
    const enc = codec.seal(PLAIN);
    const p = enc.split(':');
    const flip = (b64) => {
      const buf = Buffer.from(b64, 'base64url');
      buf[0] ^= 0xff;
      return buf.toString('base64url');
    };
    // 密文位翻转（GCM 标签失败）
    const badCt = [...p]; badCt[7] = flip(p[7]);
    assert.throws(() => decryptToken(badCt.join(':'), rsa.privateKey));
    // 标签位翻转
    const badTag = [...p]; badTag[8] = flip(p[8]);
    assert.throws(() => decryptToken(badTag.join(':'), rsa.privateKey));
    // IV 位翻转
    const badIv = [...p]; badIv[6] = flip(p[6]);
    assert.throws(() => decryptToken(badIv.join(':'), rsa.privateKey));
    // 包裹 DEK 位翻转（RSA-OAEP 失败）
    const badWrap = [...p]; badWrap[5] = flip(p[5]);
    assert.throws(() => decryptToken(badWrap.join(':'), rsa.privateKey));
    // ref 被换（AAD 不匹配 + ref 不一致）
    assert.throws(() => decryptToken([...p.slice(0, 3), codec.ref('OTHER'), ...p.slice(4)].join(':'), rsa.privateKey));
    // 脱敏标签被换（连 ref 一起改也过不了 GCM；这里只换 mask 触发标签校验）
    const otherMask = Buffer.from('****999', 'utf8').toString('base64url');
    const badMask = [...p]; badMask[4] = otherMask;
    assert.throws(() => decryptToken(badMask.join(':'), rsa.privateKey), '脱敏标签不符必须失败');
    // keyId 被换（AAD 绑定 keyId，解不出来）
    const badKeyId = [...p]; badKeyId[2] = '0'.repeat(16);
    assert.throws(() => decryptToken(badKeyId.join(':'), rsa.privateKey));
    // 结构损坏直接判非合法密文
    assert.equal(codec.isSealed(p.slice(0, 8).join(':')), false);
    assert.equal(codec.isSealed(p.join(':') + ':x'), false);
    assert.equal(codec.isSealed('mid:v1:abc:def:ghi'), false);
  });

  it('用错私钥解不开（只有对应私钥能还原）', () => {
    const other = genRsa();
    const enc = codec.seal(PLAIN);
    assert.throws(() => decryptToken(enc, other.privateKey));
  });

  it('decodeRow：缺密文/非字符串直接报错，绝不把 ref 当明文', () => {
    assert.throws(() => codec.decodeRow(codec.ref(PLAIN), null), /缺少密文/);
    assert.throws(() => codec.decodeRow(codec.ref(PLAIN), undefined), /缺少密文/);
    assert.throws(() => codec.decodeRow(codec.ref(PLAIN), PLAIN), /密文/);
    assert.throws(() => codec.decodeRow('not-a-ref', codec.seal(PLAIN)), /ref/);
  });

  it('decodeRow：ref 与密文对不上必须报错（防止密文串到别人身上）', () => {
    const enc = codec.seal(PLAIN);
    assert.throws(() => codec.decodeRow(codec.ref('OTHER-MEMBER'), enc), /ref 与密文不一致/);
  });

  it('缺 pepper / 缺公钥：明确拒绝，不降级到明文或旧密钥', () => {
    assert.throws(() => createCodec({}), (e) => e instanceof KeyConfigError && /MEMBER_ID_PEPPER/.test(e.message));
    const noPub = createCodec({ MEMBER_ID_PEPPER: pepper });
    assert.equal(noPub.hasPublicKey(), false);
    assert.throws(() => noPub.seal(PLAIN), (e) => e.code === 'VIP_VAULT_UNINITIALIZED');
  });

  it('旧版对称/私钥环境变量被忽略：给了也不能解密，也不会启用加密', () => {
    const legacyRsa = genRsa();
    const legacy = createCodec({
      MEMBER_ID_PEPPER: pepper,
      MEMBER_ID_KEY_VERSION: '1',
      MEMBER_ID_KEY_1: crypto.randomBytes(256).toString('base64'),
      MEMBER_ID_KEY_1_PRIVATE: legacyRsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString('base64'),
      MEMBER_ID_DEK_1: crypto.randomBytes(32).toString('base64')
    });
    assert.equal(legacy.hasPublicKey(), false, '旧密钥 env 不得被当成公钥使用');
    assert.throws(() => legacy.seal(PLAIN), (e) => e.code === 'VIP_VAULT_UNINITIALIZED');
    assert.equal(typeof legacy.open, 'undefined');
    assert.equal(typeof legacy.decrypt, 'undefined');
  });

  it('公钥校验：只接受 RSA ≥2048 位，拒绝非 RSA/过短/垃圾输入', () => {
    assert.equal(normalizePublicKey(rsa.publicKeyPem), rsa.publicKeyB64, 'PEM 与 SPKI base64 归一到同一格式');
    assert.throws(() => normalizePublicKey('not-a-key'), KeyConfigError);
    assert.throws(() => normalizePublicKey(''), KeyConfigError);
    const small = genRsa(1024);
    assert.throws(() => normalizePublicKey(small.publicKeyB64), /至少需要 2048 位/);
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecPub = ec.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    assert.throws(() => normalizePublicKey(ecPub), /必须是 RSA 公钥/);
    const priv = rsa.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    assert.throws(() => normalizePublicKey(priv), KeyConfigError, '把私钥当公钥上传必须被拒绝');
  });

  it('setPublicKey：可设置合法公钥，非法输入不改变现有公钥', () => {
    const fresh = createCodec({ MEMBER_ID_PEPPER: pepper });
    const rsa2 = genRsa();
    assert.equal(fresh.setPublicKey(rsa2.publicKeyB64), rsa2.publicKeyB64);
    assert.match(fresh.seal(PLAIN), /^midp:v2:/);
    assert.throws(() => fresh.setPublicKey('junk'), KeyConfigError);
    assert.equal(fresh.publicKey(), rsa2.publicKeyB64, '非法设置不能破坏已有公钥');
  });

  it('describe 只暴露公开参数（公钥位数/算法/指纹），不含私钥或 pepper', () => {
    const d = codec.describe();
    assert.equal(d.scheme, 'midp');
    assert.equal(d.version, 2);
    assert.equal(d.publicKeyConfigured, true);
    assert.equal(d.publicKeyBits, 2048);
    assert.equal(d.publicKeyId, codec.publicKeyId());
    const raw = JSON.stringify(d);
    assert.ok(!raw.includes(pepper));
    assert.ok(!raw.includes(rsa.publicKeyB64));
  });

  it('历史 midp:v1 八段令牌仍可校验结构与 ref；对应私钥仍能解开（兼容读取）', () => {
    const legacy = sealLegacyV1(codec, PLAIN, rsa.publicKeyPem);
    assert.match(legacy, /^midp:v1:m_[0-9a-f]{32}:/);
    assert.equal(legacy.split(':').length, 8);
    assert.equal(codec.isSealed(legacy), true);
    const row = codec.decodeRow(codec.ref(PLAIN), legacy);
    assert.deepEqual(Object.keys(row).sort(), ['enc', 'id', 'maskedId']);
    assert.equal(row.maskedId, '****766');
    assert.equal(openLegacyV1(legacy, rsa.privateKey), PLAIN);
    assert.throws(() => codec.decodeRow(codec.ref('OTHER'), legacy), /ref 与密文不一致/);
  });

  it('clearPublicKey：重置后拒绝写入；重新设置另一把公钥后指纹随之变化', () => {
    const fresh = createCodec({ MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: rsa.publicKeyB64 });
    const before = fresh.seal(PLAIN);
    const oldId = fresh.publicKeyId();
    fresh.clearPublicKey();
    assert.equal(fresh.hasPublicKey(), false);
    assert.equal(fresh.publicKeyId(), '');
    assert.throws(() => fresh.seal(PLAIN), (e) => e.code === 'VIP_VAULT_UNINITIALIZED');
    const rsa2 = genRsa();
    fresh.setPublicKey(rsa2.publicKeyB64);
    const after = fresh.seal(PLAIN);
    const newId = fresh.publicKeyId();
    assert.notEqual(newId, oldId, '不同公钥必须得到不同指纹');
    assert.equal(after.split(':')[2], newId);
    assert.equal(before.split(':')[2], oldId);
    assert.equal(decryptToken(after, rsa2.privateKey), PLAIN);
    assert.throws(() => decryptToken(before, rsa2.privateKey), '旧密钥密文解不开');
  });
});

/* ---------------- B. 落库 / 出网（服务端自持公钥） ---------------- */

let server;
let api;
let token;
let sid;
let ut;

const A = 'MEMBER0001';
const B = 'MEMBER0002';
const C = 'MEMBER0003';

before(async () => {
  await resetSchema();
  server = await startServer({ databaseUrl: databaseUrl(), env: { INSTANCE_ID: 'i-member-id' } });
  api = makeClient(server.base);

  const admin = await login(api);
  token = admin.token;
  sid = admin.sid;
  const u = await unlock(api, sid);
  assert.equal(u.status, 200, '场次口令：' + JSON.stringify(u.body));
  ut = u.body.ut;

  for (const plain of [A, B]) {
    assert.equal((await scan(api, sid, ut, plain)).status, 200, '登记 ' + plain);
  }
});

after(async () => {
  if (server) await server.stop();
});

describe('会员号加密：落库与出网', () => {
  it('扫码建档：接口只给 ref 与 maskedId，库内是 midp:v2 密文', async () => {
    const r = await scan(api, sid, ut, C);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pid, memberRef(C));
    assert.equal(r.body.maskedId, memberMaskedId(C));
    assert.ok(!JSON.stringify(r.body).includes(C));

    const row = await withDb(async (c) => {
      const q = await c.query('SELECT id, member_enc FROM player WHERE session_id = $1 AND id = $2',
        [sid, memberRef(C)]);
      return q.rows[0];
    });
    assert.ok(row, '新行以 ref 为主键');
    assert.match(row.member_enc, /^midp:v2:/);
    assert.ok(row.member_enc.split(':')[2] === memberKeyId(MEMBER_ENV.MEMBER_VAULT_PUBLIC_KEY));
    assert.ok(!row.member_enc.includes(C));
    assert.equal(openMember(row.member_enc), C, '只有对应私钥能还原库中密文');
  });

  it('接口负载只含 ref + maskedId，搜不到任何原文', async () => {
    const s = await api.get('/api/state?sid=' + encodeURIComponent(sid) + '&token=' + encodeURIComponent(token));
    assert.equal(s.status, 200);
    assert.equal(s.body.players.length, 3);
    const p = s.body.players.find((x) => x.id === memberRef(A));
    assert.ok(p, '按 ref 找人');
    assert.equal(p.maskedId, memberMaskedId(A));
    const raw = JSON.stringify(s.body);
    for (const plain of [A, B, C]) assert.ok(!raw.includes(plain), '负载里出现明文：' + plain);
  });

  it('库里三张表：主键全是 ref，密文齐全，没有原文', async () => {
    assert.equal((await predict(api, sid, ut, A, '双', 2)).status, 200);
    assert.equal((await predict(api, sid, ut, C, '单', 3)).status, 200);
    const locked = await api.post('/api/confirm', { token, sid, number: 3 });
    assert.equal(locked.status, 200, JSON.stringify(locked.body));
    assert.equal(locked.body.archived, true);

    const dump = await withDb(async (c) => {
      const players = await c.query('SELECT id, member_enc FROM player WHERE session_id = $1', [sid]);
      const idents = await c.query('SELECT id, member_enc FROM identity WHERE session_id = $1', [sid]);
      const entries = await c.query(
        `SELECT e.member_id, e.member_enc FROM round_archive_entry e
           JOIN round_archive a ON a.archive_id = e.archive_id
          WHERE a.session_id = $1 ORDER BY e.member_id`, [sid]
      );
      return { players: players.rows, idents: idents.rows, entries: entries.rows };
    });

    for (const [label, rows] of [['player', dump.players], ['identity', dump.idents], ['archive', dump.entries]]) {
      assert.ok(rows.length >= 2, label + ' 应有数据');
      for (const r of rows) {
        const key = r.id || r.member_id;
        assert.match(key, /^m_[0-9a-f]{32}$/, label + ' 主键必须是 ref：' + key);
        assert.match(r.member_enc, /^midp:v2:/, label + ' 每行都要有密文');
        assert.ok(!r.member_enc.includes('MEMBER000'), label + ' 密文不得含原文');
      }
    }
    const raw = JSON.stringify(dump);
    for (const plain of [A, B, C]) assert.ok(!raw.includes(plain), '库里出现明文：' + plain);
  });

  it('app_config 只存公钥：没有私钥、密码或 pepper 之外的秘密', async () => {
    const rows = await withDb(async (c) => {
      const q = await c.query("SELECT key, value FROM app_config WHERE key ILIKE '%member%' ORDER BY key");
      return q.rows;
    });
    const keys = rows.map((r) => r.key);
    assert.deepEqual(keys, ['member_vault_public_key']);
    const raw = JSON.stringify(rows);
    assert.equal(rows[0].value, MEMBER_ENV.MEMBER_VAULT_PUBLIC_KEY);
    const keyObj = crypto.createPublicKey({
      key: Buffer.from(rows[0].value, 'base64'), format: 'der', type: 'spki'
    });
    assert.equal(keyObj.type, 'public', '库中只能是公钥（无法推出私钥）');
    assert.ok(!raw.includes('PRIVATE KEY'));
  });

  it('CSV 导出只能拿到 midp:v2 密文：服务端无法还原原文，持私钥可还原', async () => {
    const csv = await exportCsv(api, token, { level: 'detail' });
    assert.equal(csv.status, 200);
    const table = toTable(csv.text);
    assert.ok(table.header.includes('會員號密文'), '必须包含「會員號密文」列（接口侧装的是密文）');
    assert.ok(!table.header.includes('會員號'), '接口直出不得出现「會員號」列');
    const toks = table.records.map((r) => r['會員號密文']);
    assert.ok(toks.length >= 3);
    for (const t of toks) assert.match(t, /^midp:v2:[0-9a-f]{16}:m_[0-9a-f]{32}:/);
    for (const plain of [A, B, C]) assert.ok(!csv.text.includes(plain), 'CSV 里不得出现明文：' + plain);
    const decoded = toks.map((t) => openMember(t));
    for (const plain of [A, B, C]) assert.ok(decoded.includes(plain), '密文应可被私钥还原：' + plain);
  });

  it('公钥登记接口：已初始化状态可查，拒绝私钥/密码字段，不同公钥冲突，重复上传幂等', async () => {
    const st = await api.get('/api/member-vault/status?token=' + encodeURIComponent(token));
    assert.equal(st.status, 200);
    assert.equal(st.body.ok, true);
    assert.equal(st.body.initialized, true);
    assert.equal(st.body.publicKeyBits, 2048);
    assert.equal(st.body.scheme, 'midp');
    assert.equal(st.body.backupAvailable, false, '上传备份前应显示无备份');
    assert.equal(st.body.backupKdf, 'ARGON2ID');
    assert.deepEqual(st.body.backupParams, { mem: 65536, iter: 3, par: 1 });

    const anon = await api.get('/api/member-vault/status');
    assert.equal(anon.status, 401);

    // 任何 password/private/key 类字段直接拒绝
    for (const field of ['password', 'privateKey', 'secret', 'dek', 'passphrase', 'key']) {
      const r = await api.put('/api/member-vault/key', {
        token, publicKey: MEMBER_ENV.MEMBER_VAULT_PUBLIC_KEY, [field]: 'x'
      });
      assert.equal(r.status, 400, field + ' 应被拒绝');
      assert.equal(r.body.code, 'forbidden_field');
    }

    // 非法公钥
    const bad = await api.put('/api/member-vault/key', { token, publicKey: 'not-a-public-key' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_public_key');

    // 换另一把公钥 → 冲突
    const other = genRsa();
    const conflict = await api.put('/api/member-vault/key', { token, publicKey: other.publicKeyB64 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'public_key_mismatch');

    // 同一把公钥重复上传幂等
    const same = await api.put('/api/member-vault/key', { token, publicKey: MEMBER_ENV.MEMBER_VAULT_PUBLIC_KEY });
    assert.equal(same.status, 200);
    assert.equal(same.body.ok, true);
  });

  it('环境变量预置公钥时拒绝重置（重启会被写回库），旧密钥配置保持不变', async () => {
    const r = await api.post('/api/member-vault/reset', { token, confirm: 'RESET' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'env_public_key_configured');
    const st = await api.get('/api/member-vault/status?token=' + encodeURIComponent(token));
    assert.equal(st.body.initialized, true, '拒绝后公钥不得被删除');
    const gb = await api.get('/api/member-vault/key-backup?token=' + encodeURIComponent(token));
    assert.ok(gb.body.publicKey, '拒绝后公钥仍可读');
  });

  it('身份档案跨轮次连续（reset 之后重新扫码仍是老玩家）', async () => {
    assert.equal((await api.post('/api/reset', { token, sid })).status, 200);
    assert.equal((await scan(api, sid, ut, A)).status, 200);
    const s = await api.get('/api/state?sid=' + encodeURIComponent(sid) + '&token=' + encodeURIComponent(token));
    const p = s.body.players.find((x) => x.id === memberRef(A));
    assert.equal(p.isVeteran, true, '跨轮累计按 ref 归并');
  });

  it('归档去重按 ref：同一会员号多轮/多次扫码不重复计数', async () => {
    // reset 之后 C 也要重新扫码登记（幂等：同 ref），再提交并锁定本轮
    assert.equal((await scan(api, sid, ut, C)).status, 200);
    assert.equal((await predict(api, sid, ut, A, '双', 2)).status, 200);
    assert.equal((await predict(api, sid, ut, C, '单', 1)).status, 200);
    const locked = await api.post('/api/confirm', { token, sid, number: 1 });
    assert.equal(locked.status, 200, JSON.stringify(locked.body));
    const sum = await summary(api, token);
    assert.equal(sum.status, 200, JSON.stringify(sum.body));
    assert.equal(sum.body.members, 3, '按 ref 去重：A/B/C 共 3 人');
  });

  it('缺密文/member_enc 非法的行必须让场次读取失败（不做明文降级）', async () => {
    await withDb(async (c) => {
      const r = await c.query('UPDATE player SET member_enc = NULL WHERE session_id = $1 AND id = $2',
        [sid, memberRef(A)]);
      assert.equal(r.rowCount, 1, '当前轮次应有 A 的 player 行');
    });
    const s = await api.get('/api/state?sid=' + encodeURIComponent(sid) + '&token=' + encodeURIComponent(token));
    assert.equal(s.status, 500, '缺密文必须报错，而不是拿 ref 当明文继续跑：' + JSON.stringify(s.body));
    assert.ok(!JSON.stringify(s.body).includes(A), '错误响应里也不能带出原文');
  });

  it('私钥备份：上传后任意浏览器可用密码解出私钥并还原 CSV 密文', async () => {
    const pass = 'Cross-Browser-Pass-2026!';
    const payload = { privateKey: MEMBER_VAULT_PRIVATE_KEY, publicKey: MEMBER_ENV.MEMBER_VAULT_PUBLIC_KEY };
    const backup = await MC.encrypt(pass, payload);
    assert.equal(backup.kdf, 'ARGON2ID');
    assert.equal(backup.v, 2);

    // 公钥 + 加密私钥备份一起上传
    const put = await api.put('/api/member-vault/key', { token, publicKey: payload.publicKey, backup });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.backupSaved, true);

    const st = await api.get('/api/member-vault/status?token=' + encodeURIComponent(token));
    assert.equal(st.status, 200);
    assert.equal(st.body.backupAvailable, true);

    // 服务端返回的备份：只有密文信封，没有密码/私钥明文
    const gb = await api.get('/api/member-vault/key-backup?token=' + encodeURIComponent(token));
    assert.equal(gb.status, 200, JSON.stringify(gb.body));
    assert.equal(gb.body.publicKey, payload.publicKey);
    assert.deepEqual(gb.body.backup, backup);
    const raw = JSON.stringify(gb.body);
    assert.ok(!raw.includes(pass), '响应里不能出现密码');
    assert.ok(!raw.includes(MEMBER_VAULT_PRIVATE_KEY), '响应里不能出现私钥明文');
    assert.ok(!raw.includes('PRIVATE KEY'));

    // 模拟另一台浏览器：没有任何本机状态，仅凭密码解出同一把私钥
    const got = await MC.decrypt(gb.body.backup, pass);
    assert.equal(got.privateKey, MEMBER_VAULT_PRIVATE_KEY);
    assert.equal(got.publicKey, payload.publicKey);
    await assert.rejects(() => MC.decrypt(gb.body.backup, 'WrongPass!'), (e) => e.code === 'DECRYPT_FAILED');

    // 用跨浏览器解出的私钥解密服务端 CSV 的 midp:v2 密文
    const csv = await exportCsv(api, token, { level: 'detail' });
    assert.equal(csv.status, 200);
    const table = toTable(csv.text);
    const tokens = table.records.map((r) => r['會員號密文']).filter(Boolean);
    const plains = await MC.decryptMemberTokens(got.privateKey, tokens);
    for (const plain of [A, B, C]) assert.ok(plains.includes(plain), '跨浏览器解出：' + plain);

    // 落库只有密文备份
    const row = await withDb(async (c) => {
      const q = await c.query("SELECT value FROM app_config WHERE key = 'member_vault_key_backup'");
      return q.rows[0] && q.rows[0].value;
    });
    assert.ok(row, '备份必须落库');
    assert.equal(row, JSON.stringify(backup));
    assert.ok(!row.includes('PRIVATE KEY') && !row.includes(MEMBER_VAULT_PRIVATE_KEY));

    // 拒绝私钥明文字段、未知字段与弱化 KDF 参数的备份
    const extraKey = await api.put('/api/member-vault/key-backup', {
      token, backup: { ...backup, privateKey: MEMBER_VAULT_PRIVATE_KEY }
    });
    assert.equal(extraKey.status, 400);
    assert.equal(extraKey.body.code, 'invalid_backup');
    const extraField = await api.put('/api/member-vault/key-backup', { token, backup, password: pass });
    assert.equal(extraField.status, 400);
    assert.equal(extraField.body.code, 'forbidden_field');
    for (const bad of [
      { ...backup, mem: 19456 }, { ...backup, iter: 2 }, { ...backup, par: 2 },
      { ...backup, v: 1 }, { ...backup, salt: 'x' }, { ...backup, kdf: 'PBKDF2-SHA256' }
    ]) {
      const r = await api.put('/api/member-vault/key-backup', { token, backup: bad });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'invalid_backup');
    }
  });

  it('改密：重包同一把私钥覆盖备份，旧密码失效、新密码可解，密文不变', async () => {
    const oldPass = 'Cross-Browser-Pass-2026!';
    const newPass = 'Cross-Browser-Pass-2026-New!';
    const gb = await api.get('/api/member-vault/key-backup?token=' + encodeURIComponent(token));
    const oldBackup = gb.body.backup;
    const oldPayload = await MC.decrypt(oldBackup, oldPass);
    const newBackup = await MC.encrypt(newPass, {
      privateKey: oldPayload.privateKey, publicKey: oldPayload.publicKey
    });
    assert.notEqual(newBackup.salt, oldBackup.salt);

    const put = await api.put('/api/member-vault/key-backup', { token, backup: newBackup });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const gb2 = await api.get('/api/member-vault/key-backup?token=' + encodeURIComponent(token));
    assert.deepEqual(gb2.body.backup, newBackup);
    await assert.rejects(() => MC.decrypt(gb2.body.backup, oldPass), (e) => e.code === 'DECRYPT_FAILED');
    const newPayload = await MC.decrypt(gb2.body.backup, newPass);
    assert.equal(newPayload.privateKey, oldPayload.privateKey, '改密只重包同一把私钥');
    assert.equal(newPayload.publicKey, oldPayload.publicKey);
  });

  it('CSV 导出遇到密文与 ref 不一致必须拒绝（不导出未知密文）', async () => {
    // 临时停用 append-only 触发器制造一行坏密文：导出必须整体 500 拒绝，而不是把坏令牌写给用户。
    await withDb(async (c) => {
      await c.query('ALTER TABLE round_archive_entry DISABLE TRIGGER trg_round_archive_entry_no_update_delete');
      try {
        const r = await c.query(
          `UPDATE round_archive_entry SET member_enc = 'midp:v1:broken'
            WHERE archive_id IN (SELECT archive_id FROM round_archive WHERE session_id = $1)
              AND member_id = $2`, [sid, memberRef(A)]
        );
        assert.ok(r.rowCount >= 1, '归档里应有 A 的明细行');
      } finally {
        await c.query('ALTER TABLE round_archive_entry ENABLE TRIGGER trg_round_archive_entry_no_update_delete');
      }
    });
    const csv = await exportCsv(api, token, { level: 'detail' });
    assert.equal(csv.status, 500, '坏密文必须整体拒绝：' + csv.text);
    assert.equal(csv.body.code, 'member_cipher_invalid');
    assert.ok(!JSON.stringify(csv.body).includes(A));
  });
});

/* ---------------- C. 冷启动无公钥：拒绝写入，直到浏览器上传公钥 ---------------- */

describe('会员号加密：无公钥冷启动与上传公钥/备份', () => {
  let srv;
  let c;
  let tk;
  let ssid;
  let sut;
  let firstBrowser;   // 第一节上传的浏览器密钥对（重置后用于验证旧密文仍可被旧私钥解开）
  const NO_PUB_ENV = { ...MEMBER_ENV, MEMBER_VAULT_PUBLIC_KEY: '' };

  before(async () => {
    await resetSchema();
    srv = await startServer({
      databaseUrl: databaseUrl(),
      env: { INSTANCE_ID: 'i-member-nokey', ...NO_PUB_ENV }
    });
    c = makeClient(srv.base);
    const admin = await login(c);
    tk = admin.token;
    ssid = admin.sid;
    const u = await unlock(c, ssid);
    assert.equal(u.status, 200);
    sut = u.body.ut;
  });

  after(async () => {
    if (srv) await srv.stop();
  });

  it('未配置公钥：状态 initialized=false，扫码返回 503 member_vault_not_initialized', async () => {
    const st = await c.get('/api/member-vault/status?token=' + encodeURIComponent(tk));
    assert.equal(st.status, 200);
    assert.equal(st.body.initialized, false);
    assert.equal(st.body.publicKeyBits, 0);
    assert.equal(st.body.backupAvailable, false);

    const r = await scan(c, ssid, sut, 'NO-KEY-001');
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.code, 'member_vault_not_initialized');
    const rows = await withDb(async (db) => (await db.query('SELECT count(*)::int AS n FROM player')).rows[0].n);
    assert.equal(rows, 0, '未初始化时不得写入任何玩家行（更不能存明文）');
  });

  it('浏览器上传公钥与加密私钥备份后才允许扫码，且服务端仍无法解密', async () => {
    // 管理员浏览器里本地生成的 RSA 密钥对：公钥 + Argon2id 加密的私钥备份
    const browser = genRsa();
    firstBrowser = browser;
    const browserPrivateB64 = browser.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const pass = 'NoKey-Pass-2026!';
    const backup = await MC.encrypt(pass, { privateKey: browserPrivateB64, publicKey: browser.publicKeyB64 });
    const put = await c.put('/api/member-vault/key', {
      token: tk, publicKey: browser.publicKeyB64, backup
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.initialized, true);
    assert.equal(put.body.backupSaved, true);

    const r = await scan(c, ssid, sut, 'AFTER-KEY-001');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pid, memberRef('AFTER-KEY-001'));

    const enc = await withDb(async (db) => {
      const q = await db.query('SELECT member_enc FROM player WHERE id = $1', [r.body.pid]);
      return q.rows[0].member_enc;
    });
    assert.match(enc, /^midp:v2:/);
    assert.ok(!enc.includes('AFTER-KEY-001'));
    assert.equal(decryptToken(enc, browser.privateKey), 'AFTER-KEY-001', '只有浏览器私钥能解');
    assert.equal(enc.split(':')[2], memberKeyId(browser.publicKeyB64));

    // 库里只有公钥 + 加密私钥备份密文，没有私钥明文
    const storedRows = await withDb(async (db) => {
      const q = await db.query("SELECT key, value FROM app_config WHERE key IN ('member_vault_public_key', 'member_vault_key_backup') ORDER BY key");
      return q.rows;
    });
    assert.deepEqual(storedRows.map((r) => r.key), ['member_vault_key_backup', 'member_vault_public_key']);
    assert.equal(storedRows[1].value, browser.publicKeyB64);
    assert.equal(storedRows[0].value, JSON.stringify(backup));
    const storedRaw = JSON.stringify(storedRows);
    assert.ok(!storedRaw.includes(browserPrivateB64));
    assert.ok(!storedRaw.includes(pass));

    // 模拟另一台浏览器：只凭密码解出私钥，再解密库中密文
    const gb = await c.get('/api/member-vault/key-backup?token=' + encodeURIComponent(tk));
    assert.equal(gb.status, 200);
    const unlocked = await MC.decrypt(gb.body.backup, pass);
    assert.equal(unlocked.privateKey, browserPrivateB64);
    assert.equal(decryptToken(enc, browser.privateKey), 'AFTER-KEY-001');
    assert.deepEqual(await MC.decryptMemberTokens(unlocked.privateKey, [enc]), ['AFTER-KEY-001']);

    // 再换一把公钥必须冲突
    const other = genRsa();
    const conflict = await c.put('/api/member-vault/key', { token: tk, publicKey: other.publicKeyB64 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'public_key_mismatch');
  });

  it('reset：非管理员 401、确认短语错误/多余字段 400；成功后公钥与备份清空、扫码 503、写审计', async () => {
    const before = await withDb(async (db) => {
      const q = await db.query('SELECT member_enc FROM player WHERE id = $1', [memberRef('AFTER-KEY-001')]);
      return q.rows[0] && q.rows[0].member_enc;
    });
    assert.match(before, /^midp:v2:/);

    const anon = await c.post('/api/member-vault/reset', { confirm: 'RESET' });
    assert.equal(anon.status, 401);
    const wrong = await c.post('/api/member-vault/reset', { token: tk, confirm: 'reset' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'confirm_required');
    const extra = await c.post('/api/member-vault/reset', { token: tk, confirm: 'RESET', force: true });
    assert.equal(extra.status, 400);
    assert.equal(extra.body.code, 'forbidden_field');
    const missing = await c.post('/api/member-vault/reset', { token: tk });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'confirm_required');

    const ok = await c.post('/api/member-vault/reset', { token: tk, confirm: 'RESET' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.reset, true);
    assert.equal(ok.body.hadPublicKey, true);
    assert.equal(ok.body.hadBackup, true);

    const st = await c.get('/api/member-vault/status?token=' + encodeURIComponent(tk));
    assert.equal(st.body.initialized, false);
    assert.equal(st.body.backupAvailable, false);
    const gb = await c.get('/api/member-vault/key-backup?token=' + encodeURIComponent(tk));
    assert.equal(gb.body.initialized, false);
    assert.equal(gb.body.publicKey, null);
    assert.equal(gb.body.backup, null);

    const rows = await withDb(async (db) => (await db.query(
      "SELECT key FROM app_config WHERE key IN ('member_vault_public_key','member_vault_key_backup')"
    )).rows);
    assert.equal(rows.length, 0, '公钥与备份两行都要删掉');

    const r = await scan(c, ssid, sut, 'NO-KEY-002');
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.code, 'member_vault_not_initialized');

    // 审计留痕且不含密钥材料
    const audit = await c.get('/api/audit?token=' + encodeURIComponent(tk));
    assert.equal(audit.status, 200);
    const ev = (audit.body.rows || []).find((x) => x.action === 'member_vault_reset');
    assert.ok(ev, '必须有 member_vault_reset 审计记录');
    const raw = JSON.stringify(ev);
    assert.ok(!raw.includes('PRIVATE KEY'));
  });

  it('reset 后可重新设置新密钥：新数据用新公钥加密（新 keyId），旧密文原样保留且仍可用旧私钥验证', async () => {
    // 模拟管理员浏览器：本地生成新 RSA 密钥对 + 新密码加密的备份
    const fresh = genRsa();
    const freshPrivateB64 = fresh.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const pass2 = 'After-Reset-Pass-2026!';
    const backup2 = await MC.encrypt(pass2, { privateKey: freshPrivateB64, publicKey: fresh.publicKeyB64 });
    const put = await c.put('/api/member-vault/key', {
      token: tk, publicKey: fresh.publicKeyB64, backup: backup2
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.initialized, true);
    assert.equal(put.body.backupSaved, true);

    const r = await scan(c, ssid, sut, 'AFTER-RESET-002');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await withDb(async (db) => {
      const q = await db.query('SELECT member_enc FROM player WHERE id = $1', [r.body.pid]);
      return q.rows[0].member_enc;
    });
    assert.match(row, /^midp:v2:/);
    assert.equal(row.split(':')[2], memberKeyId(fresh.publicKeyB64));
    assert.equal(decryptToken(row, fresh.privateKey), 'AFTER-RESET-002');

    // 旧密文还在库里，旧私钥仍能解（服务端不动数据）
    const oldEnc = await withDb(async (db) => {
      const q = await db.query('SELECT member_enc FROM player WHERE id = $1', [memberRef('AFTER-KEY-001')]);
      return q.rows[0] && q.rows[0].member_enc;
    });
    assert.match(oldEnc, /^midp:v2:/);
    assert.notEqual(oldEnc.split(':')[2], memberKeyId(fresh.publicKeyB64), '新旧密文 keyId 必须不同');
    assert.equal(decryptToken(oldEnc, firstBrowser.privateKey), 'AFTER-KEY-001');

    // 跨浏览器：用新密码解出备份里的新私钥，解密新密文
    const gb = await c.get('/api/member-vault/key-backup?token=' + encodeURIComponent(tk));
    const unlocked = await MC.decrypt(gb.body.backup, pass2);
    assert.equal(unlocked.privateKey, freshPrivateB64);
    assert.deepEqual(
      await MC.decryptMemberTokens(unlocked.privateKey, [row], { publicKey: unlocked.publicKey }),
      ['AFTER-RESET-002']
    );

  });
});
