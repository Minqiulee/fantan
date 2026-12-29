# 会员号加密（`midp:v1` 公钥混合加密）实现说明

> 适用代码：`lib/member-id.js`、`server.js`、`db.js`、`public/shared/member-vault-crypto.js`、`public/admin/app.js`。
> 核心约束：**服务端只持有公钥、盲索引 pepper 与密码加密后的私钥备份密文，没有任何绕过密码的解密能力；**
> 会员号密文只能由管理员在任意浏览器输入正确的「会员号加密密码」、解锁私钥备份后本地解密。
> 不存在硬编码密钥、后门密钥、服务端私钥、服务端解密接口或命令行解密工具。
> 忘记密码时可显式**重置密钥**（删除旧公钥与备份，放弃旧密文）；旧密文永久不可解，导出时显示 `[已失效]`。

## 1. 密钥从哪里来、怎么派生

| 材料 | 来源 | 存在哪里 | 用途 |
|---|---|---|---|
| 会员号原文 | 玩家二维码 / 扫码输入 | 只在 `/api/scan` 请求内存中短暂出现，不落库、不写日志 | 计算 `ref`、`mask`、生成密文 |
| `MEMBER_ID_PEPPER` | 运维用 `npm run member-keygen` 生成（≥32 字节规范 base64，首次上线固定） | 服务端环境变量 | `ref = 'm_' + HMAC-SHA256(pepper, 会员号).hex 前 32 位`；确定性盲索引，不可逆 |
| RSA 公钥 | 管理员在管理界面首次设置密码时，由浏览器 `crypto.subtle.generateKey` 本地生成 RSA-OAEP 2048（SPKI base64） | 上传到服务端：`app_config.member_vault_public_key`；也可由环境变量 `MEMBER_VAULT_PUBLIC_KEY` 预置（与库中不一致会拒绝启动） | 包裹每条密文的随机 DEK |
| 公钥指纹 `keyId` | 公钥 SPKI DER 的 SHA-256 前 16 个 hex 字符（服务端与浏览器各自从公钥计算，同一算法） | 写进每条 `midp:v2` 令牌第 3 段（非机密） | 区分「密钥纪元」：导出解密时识别旧密钥密文 |
| RSA 私钥 | 与公钥同一次在浏览器本地生成（PKCS#8 base64） | **明文只在浏览器内存**；用密码经 Argon2id 加密成「私钥备份」信封上传服务端（`app_config.member_vault_key_backup`），并在本机 localStorage 缓存一份（`oe_member_key_vault_v2`，可选加速，不是唯一来源） | 解开令牌里的 DEK |
| 会员号加密密码 | 管理员在页面输入 | 只存在于页面内存；不落盘、不上送、不写日志 | Argon2id（64 MiB、3 轮、并行度 1、随机 16B 盐）派生 256 位密钥，解/包私钥备份 |
| 每条密文的 DEK | 服务端 `seal()` 每次随机生成 32 字节 | 只以 RSA-OAEP 包裹形式出现在令牌里；明文短暂在内存并清零 | AES-256-GCM 加密该条会员号 |

### 1.1 令牌格式 `midp:v2`（兼容读取历史 `midp:v1`）

```
midp:v2:<keyId>:<ref>:<maskB64url>:<wrappedDEK>:<iv>:<ct>:<tag>
```

共 9 段（`:` 分隔，总长 ≤ 4096）：

| 段 | 内容 | 说明 |
|---|---|---|
| 1 | `midp` | 前缀 |
| 2 | `v2` | 版本（当前写入版本；`v1` 仅兼容读取） |
| 3 | `<keyId>` | 公钥指纹：SPKI DER 的 SHA-256 前 16 个 hex 字符（16 位小写 hex） |
| 4 | `m_<32 hex>` | 盲索引 ref，与数据库主键一致 |
| 5 | base64url(mask) | 脱敏标签，如 `****123`（≤3 位的会员号全遮为 `****`）；读库时无需解密即可展示 |
| 6 | base64url(wrappedDEK) | RSA-OAEP-SHA256 公钥包裹的 32 字节 DEK（RSA-2048 为 256 字节，长度须为 128 的倍数且在 256..512 之间） |
| 7 | base64url(iv) | 12 字节随机 IV |
| 8 | base64url(ct) | AES-256-GCM 密文（UTF-8 明文，1..4096 字节） |
| 9 | base64url(tag) | 16 字节 GCM 认证标签 |

- AES-256-GCM 的 AAD：v2 为 `member_id|midp|v2|<keyId>|<ref>`（密文挪到别的 ref 或改 keyId 都会认证失败）；历史 v1 为 `member_id|midp|v1|<ref>`。
- 每次 `seal()` 都生成新的 DEK 与 IV，同一会员号两次加密结果不同。
- **v1 兼容读取**：历史八段令牌 `midp:v1:<ref>:<mask>:<wrappedDEK>:<iv>:<ct>:<tag>` 仍被 `decodeRow/isSealed` 接受（读库、导出校验不报错）；浏览器端用同一把私钥仍可解出，解不开则按旧纪元处理（输出 `[已失效]` 占位，不阻断整份导出）。
- 服务端 `lib/member-id.js` 只提供：`ref / mask / seal / decodeRow / isSealed / isRef / describe / setPublicKey / clearPublicKey / publicKey / publicKeyId / hasPublicKey / normalizePublicKey`。**不导出 `open`、`decrypt`、`privateKey`**。
- `decodeRow(id, enc)` 只做结构校验：`id` 必须是合法 ref、`enc` 必须存在且是合法 `midp:v1/v2` 令牌、令牌里的 `ref` 必须等于 `id`；返回 `{ id, enc, maskedId }`，不会返回明文。
- 读取路径不做任何降级：缺密文（`NULL`/空/非字符串）或结构非法直接抛错。

### 1.2 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `MEMBER_ID_PEPPER` | 是 | 盲索引密钥，规范 base64，≥32 字节；上线后不可更换 |
| `MEMBER_VAULT_PUBLIC_KEY` | 否 | RSA 公钥（SPKI base64 或 PEM，≥2048 位）。不配也能启动，但 `/api/scan` 返回 503，直到管理员在页面设置密码并上传公钥与备份 |
| `MEMBER_ID_KEY_*` / `MEMBER_ID_DEK_*` / `MEMBER_ID_KEY_VERSION` | — | **已废弃并被忽略**。代码不再读取；即使环境里存在旧值，服务端也不会用它们加密或解密 |

## 2. 服务端做了什么

1. **启动/同步公钥**：`loadMemberVaultPublicKey()` 读取 `app_config.member_vault_public_key`。若环境变量也有公钥且与库中不一致，拒绝启动（防止不同公钥混用导致历史密文永久打不开）。仅环境变量有公钥时把它写入 `app_config`（只存公钥）。`/api/scan` 与 `PUT /api/member-vault/key` 每次都会以库为准同步进程内公钥（`syncMemberVaultPublicKey()`）：任何实例重置密钥后，其他实例下一次扫码即停用旧公钥，不需要重启。
2. **扫码登记** `/api/scan`：
   - 先检查公钥，未初始化返回 `503 { code:'member_vault_not_initialized' }`；
   - `ref = memberId.ref(content)`、`enc = memberId.seal(content)`、`maskedId = memberId.mask(content)`；
   - 只把 `id=ref` 与 `member_enc=enc` 写库；接口返回 `pid=ref` 与 `maskedId`，不返回明文。
3. **读库**：`rowToSession()` 用 `decodeRow()` 解析 `ref` 与脱敏标签；缺密文/坏密文使请求失败（500），不会把 ref 当明文用。
4. **公钥与私钥备份接口**（仅管理员）：
   - `GET /api/member-vault/status` → `{ ok, initialized, backupAvailable, publicKeyBits, scheme:'midp', version:1, backupKdf:'ARGON2ID', backupParams:{ mem:65536, iter:3, par:1 } }`；
   - `GET /api/member-vault/key-backup` → `{ ok, initialized, publicKey, backup|null }`。`backup` 是密码包裹的私钥密文信封，不含明文私钥；
   - `POST /api/member-vault/reset`，请求体只接受 `{ token, confirm }`（**仅管理员**）：
     - `confirm` 必须等于固定短语 `RESET`，否则 `400 confirm_required`；多余字段 `400 forbidden_field`；
     - 环境变量 `MEMBER_VAULT_PUBLIC_KEY` 存在时 `409 env_public_key_configured`（重启会被重新写回库，要求先移除部署配置并重启后再重置）；
     - 删除 `app_config.member_vault_public_key` 与 `app_config.member_vault_key_backup`，清空本实例内存公钥；返回 `{ ok:true, reset:true, hadPublicKey, hadBackup }`；写审计 `member_vault_reset`（只记是否曾存在公钥/备份，不含密钥材料）；
     - 重置后 `/api/scan` 返回 503，直到管理员重新走首次设置上传新公钥与新备份；旧密文保留在库中但新私钥解不开（导出显示 `[已失效]`）。
   - `PUT /api/member-vault/key`，请求体只接受 `{ token, publicKey, backup? }`：
     - 出现任何额外字段 → `400 forbidden_field`（明确不接收密码/私钥等明文字段）；
     - 公钥非法/非 RSA/不足 2048 位/误传私钥 → `400 invalid_public_key`；
     - `backup` 结构非法（版本/KDF 参数/编码/长度不符，或多出 `privateKey`/`password` 等字段）→ `400 invalid_backup`；
     - 与环境变量公钥或库中已存公钥不同 → `409 public_key_mismatch`（公钥一经登记不可替换，避免历史密文永久失效）；
     - 相同公钥重复上传幂等成功；若带 `backup` 则同时写入 `app_config.member_vault_key_backup`；写审计动作 `member_vault_key` / `member_vault_key_with_backup`（只记对象与是否含备份，不含密钥材料）。
   - `PUT /api/member-vault/key-backup`，请求体只接受 `{ token, backup }`：
     - 私钥备份的单独更新入口（改密重包同一把私钥、旧部署补传备份）；要求服务端已有公钥，否则 `409 member_vault_not_initialized`；
     - 同样严格校验信封字段、KDF 参数与编码，拒绝任何敏感明文字段；写审计 `member_vault_backup`。
5. **对账导出** `GET /api/archive/export.csv`：
   - 第 5 列列名为 `会员号密文`，输出 `member_enc` 原样令牌；
   - 导出前逐行 `decodeRow()` 校验，任何一行密文结构错误 → 整份 `500 member_cipher_invalid`，不输出半份或坏令牌；
   - 历史行无密文时该列留空（不伪造、不回填）；
   - 服务端在导出链路中**不做任何解密**；审计 `export_archive` 只记口径、日期、场次、行数。

## 3. 服务端可见 / 不可见

服务端（含数据库、备份、日志、审计）可见：

- 盲索引 `ref`、脱敏标签（末 3 位）、`midp:v1` 令牌全文（含 wrappedDEK、IV、密文、标签）、RSA 公钥、`MEMBER_ID_PEPPER`；
- 密码包裹的私钥备份密文（`{v:2, alg, kdf:'ARGON2ID', mem:65536, iter:3, par:1, salt, iv, ct}`）及其公共 KDF 参数；
- 审计元数据（谁在何时导出、导出了哪些场次与行数）；
- 扫码请求处理期间内存中的会员号明文（业务必需，不写入响应/库/日志）。

服务端与数据库**不可见**：密码、Argon2id 派生密钥、RSA 私钥明文、明文会员号（落库后）。即使拿到全部数据库 + 环境变量，也**没有直接解密接口或能力**；但可用库中的私钥备份密文 + 盐对密码做**离线字典攻击**，安全性取决于密码强度与 Argon2id 成本（64 MiB、3 轮）。

## 4. 失败与边界

- 未配置公钥：扫码 503，拒绝写入（不做明文/旧密钥兜底）。
- 密文缺失、格式非法、ref 与密文不一致：读库 500 / 导出 500 `member_cipher_invalid`。
- 管理员输错密码：在私钥备份信封层就 `DECRYPT_FAILED`，不会进入令牌解密，不会下载任何文件。
- 私钥解不开令牌（密文损坏、被篡改、脱敏标签不符、用错私钥）：`ITEM_DECRYPT_FAILED`，整份导出取消。
- 任何浏览器输入正确密码都能从服务端取回备份并解密（无需原浏览器）；若某浏览器本机缓存的是旧密码，导出时仍以服务端最新备份为准，旧密码会失败、新密码可成功。
- 忘记密码：**旧数据不可恢复**。服务端没有可恢复的明文私钥；只能显式重置密钥（`POST /api/member-vault/reset` 或管理界面「忘记密码？重置密钥」输入 `RESET`），删除旧公钥与备份并重新生成密钥对。旧密文永久不可解，但不再阻断导出：与当前公钥指纹不匹配的 v2 密文 / 解不开的 v1 密文在「会员号」列显示 `[已失效]`；新扫码数据用新公钥加密、新密码可解。
- 数据库泄露：备份密文可被离线猜密码（Argon2id 抗暴力但非不可破解），请使用强密码并与登录密码区分。

## 5. 测试覆盖

- `test/member-crypto.test.mjs`：算法层（无 `open/decrypt` 导出、旧 env 被忽略、篡改必失败、只接受 RSA≥2048、v2 九段带 keyId、v1 兼容读取、`clearPublicKey`）与真实服务 + Postgres 集成（库内/接口/CSV 无明文、CSV 只含密文且私钥可还原、私钥备份上传/读取/严格校验、跨浏览器仅凭密码解出私钥并还原密文、改密覆盖备份且旧密码失效、无公钥冷启动 503、上传公钥与备份后可扫码、缺密文与坏密文拒绝、reset 接口全路径与重置后重新设置新密钥）。
- `test/member-password-crypto.test.mjs`：Argon2id 私钥备份信封加解密（参数/随机盐/IV、篡改失败、载荷校验）、旧版 v1 信封按 INVALID_DATA 拒绝（不保留兼容层）、`midp:v2` 令牌解析/解密（keyId 指纹校验、空令牌保留）、旧密钥纪元/旧 v1 密文输出 `[已失效]` 占位、当前密钥密文篡改仍整批失败。
- `test/multi-instance.test.mjs`：A 上传公钥 → B 扫码可用；A 重置后 B 立刻 503；重新上传新公钥后 B 恢复且密文指纹更新。
- `test/archive.test.mjs`：CSV 列头契约、`会员号密文` 列可用测试私钥还原、正文无明文。
