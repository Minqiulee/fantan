/**
 * 会员号加密密码 / 私钥备份 / 密文解密（浏览器本地模块）单测。
 *
 * 约束：
 *   - 密码只来自用户输入，经 Argon2id(64 MiB、3 轮、并行度 1、随机 16B 盐) 派生 AES-256-GCM 密钥；
 *   - envelope 是可上传服务端的「私钥备份」密文：正确密码可解出私钥/公钥，错误密码不可解；
 *   - envelope 不含密码、派生密钥或私钥明文；篡改版本/参数/盐/IV/密文/标签必须被拒绝；
 *   - 只支持当前 v2（Argon2id）信封；旧版 v1（PBKDF2）信封按 INVALID_DATA 拒绝；
 *   - midp:v2 令牌带公钥指纹 keyId：当前密钥（指纹匹配）解密失败仍整批失败；
 *   - 旧密钥纪元密文（v2 指纹不匹配）与解不开的 v1 历史密文输出占位 STALE_PLACEHOLDER，不阻断整份导出；
 *   - 标签/结构/脱敏标签/私钥任一不符（当前密钥 v2）即整批失败。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MC = require('../public/shared/member-vault-crypto.js');
const { createCodec } = require('../lib/member-id.js');

const webcrypto = globalThis.crypto || crypto.webcrypto;
const enc = (s) => new TextEncoder().encode(s);
const b64url = (buf) => Buffer.from(buf).toString('base64url');

const PWD = 'Unit-Test-Pass-987!';

async function genRsaKeyPair() {
  const kp = await webcrypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['encrypt', 'decrypt']
  );
  const spki = new Uint8Array(await webcrypto.subtle.exportKey('spki', kp.publicKey));
  const pkcs8 = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', kp.privateKey));
  return {
    publicKey: Buffer.from(spki).toString('base64'),
    privateKey: Buffer.from(pkcs8).toString('base64')
  };
}

async function makeKeys() {
  const keys = await genRsaKeyPair();
  const payload = { privateKey: keys.privateKey, publicKey: keys.publicKey, createdAt: 1700000000000 };
  return { keys, payload };
}

describe('会员号加密密码：本机私钥备份信封（Argon2id 加密）', () => {
  it('正确密码可解回私钥/公钥；envelope 不含密码、私钥或密钥片段', async () => {
    const { keys, payload } = await makeKeys();
    const env = await MC.encrypt(PWD, payload);
    assert.equal(env.v, 2);
    assert.equal(env.alg, 'AES-256-GCM');
    assert.equal(env.kdf, 'ARGON2ID');
    assert.equal(env.mem, 65536);
    assert.equal(env.iter, 3);
    assert.equal(env.par, 1);
    assert.match(env.salt, /^[A-Za-z0-9_-]+$/);
    assert.match(env.iv, /^[A-Za-z0-9_-]+$/);
    assert.match(env.ct, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(Object.keys(env).sort(), ['alg', 'ct', 'iter', 'iv', 'kdf', 'mem', 'par', 'salt', 'v']);

    const raw = JSON.stringify(env);
    assert.ok(!raw.includes(PWD), 'envelope 里不能出现密码');
    assert.ok(!raw.includes('PRIVATE KEY'));
    assert.ok(!raw.includes(keys.privateKey), 'envelope 里不能出现私钥');
    assert.ok(!raw.includes(keys.privateKey.slice(0, 40)), 'envelope 里不能出现私钥片段');
    assert.ok(!raw.includes(keys.publicKey), 'envelope 里不能出现公钥');
    assert.ok(!Object.values(env).some((v) => typeof v === 'string' && v.includes(PWD)));

    const got = await MC.decrypt(env, PWD);
    assert.equal(got.magic, MC.MAGIC);
    assert.equal(got.v, MC.VERSION);
    assert.equal(got.check, MC.CHECK_TEXT);
    assert.equal(got.privateKey, keys.privateKey);
    assert.equal(got.publicKey, keys.publicKey);
    assert.equal(got.createdAt, 1700000000000);
    assert.equal(MC.validatePayload(got), true);
  });

  it('同一密码两次加密随机盐与 IV 不同，都能解开', async () => {
    const { payload } = await makeKeys();
    const a = await MC.encrypt(PWD, payload);
    const b = await MC.encrypt(PWD, payload);
    assert.notEqual(a.salt, b.salt, '盐必须随机');
    assert.notEqual(a.iv, b.iv, 'IV 必须随机');
    assert.notEqual(a.ct, b.ct);
    assert.deepEqual(await MC.decrypt(a, PWD), await MC.decrypt(b, PWD));
  });

  it('错误密码/近似密码解不开（DECRYPT_FAILED）', async () => {
    const { payload } = await makeKeys();
    const env = await MC.encrypt(PWD, payload);
    await assert.rejects(() => MC.decrypt(env, PWD + 'x'), (e) => e.code === 'DECRYPT_FAILED');
    await assert.rejects(() => MC.decrypt(env, PWD.slice(0, -1)), (e) => e.code === 'DECRYPT_FAILED');
    await assert.rejects(() => MC.decrypt(env, PWD.toLowerCase()), (e) => e.code === 'DECRYPT_FAILED');
    await assert.rejects(() => MC.decrypt(env, ' ' + PWD), (e) => e.code === 'DECRYPT_FAILED');
  });

  it('空密码/纯空白密码拒绝加密与解密', async () => {
    const { payload } = await makeKeys();
    await assert.rejects(() => MC.encrypt('', payload), (e) => e.code === 'INVALID_PASSWORD');
    await assert.rejects(() => MC.encrypt('   ', payload), (e) => e.code === 'INVALID_PASSWORD');
    await assert.rejects(() => MC.decrypt({}, ''), (e) => e.code === 'INVALID_PASSWORD');
    const env = await MC.encrypt(PWD, payload);
    await assert.rejects(() => MC.decrypt(env, ''), (e) => e.code === 'INVALID_PASSWORD');
  });

  it('异常 envelope：版本/算法/KDF/参数/盐/IV/密文/编码异常在 KDF 前拒绝（INVALID_DATA）', async () => {
    const { payload } = await makeKeys();
    const env = await MC.encrypt(PWD, payload);
    const bad = [
      { ...env, v: 3 },
      { ...env, v: 0 },
      { ...env, alg: 'AES-128-GCM' },
      { ...env, kdf: 'PBKDF2-SHA256' },
      { ...env, kdf: 'scrypt' },
      { ...env, mem: 19456 },
      { ...env, mem: 65537 },
      { ...env, iter: 1 },
      { ...env, iter: 4 },
      { ...env, par: 2 },
      { ...env, salt: env.salt.slice(0, 8) },
      { ...env, iv: 'short' },
      { ...env, iv: env.iv + '=' },
      { ...env, iv: '!' + env.iv.slice(1) },
      { ...env, ct: env.ct.slice(0, 20) },
      { ...env, ct: 'not valid base64!' },
      { ...env, ct: env.ct.slice(0, 21) },
      { ...env, ct: env.ct + '==' }
    ];
    for (const b of bad) {
      await assert.rejects(() => MC.decrypt(b, PWD), (e) => e.code === 'INVALID_DATA', JSON.stringify(b).slice(0, 80));
      assert.throws(() => MC.validateEnvelope(b), (e) => e.code === 'INVALID_DATA');
    }
    assert.throws(() => MC.validateEnvelope(null), (e) => e.code === 'INVALID_DATA');
    assert.throws(() => MC.validateEnvelope([]), (e) => e.code === 'INVALID_DATA');
    assert.ok(MC.validateEnvelope(env));
  });

  it('篡改密文/盐/IV：认证失败（DECRYPT_FAILED）', async () => {
    const { payload } = await makeKeys();
    const env = await MC.encrypt(PWD, payload);
    const flip = (b64) => (b64[0] === 'A' ? 'B' : 'A') + b64.slice(1);
    await assert.rejects(() => MC.decrypt({ ...env, ct: flip(env.ct) }, PWD), (e) => e.code === 'DECRYPT_FAILED');
    await assert.rejects(() => MC.decrypt({ ...env, salt: flip(env.salt) }, PWD), (e) => e.code === 'DECRYPT_FAILED');
    await assert.rejects(() => MC.decrypt({ ...env, iv: flip(env.iv) }, PWD), (e) => e.code === 'DECRYPT_FAILED');
  });

  it('载荷校验：私钥/公钥必须是非空规范 base64，拒绝异常结构与超长值', () => {
    const base = { magic: MC.MAGIC, v: MC.VERSION, check: MC.CHECK_TEXT };
    const pub = Buffer.from('dummy-public').toString('base64');
    const priv = Buffer.from('dummy-private').toString('base64');
    assert.equal(MC.validatePayload({ ...base, privateKey: priv, publicKey: pub }), true);
    assert.equal(MC.validatePayload({ ...base, privateKey: '', publicKey: pub }), false);
    assert.equal(MC.validatePayload({ ...base, privateKey: priv, publicKey: '' }), false);
    assert.equal(MC.validatePayload({ ...base, privateKey: priv }), false, '缺公钥');
    assert.equal(MC.validatePayload({ ...base, publicKey: pub }), false, '缺私钥');
    assert.equal(MC.validatePayload({ ...base, privateKey: 123, publicKey: pub }), false);
    assert.equal(MC.validatePayload({ ...base, privateKey: priv, publicKey: 'not base64!' }), false);
    assert.equal(MC.validatePayload({ ...base, privateKey: priv + '=', publicKey: pub }), false, '长度非 4 倍数');
    assert.equal(MC.validatePayload({ ...base, privateKey: priv, publicKey: 'A'.repeat(8193) }), false, '超长');
    assert.equal(MC.validatePayload({ ...base, privateKey: priv, publicKey: pub, createdAt: 'not-a-date' }), false);
    assert.equal(MC.validatePayload({ ...base, magic: 'other', privateKey: priv, publicKey: pub }), false);
    assert.equal(MC.validatePayload({ ...base, v: 1, privateKey: priv, publicKey: pub }), false);
    assert.equal(MC.validatePayload({ ...base, check: 'WRONG', privateKey: priv, publicKey: pub }), false);
    assert.equal(MC.validatePayload(null), false);
    assert.equal(MC.validatePayload([]), false);
  });

  it('加密入参缺私钥/公钥/非法载荷时拒绝（INVALID_DATA）', async () => {
    const { keys } = await makeKeys();
    await assert.rejects(() => MC.encrypt(PWD, {}), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.encrypt(PWD, { privateKey: keys.privateKey }), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.encrypt(PWD, { publicKey: keys.publicKey }), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.encrypt(PWD, { privateKey: 'bad', publicKey: keys.publicKey }), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.encrypt(PWD, null), (e) => e.code === 'INVALID_DATA');
  });

  it('旧版 v1（PBKDF2）信封不再兼容：结构校验直接 INVALID_DATA，不进入 KDF', async () => {
    const { keys, payload } = await makeKeys();
    const legacy = {
      v: 1, alg: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iter: 600000,
      salt: b64url(crypto.randomBytes(16)), iv: b64url(crypto.randomBytes(12)),
      ct: b64url(crypto.randomBytes(64))
    };
    await assert.rejects(() => MC.decrypt(legacy, PWD), (e) => e.code === 'INVALID_DATA');
    assert.throws(() => MC.validateEnvelope(legacy), (e) => e.code === 'INVALID_DATA');
    assert.equal(MC.LEGACY_VERSION, undefined);
    assert.equal(MC.LEGACY_KDF, undefined);
    assert.equal(typeof MC.encrypt, 'function');
    assert.ok(payload);
    assert.ok(keys);
  });
});

describe('会员号密文解密：midp:v2 令牌（持私钥，兼容 v1）', () => {
  const pepper = crypto.randomBytes(32).toString('base64');
  const MEMBERS = ['MEMBER0001', 'M,0002', '会员-003'];
  const STALE = MC.STALE_PLACEHOLDER;

  async function setup() {
    const { keys, payload } = await makeKeys();
    const codec = createCodec({ MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: keys.publicKey });
    const tokens = MEMBERS.map((m) => codec.seal(m));
    const env = await MC.encrypt(PWD, payload);
    return { keys, payload, codec, tokens, env };
  }

  /** 手搓历史 midp:v1 八段令牌（无 keyId、AAD 不带指纹）。 */
  function sealLegacyV1(codec, plain, publicKeyB64) {
    const ref = codec.ref(plain);
    const mask = codec.mask(plain);
    const dek = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from('member_id|midp|v1|' + ref, 'utf8'));
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const pub = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    const wrapped = crypto.publicEncrypt(
      { key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, dek
    );
    return ['midp', 'v1', ref, Buffer.from(mask, 'utf8').toString('base64url'),
      wrapped.toString('base64url'), iv.toString('base64url'),
      ct.toString('base64url'), tag.toString('base64url')].join(':');
  }

  it('keyIdFromPublicKey 与 lib/member-id.js 的 publicKeyId 一致（SPKI DER SHA-256 前 16 hex）', async () => {
    const { codec } = await setup();
    const keys = await makeKeys();
    const c2 = createCodec({ MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: keys.keys.publicKey });
    const id = await MC.keyIdFromPublicKey(keys.keys.publicKey);
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(id, c2.publicKeyId());
    assert.ok(codec.publicKeyId());
    await assert.rejects(() => MC.keyIdFromPublicKey('not-base64'), (e) => e.code === 'INVALID_DATA');
  });

  it('parseMemberToken 解析 v2 九段结构（含 keyId）；结构异常一律 INVALID_DATA', async () => {
    const { tokens, keys } = await setup();
    const p = MC.parseMemberToken(tokens[0]);
    assert.equal(p.version, 2);
    assert.match(p.keyId, /^[0-9a-f]{16}$/);
    assert.equal(p.keyId, await MC.keyIdFromPublicKey(keys.publicKey));
    assert.match(p.ref, /^m_[0-9a-f]{32}$/);
    assert.equal(p.mask, '****001');
    assert.equal(p.wrapped.length % 128, 0);
    assert.equal(p.iv.length, 12);
    assert.ok(p.ct instanceof Uint8Array && p.ct.length >= 1);
    assert.ok(p.tag instanceof Uint8Array && p.tag.length === 16);

    const parts = tokens[0].split(':');
    const bad = [
      '',
      'midp:v2:short',
      parts.slice(0, 8).join(':'),
      [...parts, 'extra'].join(':'),
      ['mid:v2', ...parts.slice(1)].join(':'),
      ['midp:v3', ...parts.slice(1)].join(':'),
      ['midp', 'v2', 'KEYID', ...parts.slice(3)].join(':'),
      ['midp', 'v2', 'zzzzzzzzzzzzzzzz', ...parts.slice(3)].join(':'),
      ['midp', 'v2', parts[2], 'm_xyz', ...parts.slice(4)].join(':'),
      ['midp', 'v2', parts[2], parts[3], '***', ...parts.slice(5)].join(':'),
      ['midp', 'v2', parts[2], parts[3], parts[4], parts[5].slice(0, 100), ...parts.slice(6)].join(':'),
      ['midp', 'v2', parts[2], parts[3], parts[4], parts[5], parts[6] + 'A', ...parts.slice(7)].join(':'),
      ['midp', 'v2', parts[2], parts[3], parts[4], parts[5], parts[6], parts[7], 'A'.repeat(10)].join(':'),
      ['midp', 'v2', parts[2], parts[3], parts[4], parts[5], parts[6], parts[7] + '!', parts[8]].join(':')
    ];
    for (const t of bad) {
      assert.throws(() => MC.parseMemberToken(t), (e) => e.code === 'INVALID_DATA', t.slice(0, 40));
    }
    assert.throws(() => MC.parseMemberToken(null), (e) => e.code === 'INVALID_DATA');
  });

  it('历史 midp:v1 八段令牌仍可解析（version=1，keyId 为空）', async () => {
    const { keys, codec } = await setup();
    const legacy = sealLegacyV1(codec, MEMBERS[0], keys.publicKey);
    const p = MC.parseMemberToken(legacy);
    assert.equal(p.version, 1);
    assert.equal(p.keyId, '');
    assert.equal(p.ref, codec.ref(MEMBERS[0]));
    assert.equal(p.mask, '****001');
  });

  it('用解锁出的私钥逐条解密，空字符串原样保留；输出顺序与令牌一致', async () => {
    const { keys, tokens } = await setup();
    const input = [tokens[0], '', tokens[1], tokens[2], ''];
    const got = await MC.decryptMemberTokens(keys.privateKey, input, { publicKey: keys.publicKey });
    assert.deepEqual(got, [MEMBERS[0], '', MEMBERS[1], MEMBERS[2], '']);
  });

  it('密码解锁出的私钥可用于解密；错误密码在信封层就失败（不会进入条目解密）', async () => {
    const { env, tokens, keys } = await setup();
    const payload = await MC.decrypt(env, PWD);
    const got = await MC.decryptMemberTokens(payload.privateKey, tokens, { publicKey: payload.publicKey });
    assert.deepEqual(got, MEMBERS);
    await assert.rejects(() => MC.decrypt(env, 'wrong-password'), (e) => e.code === 'DECRYPT_FAILED');
    assert.equal(payload.publicKey, keys.publicKey);
  });

  it('历史 midp:v1 令牌：对应私钥可解；解不开（旧密钥）时输出占位而不阻断整批', async () => {
    const { keys, codec } = await setup();
    const v1ok = sealLegacyV1(codec, 'OLD-OK-001', keys.publicKey);
    assert.deepEqual(
      await MC.decryptMemberTokens(keys.privateKey, [v1ok], { publicKey: keys.publicKey }),
      ['OLD-OK-001']
    );
    // 不带 opts 也能解兼容的 v1
    assert.deepEqual(await MC.decryptMemberTokens(keys.privateKey, [v1ok]), ['OLD-OK-001']);

    // 换一把私钥（密钥重置后的新密钥）解旧 v1 密文 → 占位
    const other = await makeKeys();
    const legacyOld = sealLegacyV1(codec, 'OLD-GONE-002', keys.publicKey);
    const got = await MC.decryptMemberTokens(
      other.keys.privateKey, [legacyOld, v1ok, ''], { publicKey: other.keys.publicKey }
    );
    assert.deepEqual(got, [STALE, STALE, '']);
  });

  it('keyId 不匹配（旧密钥纪元）：输出占位，新旧密文混合批次照常返回', async () => {
    const { keys, codec } = await setup();
    const fresh = await makeKeys();
    const freshCodec = createCodec({ MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: fresh.keys.publicKey });
    const oldV2 = codec.seal('OLD-EPOCH-001');
    const newV2 = freshCodec.seal('NEW-EPOCH-002');
    assert.notEqual(oldV2.split(':')[2], newV2.split(':')[2], '不同公钥 keyId 不同');

    const got = await MC.decryptMemberTokens(
      fresh.keys.privateKey, ['', oldV2, newV2], { publicKey: fresh.keys.publicKey }
    );
    assert.deepEqual(got, ['', STALE, 'NEW-EPOCH-002']);

    // 旧密钥（拿旧私钥解新/旧混合）仍按指纹判断：旧 keyId 匹配 → 旧密文可解，新密钥密文占位
    const gotOld = await MC.decryptMemberTokens(
      keys.privateKey, [oldV2, newV2], { publicKey: keys.publicKey }
    );
    assert.deepEqual(gotOld, ['OLD-EPOCH-001', STALE]);

    // 传 keyId 也可以；非法 keyId → INVALID_DATA
    const byId = await MC.decryptMemberTokens(
      fresh.keys.privateKey, [oldV2, newV2], { keyId: await MC.keyIdFromPublicKey(fresh.keys.publicKey) }
    );
    assert.deepEqual(byId, [STALE, 'NEW-EPOCH-002']);
    await assert.rejects(
      () => MC.decryptMemberTokens(fresh.keys.privateKey, [newV2], { keyId: 'not-hex!' }),
      (e) => e.code === 'INVALID_DATA'
    );
  });

  it('明文含特殊字符/中文也能原样还原（UTF-8）', async () => {
    const { keys, codec } = await setup();
    const weird = '会员_0003,测试';
    const tok = codec.seal(weird);
    assert.deepEqual(
      await MC.decryptMemberTokens(keys.privateKey, [tok], { publicKey: keys.publicKey }),
      [weird]
    );
  });

  it('当前密钥 v2 令牌被篡改：整批拒绝（ITEM_DECRYPT_FAILED），不返回部分明文', async () => {
    const { keys, tokens } = await setup();
    const p = tokens[0].split(':');
    const flip = (b64) => {
      const buf = Buffer.from(b64, 'base64url');
      buf[0] ^= 0xff;
      return buf.toString('base64url');
    };
    const badTokens = [
      [...p.slice(0, 8), flip(p[8])].join(':'),              // tag 篡改
      [...p.slice(0, 7), flip(p[7]), p[8]].join(':'),        // ct 篡改
      [...p.slice(0, 5), flip(p[5]), ...p.slice(6)].join(':'), // wrapped DEK 篡改
      [...p.slice(0, 6), flip(p[6]), ...p.slice(7)].join(':'), // IV 篡改
      [...p.slice(0, 4), Buffer.from('****999', 'utf8').toString('base64url'), ...p.slice(5)].join(':') // 脱敏标签不符
    ];
    for (const bad of badTokens) {
      await assert.rejects(
        () => MC.decryptMemberTokens(keys.privateKey, [tokens[1], bad, tokens[2]], { publicKey: keys.publicKey }),
        (e) => e.code === 'ITEM_DECRYPT_FAILED',
        bad.slice(0, 48)
      );
    }
    // ref 换成另一个合法 ref（AAD 不匹配）
    const otherRef = createCodec({ MEMBER_ID_PEPPER: pepper, MEMBER_VAULT_PUBLIC_KEY: keys.publicKey }).ref('OTHER-MEMBER');
    assert.notEqual(otherRef, p[3]);
    const swapped = [...p.slice(0, 3), otherRef, ...p.slice(4)].join(':');
    await assert.rejects(
      () => MC.decryptMemberTokens(keys.privateKey, [swapped], { publicKey: keys.publicKey }),
      (e) => e.code === 'ITEM_DECRYPT_FAILED'
    );
  });

  it('用另一把私钥解当前指纹匹配的 v2 令牌：ITEM_DECRYPT_FAILED（不算旧纪元）', async () => {
    const { tokens, keys } = await setup();
    const other = await makeKeys();
    await assert.rejects(
      () => MC.decryptMemberTokens(other.keys.privateKey, tokens, { publicKey: keys.publicKey }),
      (e) => e.code === 'ITEM_DECRYPT_FAILED'
    );
  });

  it('任一令牌结构非法或私钥非法：INVALID_DATA（先全量校验，不逐条泄漏进度）', async () => {
    const { keys, tokens } = await setup();
    await assert.rejects(() => MC.decryptMemberTokens(keys.privateKey, tokens[0]), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.decryptMemberTokens(keys.privateKey, null), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.decryptMemberTokens('not-base64', tokens), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.decryptMemberTokens(null, tokens), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(() => MC.decryptMemberTokens(keys.privateKey, [tokens[0], 'midp:v1:bad']), (e) => e.code === 'INVALID_DATA');
    await assert.rejects(
      () => MC.decryptMemberTokens(Buffer.from('not a private key').toString('base64'), tokens),
      (e) => e.code === 'INVALID_DATA'
    );
  });
});
