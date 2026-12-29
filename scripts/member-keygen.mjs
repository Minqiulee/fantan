#!/usr/bin/env node
/**
 * member-keygen.mjs — 生成会员号盲索引密钥（MEMBER_ID_PEPPER）
 * ------------------------------------------------------------------
 * 新架构（midp:v2 公钥混合加密，带公钥指纹；兼容历史 v1）下，服务端只需要两样公开/半公开配置：
 *   1. MEMBER_ID_PEPPER：盲索引 HMAC 密钥（本脚本生成，base64，≥32 字节，上线后不可更换）；
 *   2. 会员号加密公钥：由管理员在管理界面「会员号加密密码」首次设置时，
 *      在浏览器本地生成 RSA-2048 密钥对后上传公钥（app_config.member_vault_public_key），
 *      并把用 Argon2id 加密的私钥备份密文上传到 app_config.member_vault_key_backup。
 *
 * 本脚本**不生成也不输出任何私钥**：服务端只存加密备份密文，没有密码解不开。
 * 如果输出私钥到环境变量/终端，服务端就又能绕过密码解密，架构上不允许。
 *
 *   node scripts/member-keygen.mjs                  # 生成 pepper（首次上线）
 *   node scripts/member-keygen.mjs --pepper <值>     # 确认并复用已有 pepper（不重新生成）
 *
 * 输出可直接粘到部署平台（Fly secrets / K8s Secret / .env）。
 */
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
let reuse = '';
let help = false;
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--pepper') reuse = String(argv[++i] || '').trim();
  else if (a === '-h' || a === '--help') help = true;
  else {
    console.error('未知参数：' + a);
    process.exit(2);
  }
}
if (help) {
  console.log('用法: node scripts/member-keygen.mjs [--pepper 已有pepper]');
  console.log('说明: 只生成/复用 MEMBER_ID_PEPPER（base64，32 字节）；公钥在管理界面设置密码时由浏览器生成并上传。');
  process.exit(0);
}

let pepper = reuse;
if (!pepper) {
  pepper = crypto.randomBytes(32).toString('base64');
} else {
  // 校验复用的 pepper：必须是 ≥32 字节的规范 base64
  const raw = Buffer.from(pepper, 'base64');
  if (raw.length < 32 || raw.toString('base64') !== pepper) {
    console.error('--pepper 必须是 ≥32 字节的规范 base64');
    process.exit(2);
  }
}

console.log('# ---- 会员号盲索引密钥（MEMBER_ID_PEPPER） ----');
if (!reuse) {
  console.log('# 首次上线才生成；此后永远不要改，改了等于把所有会员号的身份线剪断');
} else {
  console.log('# 复用已有 pepper（轮换场景必须这样做）');
}
console.log('MEMBER_ID_PEPPER=' + pepper);
console.log('# 会员号加密公钥不在环境变量里生成：');
console.log('# 启动后由管理员在 /admin →「会员号加密密码」设置密码，浏览器本地生成 RSA-2048 密钥对并只上传公钥。');
console.log('# 私钥明文只在管理员浏览器；服务端只存 Argon2id 加密的备份密文，任意浏览器凭正确密码可解锁。');
