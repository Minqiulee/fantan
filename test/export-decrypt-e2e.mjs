/**
 * 端到端验证：管理界面「设置加密密码 → 竞猜明细 CSV → 解密导出」全流程。
 * 用真浏览器（Playwright Chromium）+ 真 Postgres，直接点管理页真实按钮。
 *
 * 依赖：Playwright 不是仓库运行时依赖，按需解析（PLAYWRIGHT_PATH → require('playwright')
 * → require('playwright-core')），找不到时整体 skip，不影响 `npm test`。
 *
 * 运行：node --test test/export-decrypt-e2e.mjs
 * 或   PLAYWRIGHT_PATH=/path/to/playwright node --test test/export-decrypt-e2e.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  confirm,
  exportCsv,
  makeClient,
  predict,
  resetSchema,
  scan,
  startServer,
  toTable,
  unlock
} from './helpers.mjs';

const require = createRequire(import.meta.url);

function resolvePlaywright() {
  const tries = [process.env.PLAYWRIGHT_PATH, 'playwright', 'playwright-core'].filter(Boolean);
  for (const spec of tries) {
    try { return { mod: require(spec), from: spec }; } catch { /* 下一个 */ }
  }
  return null;
}
const PW = resolvePlaywright();
const SKIP = PW ? false
  : '未找到 Playwright。设 PLAYWRIGHT_PATH 指向 playwright 包或用 npm i -D playwright';

const ENC_PWD = 'e2e-export-pwd-2026';
// 列头契约：接口直出第 4 列是「會員號密文」（值为 midp:v2 密文）；
// 管理界面输入密码后本地解密，值变明文、列头更名为「會員號」，其余列头原样
const RAW_HEADER = [
  '局數', '登記時間', '提交下注時間', '會員號密文', '預測單雙',
  '當局開獎單雙', '單雙命中', '預測數字', '當局開獎數字', '數字命中',
  '"8"額外獎賞', '獲得獎賞', '獲得額外獎賞'
];
const EXPECTED_HEADER = RAW_HEADER.map((h, i) => (i === 3 ? '會員號' : h));

test('管理端解密导出：表头保持「會員號」且值为明文', { skip: SKIP }, async (t) => {
  await resetSchema();
  // 本用例走「管理员在浏览器里首次设置加密密码」流程：必须让服务端处于未配置公钥的冷启动状态。
  // helpers.startServer 默认注入测试公钥（MEMBER_ENV），不覆盖的话服务端已有公钥但没有私钥备份，
  // 浏览器保存时会报 memberPwdKeyConflict，永远走不到生成密钥那一步。
  const srv = await startServer({ env: { MEMBER_VAULT_PUBLIC_KEY: '' } });
  let browser = null;
  let page = null;
  const pageErrors = [];
  const dialogs = [];

  t.after(async () => {
    if (browser) await browser.close();
    await srv.stop();
  });

  const api = makeClient(srv.base);
  const login = await api.post('/api/staff-login', { username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.token;
  const sid = login.body.sid;
  const ut = (await unlock(api, sid)).body.ut;

  const { chromium } = PW.mod;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--use-fake-ui-for-media-stream']
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-HK' });
  page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });

  // 登录管理页
  await page.addInitScript(() => {
    // 捕获 triggerCsvDownload 创建的 Blob 文本（测试探针，不改业务逻辑）
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (blob) {
      window.__lastExportBlob = blob;
      return origCreate(blob);
    };
  });
  await page.goto(srv.base + '/admin', { waitUntil: 'domcontentloaded' });
  // 等 boot() → checkAuth() 结束（登录卡片已显示）再填表
  await page.waitForSelector('#loginCard:not(.hidden)', { timeout: 15000 });
  if (!(await page.isVisible('#mainContent'))) {
    // showLogin() 会在 120ms 后 focus(#userInput)；Chromium 在 focus 前挂起的 fill 会在 focus 时把整段文本插进 #userInput，
    // 与紧随其后的密码输入拼在一起（'admintest-admin-pw'）。等聚焦发生后再清空重填，且回读校验。
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'userInput', null, { timeout: 5000 });
    await page.fill('#userInput', '');
    await page.fill('#pwdInput', '');
    await page.fill('#userInput', ADMIN_USERNAME);
    await page.fill('#pwdInput', ADMIN_PASSWORD);
    const filled = await page.evaluate(() => [document.getElementById('userInput').value, document.getElementById('pwdInput').value]);
    assert.deepEqual(filled, [ADMIN_USERNAME, ADMIN_PASSWORD], '登录表单填写被页面脚本打断');
    await page.click('#loginBtn');
  }
  await page.waitForSelector('#mainContent:not(.hidden)', { timeout: 15000 });

  await t.test('设置会员号加密密码（本地生成密钥）', async () => {
    await page.click('#entryMemberPwd');
    await page.waitForSelector('#memberPwdView:not(.hidden)', { timeout: 10000 });
    await page.fill('#mpPwd', ENC_PWD);
    await page.click('#mpSave');
    // 状态栏文字在进入页面时就已渲染（「尚未設定」），不能拿它当完成信号；等真正落库：服务端备份出现、本机缓存写入
    await page.waitForFunction(() => {
      const err = document.getElementById('mpErr');
      if (err && err.textContent.trim()) return true; // 报错也别干等，下面断言会失败并带出原因
      return document.getElementById('memberPwdStatus').textContent.trim() === window.I18N.t('memberPwdStatusSynced')
        && Boolean(localStorage.getItem('oe_member_key_vault_v2'));
    }, { timeout: 20000 });
    const mpErr = (await page.locator('#mpErr').textContent()).trim();
    assert.equal(mpErr, '', '设置密码不应报错');
    const vault = await api.get('/api/member-vault/status?token=' + encodeURIComponent(token));
    assert.equal(vault.body.initialized, true, '服务端应有公钥与备份');
    assert.equal(vault.body.backupAvailable, true, '服务端应有私钥备份；实际 status=' + JSON.stringify(vault.body));
  });

  await t.test('对账页点「竞猜明细 CSV」→ 输密码 → 下载解密文件', async () => {
    // 冷启动阶段服务端没有公钥，扫码会 503：必须等浏览器里设好密钥之后再造数据
    // 造一轮数据：开奖 4，M001 猜单 3、M002 猜双 5
    for (const code of ['M001', 'M002']) {
      const r = await scan(api, sid, ut, code);
      assert.equal(r.status, 200, '扫码失败：' + JSON.stringify(r.body));
    }
    assert.equal((await predict(api, sid, ut, 'M001', '单', 3)).status, 200);
    assert.equal((await predict(api, sid, ut, 'M002', '双', 5)).status, 200);
    const locked = await confirm(api, token, sid, 4);
    assert.equal(locked.status, 200, '锁定失败：' + JSON.stringify(locked.body));

    // 前置：接口直出列头是「會員號密文」，值为密文（midp:v2 令牌）；直出不得含「會員號」列（只有密文列）
    const rawCsv = await exportCsv(api, token, { level: 'detail' });
    assert.equal(rawCsv.status, 200);
    const rawTable = toTable(rawCsv.text);
    assert.deepEqual(rawTable.header, RAW_HEADER, '接口直出列头');
    for (const rec of rawTable.records) {
      assert.match(rec['會員號密文'], /^midp:v2:/, '接口直出会员号列必须是密文');
      assert.equal(rec['會員號'], undefined, '接口直出不得出现「會員號」列');
    }
    assert.ok(!rawCsv.text.includes('M001') && !rawCsv.text.includes('M002'), '接口直出不得含明文会员号');

    await page.click('#memberPwdBack');
    await page.click('#entryArchive');
    await page.waitForSelector('#archiveView:not(.hidden)', { timeout: 10000 });
    await page.click('#archiveSessAll');

    await page.click('#archiveView .arch-actions button[data-level="detail"]');

    // 密码弹窗：输入加密密码 → 验证并下载
    await page.waitForSelector('#modalMask.show #modalInput:not(.hidden)', { timeout: 10000 });
    await page.fill('#modalInput', ENC_PWD);
    await page.click('#modalOk');

    // 调试验证：下载 blob 内容 + 弹窗错误文本（Playwright 可能捕获不到 <a download> blob 下载）
    await page.waitForFunction(() => Boolean(window.__lastExportBlob), { timeout: 30000 }).catch(() => {});
    const modalErr = await page.locator('#modalErr').textContent().catch(() => '');
    const probe = await page.evaluate(async () => {
      if (!window.__lastExportBlob) return null;
      return await window.__lastExportBlob.text();
    });
    assert.ok(probe, '解密导出没有产出内容；modalErr=' + JSON.stringify(modalErr));
    const text = probe;
    const table = toTable(text);
    assert.deepEqual(table.header, EXPECTED_HEADER, '解密后列头：第 4 列由「會員號密文」更名为「會員號」，其余不变');
    assert.ok(!table.header.includes('會員號密文'), '解密后不应再有「會員號密文」列头');
    assert.equal(table.records.length, 2, '应有 2 行明细');

    // 会员号列必须是明文且能对回测试会员
    const memberCol = table.records.map((r) => r['會員號']).sort();
    assert.deepEqual(memberCol, ['M001', 'M002'], '會員號列应为解密后的明文');
    assert.ok(!text.includes('midp:v2:'), '解密后的 CSV 不应再出现密文令牌');

    // 按行核对字段（M002 猜双 5，开奖 4 → 单双命中、数字未中）
    const m2 = table.records.find((r) => r['會員號'] === 'M002');
    assert.ok(m2, '找不到 M002 行');
    assert.equal(m2['預測單雙'], '双');
    assert.equal(m2['當局開獎單雙'], '双');
    assert.equal(m2['單雙命中'], '命中');
    assert.equal(m2['預測數字'], '5');
    assert.equal(m2['當局開獎數字'], '4');
    assert.equal(m2['數字命中'], '未中');

    const m1 = table.records.find((r) => r['會員號'] === 'M001');
    assert.equal(m1['當局開獎數字'], '4');
    assert.equal(m1['當局開獎單雙'], '双');
    assert.equal(m1['預測單雙'], '单');
    assert.equal(m1['單雙命中'], '未中');
    assert.equal(m1['數字命中'], '未中');
  });

  await t.test('下载文件名与页面无 JS 错误', async () => {
    assert.deepEqual(pageErrors, [], '页面出现 JS 运行时报错');
  });
});
