/* =========================================================================
 * 会员号加密密码 / 私钥备份 / 密文解密（仅浏览器端）
 * -------------------------------------------------------------------------
 * 三类密码学操作都在这里，服务端没有任何对应实现：
 *
 * 1) 密码包裹的私钥备份（v2：Argon2id + AES-256-GCM）
 *    - 密码只来自用户输入，仅存在于当前页面内存，绝不发送或落盘到服务器；
 *    - 每次加密生成随机 16 字节盐，Argon2id（64 MiB、3 轮、并行度 1）派生 32 字节密钥；
 *    - 明文中只放 RSA 私钥/公钥（PKCS8/SPKI base64）与协议校验串；
 *    - envelope 只含版本、KDF 公共参数、盐、随机 IV 与密文；可上传服务端做加密备份，
 *      任意浏览器输入正确密码都能解出私钥（服务端拿到备份也无法离线以外的方式解密）。
 *    - Argon2id 由同目录 vendor/argon2.umd.min.js（hash-wasm）提供，纯前端 WASM。
 *
 *    只接受当前 v2（Argon2id）信封；旧版 PBKDF2 信封一律按 INVALID_DATA 拒绝。
 *
 * 2) 会员号密文解密（midp:v2 令牌；兼容读取历史 midp:v1）
 *    - 用密码解锁出的 RSA 私钥解开令牌里被 RSA-OAEP-SHA256 包裹的 DEK；
 *    - DEK 以 AES-256-GCM 解出会员号，AAD 绑定 ref（v2 额外绑定公钥指纹 keyId）；
 *    - 标签/结构/脱敏标签任一不符即失败；
 *    - 密钥重置后，旧公钥指纹的 v2 密文（及解不开的 v1 密文）输出占位 STALE_PLACEHOLDER，
 *      不再阻塞整份 CSV；当前密钥指纹的 v2 密文损坏/被篡改仍整批失败；
 *    - 密码错误在解锁私钥信封时就失败（DECRYPT_FAILED），不会进入条目解密。
 * ========================================================================= */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.MemberVaultCrypto = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var VERSION = 2;
  var MAGIC = 'oe-member-key-vault-v2';
  var CHECK_TEXT = 'VAULT-CHECK-v2';
  var ALG = 'AES-256-GCM';
  var KDF = 'ARGON2ID';
  var ARGON2_MEMORY_KIB = 65536;   // 64 MiB
  var ARGON2_ITERATIONS = 3;
  var ARGON2_PARALLELISM = 1;
  var KEY_BYTES = 32;
  var SALT_BYTES = 16;
  var IV_BYTES = 12;
  var MAX_CT_CHARS = 32768;
  var MAX_KEY_B64 = 8192;
  var VAULT_AAD = 'oe-member-key-vault-v2';

  var TOKEN_AAD_V1 = 'member_id|midp|v1|';
  var TOKEN_AAD_V2 = 'member_id|midp|v2|';
  var TOKEN_PARTS_V1 = 8;
  var TOKEN_PARTS_V2 = 9;
  var TOKEN_KEY_ID_HEX = 16;
  /** 旧密钥纪元/无法解密的密文在导出 CSV 中的占位（不阻断整份导出）。 */
  var STALE_PLACEHOLDER = '[已失效]';

  function vaultError(code) {
    var e = new Error(code);
    e.code = code;
    return e;
  }

  function getCrypto() {
    var g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (!g) return null;
    var c = g.crypto;
    if (!c || !c.subtle) return null;
    return c;
  }

  /** Argon2id WASM：浏览器由 /vendor/argon2.umd.min.js 挂到 globalThis.hashwasm；Node 单测走 require。 */
  function getArgon2() {
    var g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (g && g.hashwasm && typeof g.hashwasm.argon2id === 'function') return g.hashwasm;
    if (typeof require === 'function') {
      try {
        var m = require('../vendor/argon2.umd.min.js');
        if (m && typeof m.argon2id === 'function') return m;
      } catch (e) { /* 浏览器无 require */ }
    }
    return null;
  }

  function isSupported() {
    var c = getCrypto();
    return !!(c && c.subtle && getArgon2()
      && typeof TextEncoder !== 'undefined' && typeof TextDecoder !== 'undefined');
  }

  function utf8Encode(s) { return new TextEncoder().encode(String(s)); }

  function utf8DecodeStrict(bytes) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
      throw vaultError('INVALID_DATA');
    }
  }

  function b64Encode(bytes) {
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      var sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
      bin += String.fromCharCode.apply(null, sub);
    }
    if (typeof btoa === 'function') return btoa(bin);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    throw vaultError('UNSUPPORTED');
  }

  var B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
  function b64DecodeStrict(str, label) {
    if (typeof str !== 'string' || !str || str.length % 4 !== 0 || !B64_RE.test(str)) {
      throw vaultError('INVALID_DATA');
    }
    var bytes;
    try {
      if (typeof atob === 'function') {
        var bin = atob(str);
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xff;
      } else if (typeof Buffer !== 'undefined') {
        bytes = new Uint8Array(Buffer.from(str, 'base64'));
      } else throw vaultError('UNSUPPORTED');
    } catch (e) {
      throw vaultError('INVALID_DATA');
    }
    // 重新编码必须还原：拒绝非规范 base64（多余填充位等）
    if (b64Encode(bytes) !== str) throw vaultError('INVALID_DATA');
    return bytes;
  }

  function b64urlEncode(bytes) {
    return b64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function b64urlDecodeStrict(str) {
    if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) {
      throw vaultError('INVALID_DATA');
    }
    var padded = str.replace(/-/g, '+').replace(/_/g, '/');
    while (padded.length % 4) padded += '=';
    var bytes;
    try {
      if (typeof atob === 'function') {
        var bin = atob(padded);
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xff;
      } else if (typeof Buffer !== 'undefined') {
        bytes = new Uint8Array(Buffer.from(padded, 'base64'));
      } else throw vaultError('UNSUPPORTED');
    } catch (e) {
      throw vaultError('INVALID_DATA');
    }
    if (b64urlEncode(bytes) !== str) throw vaultError('INVALID_DATA');
    return bytes;
  }

  function validateKeyB64(str) {
    return typeof str === 'string' && str.length > 0 && str.length <= MAX_KEY_B64
      && str.length % 4 === 0 && B64_RE.test(str);
  }

  function importAesKey(c, keyBytes) {
    return c.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
      .then(function (k) { keyBytes.fill(0); return k; }, function (e) { keyBytes.fill(0); throw e; });
  }

  /** Argon2id(密码, 随机盐) → AES-256-GCM 密钥。密码不做 trim/归一化。 */
  function deriveArgon2Key(c, password, salt) {
    var hw = getArgon2();
    if (!hw) return Promise.reject(vaultError('UNSUPPORTED'));
    var passBytes = utf8Encode(password);
    return hw.argon2id({
      password: passBytes,
      salt: salt,
      parallelism: ARGON2_PARALLELISM,
      iterations: ARGON2_ITERATIONS,
      memorySize: ARGON2_MEMORY_KIB,
      hashLength: KEY_BYTES,
      outputType: 'binary'
    }).then(function (hash) {
      passBytes.fill(0);
      var keyBytes = hash instanceof Uint8Array ? hash : new Uint8Array(hash);
      if (keyBytes.length !== KEY_BYTES) {
        keyBytes.fill(0);
        throw vaultError('UNSUPPORTED');
      }
      return importAesKey(c, keyBytes);
    }, function (e) {
      passBytes.fill(0);
      throw (e && e.code ? e : vaultError('UNSUPPORTED'));
    });
  }

  function validatePayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    if (payload.magic !== MAGIC) return false;
    if (payload.v !== VERSION) return false;
    if (payload.check !== CHECK_TEXT) return false;
    if (!validateKeyB64(payload.privateKey) || !validateKeyB64(payload.publicKey)) return false;
    if (payload.createdAt != null && !Number.isFinite(Number(payload.createdAt))) return false;
    return true;
  }

  /** 校验 v2（Argon2id）私钥备份信封；任何字段异常在 KDF 之前抛 INVALID_DATA。 */
  function validateEnvelope(env) {
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw vaultError('INVALID_DATA');
    if (env.v !== VERSION) throw vaultError('INVALID_DATA');
    if (env.alg !== ALG || env.kdf !== KDF) throw vaultError('INVALID_DATA');
    if (env.mem !== ARGON2_MEMORY_KIB || env.iter !== ARGON2_ITERATIONS || env.par !== ARGON2_PARALLELISM) {
      throw vaultError('INVALID_DATA');
    }
    if (typeof env.ct !== 'string' || !env.ct || env.ct.length > MAX_CT_CHARS) throw vaultError('INVALID_DATA');
    var salt = b64urlDecodeStrict(env.salt);
    var iv = b64urlDecodeStrict(env.iv);
    var ct = b64urlDecodeStrict(env.ct);
    if (salt.length !== SALT_BYTES) throw vaultError('INVALID_DATA');
    if (iv.length !== IV_BYTES) throw vaultError('INVALID_DATA');
    if (ct.length < 17) throw vaultError('INVALID_DATA');
    return { salt: salt, iv: iv, ct: ct };
  }

  /**
   * 用密码加密私钥，返回可序列化、可上传服务端做备份的 v2 envelope。
   * payload: { privateKey, publicKey, createdAt? }
   * envelope 不含密码、派生密钥或私钥明文。
   */
  function encrypt(password, payload) {
    if (typeof password !== 'string' || !password || !password.trim()) {
      return Promise.reject(vaultError('INVALID_PASSWORD'));
    }
    var c = getCrypto();
    if (!c) return Promise.reject(vaultError('UNSUPPORTED'));
    if (!getArgon2()) return Promise.reject(vaultError('UNSUPPORTED'));
    var data = {
      magic: MAGIC,
      v: VERSION,
      check: CHECK_TEXT,
      privateKey: payload && payload.privateKey,
      publicKey: payload && payload.publicKey,
      createdAt: payload && payload.createdAt != null ? Number(payload.createdAt) : Date.now()
    };
    if (!validatePayload(data)) return Promise.reject(vaultError('INVALID_DATA'));

    var plain = utf8Encode(JSON.stringify(data));
    var salt = c.getRandomValues(new Uint8Array(SALT_BYTES));
    var iv = c.getRandomValues(new Uint8Array(IV_BYTES));
    var aad = utf8Encode(VAULT_AAD);
    return deriveArgon2Key(c, password, salt).then(function (key) {
      return c.subtle.encrypt(
        { name: 'AES-GCM', iv: iv, additionalData: aad, tagLength: 128 },
        key,
        plain
      );
    }).then(function (ctBuf) {
      plain.fill(0);
      return {
        v: VERSION,
        alg: ALG,
        kdf: KDF,
        mem: ARGON2_MEMORY_KIB,
        iter: ARGON2_ITERATIONS,
        par: ARGON2_PARALLELISM,
        salt: b64urlEncode(salt),
        iv: b64urlEncode(iv),
        ct: b64urlEncode(new Uint8Array(ctBuf))
      };
    }, function (e) {
      plain.fill(0);
      throw e;
    });
  }

  function finishDecryptPayload(plainBuf, validator) {
    var plain = new Uint8Array(plainBuf);
    var text;
    try {
      text = utf8DecodeStrict(plain);
    } finally {
      plain.fill(0);
    }
    var payload;
    try { payload = JSON.parse(text); } catch (e) { throw vaultError('INVALID_DATA'); }
    if (!validator(payload)) throw vaultError('INVALID_DATA');
    return payload;
  }

  /**
   * 用密码解开私钥信封（仅当前 v2：Argon2id + AES-256-GCM）。
   * 信封结构/版本/参数非法 → INVALID_DATA（KDF 之前拒绝；旧 v1 信封同样按此拒绝）；
   * 密码错误或密文/盐/IV/标签被改 → DECRYPT_FAILED；
   * 认证通过但载荷校验不符 → INVALID_DATA。
   */
  function decrypt(envelope, password) {
    if (typeof password !== 'string' || !password) {
      return Promise.reject(vaultError('INVALID_PASSWORD'));
    }
    var c = getCrypto();
    if (!c) return Promise.reject(vaultError('UNSUPPORTED'));
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      return Promise.reject(vaultError('INVALID_DATA'));
    }
    var parsed;
    try {
      parsed = validateEnvelope(envelope);
    } catch (e) {
      return Promise.reject(e);
    }
    var aad = utf8Encode(VAULT_AAD);
    return deriveArgon2Key(c, password, parsed.salt).then(function (key) {
      return c.subtle.decrypt(
        { name: 'AES-GCM', iv: parsed.iv, additionalData: aad, tagLength: 128 },
        key,
        parsed.ct
      );
    }).then(function (plainBuf) {
      return finishDecryptPayload(plainBuf, validatePayload);
    }, function (e) {
      if (e && (e.code === 'INVALID_DATA' || e.code === 'UNSUPPORTED')) throw e;
      throw vaultError('DECRYPT_FAILED');
    });
  }

  /* ---------------- 会员号密文令牌解密（midp:v2；兼容读取 v1） ---------------- */

  function maskOf(plain) {
    var chars = Array.from(plain);
    if (chars.length <= 3) return '****';
    return '****' + chars.slice(-3).join('');
  }

  /**
   * 公钥指纹：SPKI DER 的 SHA-256 前 16 个 hex 字符（与 lib/member-id.js 同一算法）。
   * 令牌里的 keyId 与它比对，用于识别「旧密钥纪元」的密文。
   */
  function keyIdFromPublicKey(publicKeyB64) {
    if (!validateKeyB64(publicKeyB64)) return Promise.reject(vaultError('INVALID_DATA'));
    var c = getCrypto();
    if (!c) return Promise.reject(vaultError('UNSUPPORTED'));
    var der;
    try { der = b64DecodeStrict(publicKeyB64); } catch (e) { return Promise.reject(e); }
    return c.subtle.digest('SHA-256', der).then(function (buf) {
      var bytes = new Uint8Array(buf);
      var hex = '';
      for (var i = 0; i < TOKEN_KEY_ID_HEX / 2; i++) hex += ('0' + bytes[i].toString(16)).slice(-2);
      return hex;
    }, function () {
      throw vaultError('INVALID_DATA');
    });
  }

  /**
   * 解析 midp 令牌。
   *   v2: midp:v2:<keyId>:<ref>:<mask>:<wrappedDEK>:<iv>:<ct>:<tag>（9 段）
   *   v1: midp:v1:<ref>:<mask>:<wrappedDEK>:<iv>:<ct>:<tag>（8 段，历史密文，无 keyId）
   * 返回 { version, keyId, ref, mask, wrapped, iv, ct, tag }。
   */
  function parseMemberToken(token) {
    if (typeof token !== 'string' || !token || token.length > 4096) throw vaultError('INVALID_DATA');
    var parts = token.split(':');
    if (parts[0] !== 'midp') throw vaultError('INVALID_DATA');
    var version = parts[1];
    var keyId = '';
    var off = 2;
    if (version === 'v2') {
      if (parts.length !== TOKEN_PARTS_V2) throw vaultError('INVALID_DATA');
      keyId = parts[2];
      if (!/^[0-9a-f]{16}$/.test(keyId)) throw vaultError('INVALID_DATA');
      off = 3;
    } else if (version === 'v1') {
      if (parts.length !== TOKEN_PARTS_V1) throw vaultError('INVALID_DATA');
    } else {
      throw vaultError('INVALID_DATA');
    }
    var ref = parts[off];
    var maskB64 = parts[off + 1];
    var wrappedB64 = parts[off + 2];
    var ivB64 = parts[off + 3];
    var ctB64 = parts[off + 4];
    var tagB64 = parts[off + 5];
    if (!/^m_[0-9a-f]{32}$/.test(ref)) throw vaultError('INVALID_DATA');
    var mask = utf8DecodeStrict(b64urlDecodeStrict(maskB64));
    if (!/^\*{4}.{0,3}$/u.test(mask)) throw vaultError('INVALID_DATA');
    var wrapped = b64urlDecodeStrict(wrappedB64);
    if (wrapped.length < 256 || wrapped.length > 512 || wrapped.length % 128 !== 0) {
      throw vaultError('INVALID_DATA');
    }
    var iv = b64urlDecodeStrict(ivB64);
    if (iv.length !== 12) throw vaultError('INVALID_DATA');
    var ct = b64urlDecodeStrict(ctB64);
    if (ct.length < 1 || ct.length > 4096) throw vaultError('INVALID_DATA');
    var tag = b64urlDecodeStrict(tagB64);
    if (tag.length !== 16) throw vaultError('INVALID_DATA');
    return {
      version: version === 'v2' ? 2 : 1,
      keyId: keyId, ref: ref, mask: mask,
      wrapped: wrapped, iv: iv, ct: ct, tag: tag
    };
  }

  /** 解出一条令牌；任何密码学/标签/脱敏校验失败都 reject。 */
  function decryptOneToken(c, privateKey, tok) {
    return c.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, tok.wrapped).then(function (dekBuf) {
      var dek = new Uint8Array(dekBuf);
      if (dek.length !== 32) { dek.fill(0); throw vaultError('ITEM_DECRYPT_FAILED'); }
      return c.subtle.importKey('raw', dek, 'AES-GCM', false, ['decrypt']).then(function (aesKey) {
        dek.fill(0);
        var ctTag = new Uint8Array(tok.ct.length + tok.tag.length);
        ctTag.set(tok.ct, 0);
        ctTag.set(tok.tag, tok.ct.length);
        var aad = tok.version === 2
          ? TOKEN_AAD_V2 + tok.keyId + '|' + tok.ref
          : TOKEN_AAD_V1 + tok.ref;
        return c.subtle.decrypt(
          {
            name: 'AES-GCM', iv: tok.iv,
            additionalData: utf8Encode(aad), tagLength: 128
          },
          aesKey,
          ctTag
        );
      }, function (e) { dek.fill(0); throw e; });
    }).then(function (plainBuf) {
      var plainBytes = new Uint8Array(plainBuf);
      var plain;
      try { plain = utf8DecodeStrict(plainBytes); } finally { plainBytes.fill(0); }
      if (!plain || plain.length > 1024 || maskOf(plain) !== tok.mask) {
        throw vaultError('ITEM_DECRYPT_FAILED');
      }
      return plain;
    });
  }

  /**
   * 用解锁出的 RSA 私钥（PKCS8 base64）逐条解密 midp 令牌。
   * tokens 中允许空字符串（历史行无密文），原样返回空字符串。
   * opts（可选）：{ publicKey } 或 { keyId } —— 当前密钥的公钥指纹。
   *   - v2 令牌 keyId 与当前指纹不符 → 旧密钥纪元密文，输出 STALE_PLACEHOLDER（不再整批失败）；
   *   - v2 令牌指纹匹配（或未提供指纹）但解密/标签失败 → 整批 ITEM_DECRYPT_FAILED（保留篡改检测）；
   *   - v1 令牌无指纹：解不开按旧纪元输出 STALE_PLACEHOLDER（新数据全部为 v2）。
   */
  function decryptMemberTokens(privateKeyB64, tokens, opts) {
    if (!Array.isArray(tokens)) return Promise.reject(vaultError('INVALID_DATA'));
    if (!validateKeyB64(privateKeyB64)) return Promise.reject(vaultError('INVALID_DATA'));
    var c = getCrypto();
    if (!c) return Promise.reject(vaultError('UNSUPPORTED'));
    var parsed = [];
    try {
      for (var i = 0; i < tokens.length; i++) {
        var t = tokens[i];
        if (t === '') { parsed.push(null); continue; }
        parsed.push(parseMemberToken(t));
      }
    } catch (e) {
      return Promise.reject(vaultError('INVALID_DATA'));
    }
    var privDer = b64DecodeStrict(privateKeyB64);
    var keyIdPromise;
    if (opts && typeof opts.keyId === 'string' && opts.keyId) {
      if (!/^[0-9a-f]{16}$/.test(opts.keyId)) return Promise.reject(vaultError('INVALID_DATA'));
      keyIdPromise = Promise.resolve(opts.keyId);
    } else if (opts && typeof opts.publicKey === 'string' && opts.publicKey) {
      keyIdPromise = keyIdFromPublicKey(opts.publicKey);
    } else {
      keyIdPromise = Promise.resolve('');
    }
    return Promise.all([
      c.subtle.importKey(
        'pkcs8', privDer, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']
      ),
      keyIdPromise
    ]).then(function (arr) {
      var privateKey = arr[0];
      var currentKeyId = arr[1] || '';
      var out = [];
      var chain = Promise.resolve();
      parsed.forEach(function (tok) {
        chain = chain.then(function () {
          if (!tok) { out.push(''); return; }
          if (tok.version === 2 && currentKeyId && tok.keyId !== currentKeyId) {
            out.push(STALE_PLACEHOLDER);
            return;
          }
          return decryptOneToken(c, privateKey, tok).then(function (plain) {
            out.push(plain);
          }, function () {
            if (tok.version === 1) { out.push(STALE_PLACEHOLDER); return; }
            throw vaultError('ITEM_DECRYPT_FAILED');
          });
        });
      });
      return chain.then(function () { return out; });
    }, function (e) {
      if (e && (e.code === 'INVALID_DATA' || e.code === 'UNSUPPORTED')) throw e;
      throw vaultError('INVALID_DATA');
    });
  }

  return {
    VERSION: VERSION,
    MAGIC: MAGIC,
    CHECK_TEXT: CHECK_TEXT,
    ALG: ALG,
    KDF: KDF,
    ARGON2_MEMORY_KIB: ARGON2_MEMORY_KIB,
    ARGON2_ITERATIONS: ARGON2_ITERATIONS,
    ARGON2_PARALLELISM: ARGON2_PARALLELISM,
    isSupported: isSupported,
    validatePayload: validatePayload,
    validateEnvelope: validateEnvelope,
    encrypt: encrypt,
    decrypt: decrypt,
    STALE_PLACEHOLDER: STALE_PLACEHOLDER,
    keyIdFromPublicKey: keyIdFromPublicKey,
    parseMemberToken: parseMemberToken,
    decryptMemberTokens: decryptMemberTokens
  };
});
