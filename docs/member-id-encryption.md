# 会员号加密（`midp:v1` 公钥混合加密）实现说明

> 适用代码：`lib/member-id.js`、`server.js`、`db.js`、`public/shared/member-vault-crypto.js`、`public/admin/app.js`。
> 核心约束：**服务端只持有公钥与盲索引 pepper，没有任何解密能力；**
> 会员号密文只能由管理员在浏览器里输入正确的「会员号加密密码」、解锁本机私钥后解密。
> 不存在硬编码密钥、后门密钥、服务端私钥、服务端解密接口或命令行解密工具。

## 1. 密钥从哪里来、怎么派生

| 材料 | 来源 | 存在哪里 | 用途 |
|---|---|---|---|
| 会员号原文 | 玩家二维码 / 扫码输入 | 只在 `/api/scan` 请求内存中短暂出现，不落库、不写日志 | 计算 `ref`、`mask`、生成密文 |
| `MEMBER_ID_PEPPER` | 运维用 `npm run member-keygen` 生成（≥32 字节规范 base64，首次上线固定） | 服务端环境变量 | `ref = 'm_' + HMAC-SHA256(pepper, 会员号).hex 前 32 位`；确定性盲索引，不可逆 |
| RSA 公钥 | 管理员在管理界面首次设置密码时，由浏览器 `crypto.subtle.generateKey` 本地生成 RSA-OAEP 2048（SPKI base64） | 上传到服务端：`app_config.member_vault_public_key`；也可由环境变量 `MEMBER_VAULT_PUBLIC_KEY` 预置（与库中不一致会拒绝启动） | 包裹每条密文的随机 DEK |
| RSA 私钥 | 与公钥同一次在浏览器本地生成（PKCS#8 base64） | **只存管理员浏览器**：用密码派生密钥加密后的口令信封（见 `docs/member-password-encryption.md`），绝不发送到服务端 | 解开令牌里的 DEK |
| 会员号加密密码 | 管理员在页面输入 | 只存在于页面内存；不落盘、不发请求、不写日志 | PBKDF2-SHA256（600000 次，随机 16B 盐）派生 AES-256-GCM 密钥，加解密本机私钥信封 |
| 每条密文的 DEK | 服务端 `seal()` 每次随机生成 32 字节 | 只以 RSA-OAEP 包裹形式出现在令牌里；明文短暂在内存并清零 | AES-256-GCM 加密该条会员号 |

### 1.1 令牌格式 `midp:v1`

```
midp:v1:<ref>:<maskB64url>:<wrappedDEK>:<iv>:<ct>:<tag>
```

共 8 段（`:` 分隔，总长 ≤ 4096）：

| 段 | 内容 | 说明 |
|---|---|---|
| 1 | `midp` | 前缀 |
| 2 | `v1` | 版本 |
| 3 | `m_<32 hex>` | 盲索引 ref，与数据库主键一致 |
| 4 | base64url(mask) | 脱敏标签，如 `****123`（≤3 位的会员号全遮为 `****`）；读库时无需解密即可展示 |
| 5 | base64url(wrappedDEK) | RSA-OAEP-SHA256 公钥包裹的 32 字节 DEK（RSA-2048 为 256 字节，长度须为 128 的倍数且在 256..512 之间） |
| 6 | base64url(iv) | 12 字节随机 IV |
| 7 | base64url(ct) | AES-256-GCM 密文（UTF-8 明文，1..4096 字节） |
| 8 | base64url(tag) | 16 字节 GCM 认证标签 |

- AES-256-GCM 的 AAD 固定为 `member_id|midp|v1|<ref>`：密文挪到别的 ref 上会认证失败。
- 每次 `seal()` 都生成新的 DEK 与 IV，同一会员号两次加密结果不同。
- 服务端 `lib/member-id.js` 只提供：`ref / mask / seal / decodeRow / isSealed / isRef / describe / setPublicKey / publicKey / hasPublicKey / normalizePublicKey`。**不导出 `open`、`decrypt`、`privateKey`**。
- `decodeRow(id, enc)` 只做结构校验：`id` 必须是合法 ref、`enc` 必须存在且是合法 `midp:v1` 令牌、令牌里的 `ref` 必须等于 `id`；返回 `{ id, enc, maskedId }`，不会返回明文。
- 读取路径不做任何降级：缺密文（`NULL`/空/非字符串）或结构非法直接抛错。

### 1.2 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `MEMBER_ID_PEPPER` | 是 | 盲索引密钥，规范 base64，≥32 字节；上线后不可更换 |
| `MEMBER_VAULT_PUBLIC_KEY` | 否 | RSA 公钥（SPKI base64 或 PEM，≥2048 位）。不配也能启动，但 `/api/scan` 返回 503，直到管理员在页面设置密码并上传公钥 |
| `MEMBER_ID_KEY_*` / `MEMBER_ID_DEK_*` / `MEMBER_ID_KEY_VERSION` | — | **已废弃并被忽略**。代码不再读取；即使环境里存在旧值，服务端也不会用它们加密或解密 |

## 2. 服务端做了什么

1. **启动/懒加载公钥**：`loadMemberVaultPublicKey()` 读取 `app_config.member_vault_public_key`。若环境变量也有公钥且与库中不一致，拒绝启动（防止不同公钥混用导致历史密文永久打不开）。仅环境变量有公钥时把它写入 `app_config`（只存公钥）。`/api/scan` 在没有公钥时会再懒加载一次，适配多实例/运行期上传。
2. **扫码登记** `/api/scan`：
   - 先检查公钥，未初始化返回 `503 { code:'member_vault_not_initialized' }`；
   - `ref = memberId.ref(content)`、`enc = memberId.seal(content)`、`maskedId = memberId.mask(content)`；
   - 只把 `id=ref` 与 `member_enc=enc` 写库；接口返回 `pid=ref` 与 `maskedId`，不返回明文。
3. **读库**：`rowToSession()` 用 `decodeRow()` 解析 `ref` 与脱敏标签；缺密文/坏密文使请求失败（500），不会把 ref 当明文用。
4. **公钥登记接口**（仅管理员）：
   - `GET /api/member-vault/status` → `{ ok, initialized, publicKeyBits, scheme:'midp', version:1 }`；
   - `PUT /api/member-vault/key`，请求体只接受 `{ token, publicKey }`：
     - 出现匹配 `/pass|secret|private|key|kek|dek|verif/i` 的额外字段 → `400 forbidden_field`（明确不接收密码/私钥）；
     - 公钥非法/非 RSA/不足 2048 位/误传私钥 → `400 invalid_public_key`；
     - 与环境变量公钥或库中已存公钥不同 → `409 public_key_mismatch`（公钥一经登记不可替换，避免历史密文永久失效）；
     - 相同公钥重复上传幂等成功；写入后记录审计动作 `member_vault_key`（只记对象 `public_key`，不含密钥材料）。
5. **对账导出** `GET /api/archive/export.csv`：
   - 第 5 列列名为 `会员号密文`，输出 `member_enc` 原样令牌；
   - 导出前逐行 `decodeRow()` 校验，任何一行密文结构错误 → 整份 `500 member_cipher_invalid`，不输出半份或坏令牌；
   - 历史行无密文时该列留空（不伪造、不回填）；
   - 服务端在导出链路中**不做任何解密**；审计 `export_archive` 只记口径、日期、场次、行数。

## 3. 服务端可见 / 不可见

服务端（含数据库、备份、日志、审计）可见：

- 盲索引 `ref`、脱敏标签（末 3 位）、`midp:v1` 令牌全文（含 wrappedDEK、IV、密文、标签）、RSA 公钥、`MEMBER_ID_PEPPER`；
- 审计元数据（谁在何时导出、导出了哪些场次与行数）；
- 扫码请求处理期间内存中的会员号明文（业务必需，不写入响应/库/日志）。

服务端与数据库**不可见**：密码、密码派生密钥、RSA 私钥、明文会员号（落库后）、浏览器 localStorage 中的私钥信封。即使拿到全部数据库 + 环境变量，也无法解密任何 `midp:v1` 令牌。

## 4. 失败与边界

- 未配置公钥：扫码 503，拒绝写入（不做明文/旧密钥兜底）。
- 密文缺失、格式非法、ref 与密文不一致：读库 500 / 导出 500 `member_cipher_invalid`。
- 管理员浏览器输错密码：在本机私钥信封层就 `DECRYPT_FAILED`，不会进入令牌解密，不会下载任何文件。
- 浏览器私钥解不开令牌（密文损坏、被篡改、脱敏标签不符、用错私钥）：`ITEM_DECRYPT_FAILED`，整份导出取消。
- 忘记密码 / 清理了浏览器 localStorage：**数据不可恢复**。服务端没有私钥，也没有任何重置或恢复通道；换浏览器/换设备需要原密码信封，或只能重建密钥并放弃旧密文。
- 拿到浏览器 localStorage 副本的人可离线猜密码（口令加密固有性质），安全性取决于密码强度与 PBKDF2 600000 次成本。

## 5. 测试覆盖

- `test/member-crypto.test.mjs`：算法层（无 `open/decrypt` 导出、旧 env 被忽略、篡改必失败、只接受 RSA≥2048）与真实服务 + Postgres 集成（库内/接口/CSV 无明文、CSV 只含密文且私钥可还原、公钥接口拒绝敏感字段/冲突/幂等、无公钥冷启动 503、上传公钥后可扫码、缺密文与坏密文拒绝）。
- `test/member-password-crypto.test.mjs`：本机私钥信封加解密（PBKDF2 参数、随机盐/IV、篡改失败、载荷校验）与 `midp:v1` 令牌解密（空令牌保留、脱敏标签校验、整批失败不返回部分明文）。
- `test/archive.test.mjs`：CSV 列头契约、`会员号密文` 列可用测试私钥还原、正文无明文。
