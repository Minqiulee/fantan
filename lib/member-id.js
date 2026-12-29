'use strict';
/**
 * member-id.js — 会员号盲索引 + 混合公钥密文（服务端无私钥）
 * ------------------------------------------------------------------
 * 目标：
 *   1. 服务端仍能按会员号做稳定去重（盲索引 ref）；
 *   2. 服务端**不保存任何能解密会员号的密钥**，落库密文只有持有
 *      「会员号加密密码」的管理员浏览器才能解开。
 *
 * 三件产出：
 *
 *   ref(plain)   盲索引：HMAC-SHA256(pepper, plain) 前 128 位（m_…）。
 *                确定性、不可逆，用作 player/identity/archive 的主键，
 *                重复扫码幂等靠它。pepper 由环境变量 MEMBER_ID_PEPPER 提供。
 *
 *   mask(plain)  脱敏 ID（****123，保留末 3 位，长度不足 4 全遮）。
 *                页面展示只需要它，不需要解密。
 *
 *   seal(plain)  混合加密密文（midp:v2:…）：
 *                  - 随机 32 字节 DEK，AES-256-GCM 加密会员号（随机 12B IV，AAD 绑定 keyId+ref）
 *                  - 用管理员浏览器生成的 RSA 公钥（SPKI）以 RSA-OAEP-SHA256 包裹 DEK
 *                  - 令牌内附带公钥指纹 keyId、ref 与脱敏 ID，读库时无需解密即可校验归属/渲染
 *                  - 仍读取/校验历史 midp:v1 令牌（八段，无 keyId；旧密钥纪元密文）
 *                私钥明文只在管理员浏览器内存；密码经 Argon2id 加密成私钥备份密文
 *                存 app_config.member_vault_key_backup（本机 localStorage 仅缓存）；
 *                本模块与整个服务端**没有任何 open/decrypt 能力**。
 *
 * 配置：
 *   MEMBER_ID_PEPPER           盲索引密钥（base64，≥32 字节），必需。
 *   MEMBER_VAULT_PUBLIC_KEY    公钥（SPKI base64/PEM）。可由环境变量提供，或由
 *                              管理员在页面设置密码时上传并存入 app_config；
 *                              未配置时服务端拒绝写入会员号密文，不做明文兜底。
 *
 * 不读取 MEMBER_ID_KEY_* / MEMBER_ID_DEK_* 等旧版私钥或对称密钥；
 * 不存在任何硬编码密钥、默认密钥或降级到旧版 mid:v1 的解密路径。
 */

const crypto = require('crypto');

const CIPHER_PREFIX = 'midp';
const CIPHER_VERSION = 'v2';
const LEGACY_CIPHER_VERSION = 'v1';
const REF_PREFIX = 'm_';
const REF_HEX_LEN = 32;
const MASK_TAIL = 3;
const MAX_PLAIN_LEN = 1024;
const MIN_RSA_BITS = 2048;
const TOKEN_PARTS = 9;        // v2: midp:v2:<keyId>:<ref>:<mask>:<wrapped>:<iv>:<ct>:<tag>
const TOKEN_PARTS_V1 = 8;     // v1 兼容读取: midp:v1:<ref>:<mask>:<wrapped>:<iv>:<ct>:<tag>
const KEY_ID_LEN = 16;        // 公钥指纹：SPKI DER 的 SHA-256 前 16 个 hex 字符
const AAD_PREFIX_V2 = 'member_id|midp|v2|';   // + keyId + '|' + ref
const KEY_ID_RE = /^[0-9a-f]{16}$/;

class KeyConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'KeyConfigError';
    this.code = code || 'member_id_key_config';
  }
}

function b64Strict(raw, label) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, '');
  if (!s || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
    throw new KeyConfigError(label + ' 不是合法的 base64');
  }
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.toString('base64') !== s) {
    throw new KeyConfigError(label + ' 不是规范的 base64');
  }
  return buf;
}

function b64urlStrict(str, label) {
  if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) {
    throw new KeyConfigError((label || '字段') + ' 不是合法的 base64url');
  }
  const buf = Buffer.from(str, 'base64url');
  if (buf.toString('base64url') !== str) {
    throw new KeyConfigError((label || '字段') + ' 不是规范的 base64url');
  }
  return buf;
}

/** 解析并校验 RSA 公钥（SPKI base64 或 PEM）；只接受 RSA ≥ 2048 位。 */
function parsePublicKey(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let keyObj;
  try {
    if (s.includes('-----BEGIN')) {
      keyObj = crypto.createPublicKey(s.replace(/\\n/g, '\n'));
    } else {
      const der = b64Strict(s, 'MEMBER_VAULT_PUBLIC_KEY');
      keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    }
  } catch (e) {
    if (e instanceof KeyConfigError) throw e;
    throw new KeyConfigError('MEMBER_VAULT_PUBLIC_KEY 不是合法的 RSA 公钥：' + e.message);
  }
  if (keyObj.type !== 'public' || keyObj.asymmetricKeyType !== 'rsa') {
    throw new KeyConfigError('MEMBER_VAULT_PUBLIC_KEY 必须是 RSA 公钥');
  }
  const bits = keyObj.asymmetricKeyDetails && keyObj.asymmetricKeyDetails.modulusLength;
  if (!bits || bits < MIN_RSA_BITS) {
    throw new KeyConfigError('MEMBER_VAULT_PUBLIC_KEY 至少需要 ' + MIN_RSA_BITS + ' 位');
  }
  const der = keyObj.export({ type: 'spki', format: 'der' });
  const keyId = crypto.createHash('sha256').update(der).digest('hex').slice(0, KEY_ID_LEN);
  return { keyObj, raw: der.toString('base64'), bits, keyId };
}

function assertPlain(plain) {
  if (typeof plain !== 'string' || plain === '') throw new TypeError('会员号必须是非空字符串');
  if (plain.length > MAX_PLAIN_LEN) throw new RangeError('会员号超出长度上限 ' + MAX_PLAIN_LEN);
  return plain;
}

function createCodec(env) {
  const pepperRaw = String((env && env.MEMBER_ID_PEPPER) || '').trim();
  if (!pepperRaw) {
    throw new KeyConfigError(
      '未配置 MEMBER_ID_PEPPER（盲索引密钥）。该值一经上线不可更换，务必纳入密钥托管'
    );
  }
  const pepper = b64Strict(pepperRaw, 'MEMBER_ID_PEPPER');
  if (pepper.length < 32) throw new KeyConfigError('MEMBER_ID_PEPPER 至少 32 字节');

  let pub = null;
  if (env && env.MEMBER_VAULT_PUBLIC_KEY) {
    pub = parsePublicKey(env.MEMBER_VAULT_PUBLIC_KEY);
  }

  function setPublicKey(raw) {
    pub = parsePublicKey(raw);
    if (!pub) throw new KeyConfigError('MEMBER_VAULT_PUBLIC_KEY 不能为空');
    return pub.raw;
  }

  /** 清掉进程内公钥（忘记密码重置时用；之后 /api/scan 会拒绝写入直到重新设置）。 */
  function clearPublicKey() {
    pub = null;
  }

  function ref(plain) {
    const p = assertPlain(plain);
    return REF_PREFIX + crypto.createHmac('sha256', pepper).update(p, 'utf8').digest('hex').slice(0, REF_HEX_LEN);
  }

  function mask(plain) {
    const p = assertPlain(plain);
    const chars = Array.from(p);
    if (chars.length <= MASK_TAIL) return '****';
    return '****' + chars.slice(-MASK_TAIL).join('');
  }

  function isRef(value) {
    return typeof value === 'string'
      && value.startsWith(REF_PREFIX)
      && value.length === REF_PREFIX.length + REF_HEX_LEN
      && /^[0-9a-f]+$/.test(value.slice(REF_PREFIX.length));
  }

  function isSealed(value) {
    if (typeof value !== 'string' || value.length > 4096) return false;
    const parts = value.split(':');
    if (parts.length !== TOKEN_PARTS && parts.length !== TOKEN_PARTS_V1) return false;
    if (parts[0] !== CIPHER_PREFIX) return false;
    if (parts[1] !== CIPHER_VERSION && parts[1] !== LEGACY_CIPHER_VERSION) return false;
    try {
      parseToken(value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function parseToken(token) {
    if (typeof token !== 'string' || token.length > 4096) throw new KeyConfigError('密文格式不合法');
    const parts = token.split(':');
    if (parts[0] !== CIPHER_PREFIX) throw new KeyConfigError('密文格式不合法');
    const version = parts[1];
    let keyId = '';
    let offset = 2;
    if (version === CIPHER_VERSION) {
      if (parts.length !== TOKEN_PARTS) throw new KeyConfigError('密文格式不合法');
      keyId = parts[2];
      if (!KEY_ID_RE.test(keyId)) throw new KeyConfigError('密文 keyId 不合法');
      offset = 3;
    } else if (version === LEGACY_CIPHER_VERSION) {
      if (parts.length !== TOKEN_PARTS_V1) throw new KeyConfigError('密文格式不合法');
    } else {
      throw new KeyConfigError('密文版本不支持');
    }
    const [refStr, maskB64, wrappedB64, ivB64, ctB64, tagB64] = parts.slice(offset);
    if (!isRef(refStr)) throw new KeyConfigError('密文 ref 不合法');
    const maskBuf = b64urlStrict(maskB64, 'mask');
    if (maskBuf.length < 4 || maskBuf.length > 16) throw new KeyConfigError('密文 mask 长度不合法');
    const masked = maskBuf.toString('utf8');
    if (!/^\*{4}.{0,3}$/u.test(masked)) throw new KeyConfigError('密文 mask 内容不合法');
    const wrapped = b64urlStrict(wrappedB64, 'wrapped');
    if (wrapped.length < 256 || wrapped.length > 512 || wrapped.length % 128 !== 0) {
      throw new KeyConfigError('密文密钥包裹长度不合法');
    }
    const iv = b64urlStrict(ivB64, 'iv');
    if (iv.length !== 12) throw new KeyConfigError('密文 iv 长度不合法');
    const ct = b64urlStrict(ctB64, 'ciphertext');
    if (ct.length < 1 || ct.length > MAX_PLAIN_LEN * 4) throw new KeyConfigError('密文长度不合法');
    const tag = b64urlStrict(tagB64, 'tag');
    if (tag.length !== 16) throw new KeyConfigError('密文 tag 长度不合法');
    return {
      version: version === CIPHER_VERSION ? 2 : 1,
      keyId, ref: refStr, maskedId: masked,
      wrappedB64, ivB64, ctB64, tagB64
    };
  }

  /** 用管理员公钥加密会员号；服务端不保存私钥，无法解密。 */
  function seal(plain) {
    const p = assertPlain(plain);
    if (!pub) {
      const e = new Error('会员号加密公钥尚未初始化，服务端拒绝写入（不提供明文或旧密钥兜底）');
      e.code = 'VIP_VAULT_UNINITIALIZED';
      throw e;
    }
    const id = ref(p);
    const masked = mask(p);
    const keyId = pub.keyId;
    const dek = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(AAD_PREFIX_V2 + keyId + '|' + id, 'utf8'));
    const ct = Buffer.concat([cipher.update(p, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    let wrapped;
    try {
      wrapped = crypto.publicEncrypt(
        { key: pub.keyObj, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        dek
      );
    } finally {
      dek.fill(0);
    }
    const maskB64 = Buffer.from(masked, 'utf8').toString('base64url');
    return [
      CIPHER_PREFIX, CIPHER_VERSION, keyId, id, maskB64,
      wrapped.toString('base64url'), iv.toString('base64url'),
      ct.toString('base64url'), tag.toString('base64url')
    ].join(':');
  }

  /**
   * 读库行 → { id, enc, maskedId }：只解析密文结构并校验 ref/脱敏标签，
   * 不接触私钥、不解密。缺密文/格式非法/挂错 ref 都直接抛错，绝不降级。
   */
  function decodeRow(id, enc) {
    if (!isRef(id)) throw new Error('会员号行主键不是合法 ref：' + String(id == null ? '' : id).slice(0, 16));
    if (!enc || typeof enc !== 'string') {
      throw new Error('会员号行缺少密文（member_enc）：' + String(id).slice(0, 16));
    }
    const parsed = parseToken(enc);
    if (parsed.ref !== id) {
      throw new Error('会员号行的 ref 与密文不一致：' + String(id).slice(0, 16));
    }
    return { id, enc, maskedId: parsed.maskedId };
  }

  function describe() {
    return {
      scheme: 'midp', version: 2, cipher: 'AES-256-GCM', wrap: 'RSA-OAEP-SHA256',
      publicKeyConfigured: !!pub, publicKeyBits: pub ? pub.bits : 0,
      publicKeyId: pub ? pub.keyId : '', refLen: REF_HEX_LEN
    };
  }

  return {
    ref, mask, seal, decodeRow, isSealed, isRef, describe,
    setPublicKey,
    clearPublicKey,
    publicKey: () => (pub ? pub.raw : ''),
    publicKeyId: () => (pub ? pub.keyId : ''),
    hasPublicKey: () => !!pub
  };
}

/* ---------------- 默认实例（进程级配置） ---------------- */

let singleton = null;

function codec() {
  if (!singleton) {
    singleton = createCodec({ MEMBER_ID_PEPPER: process.env.MEMBER_ID_PEPPER });
    if (process.env.MEMBER_VAULT_PUBLIC_KEY) singleton.setPublicKey(process.env.MEMBER_VAULT_PUBLIC_KEY);
  }
  return singleton;
}

/** 校验并归一化公钥（SPKI base64），不改变当前实例；非法直接抛 KeyConfigError。 */
function normalizePublicKey(raw) {
  const p = parsePublicKey(raw);
  if (!p) throw new KeyConfigError('MEMBER_VAULT_PUBLIC_KEY 不能为空');
  return p.raw;
}

module.exports = {
  createCodec,
  KeyConfigError,
  normalizePublicKey,
  CIPHER_PREFIX,
  CIPHER_VERSION,
  LEGACY_CIPHER_VERSION,
  KEY_ID_LEN,
  MAX_PLAIN_LEN,
  MASK_TAIL,
  MIN_RSA_BITS,
  ref: (plain) => codec().ref(plain),
  mask: (plain) => codec().mask(plain),
  seal: (plain) => codec().seal(plain),
  decodeRow: (id, enc) => codec().decodeRow(id, enc),
  isSealed: (v) => codec().isSealed(v),
  isRef: (v) => codec().isRef(v),
  describe: () => codec().describe(),
  hasPublicKey: () => codec().hasPublicKey(),
  publicKey: () => codec().publicKey(),
  publicKeyId: () => codec().publicKeyId(),
  setPublicKey: (raw) => codec().setPublicKey(raw),
  clearPublicKey: () => codec().clearPublicKey(),
  reconfigure: () => { singleton = null; return codec(); }
};
