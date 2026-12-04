'use strict';
/**
 * seats.js — 席位（seat）配置的唯一真源
 * ------------------------------------------------------------
 * **本系统只使用 6 个固定席位：1、2、3、5、6、8**（门店现场没有 4、7 号位）。
 *
 * 历史上这里支持「可配置 1–64 人」：席位号取清单前 N 项，扩缩容走 /api/session-seats。
 * 现在人数固定，那套可变逻辑已整体移除：
 *
 *   - `seat_count` 落库值恒为 SEAT_COUNT（6），DDL 默认值同此；
 *   - 新建场次不再接受 seats 参数（传了也会被忽略，固定 6 席）；
 *   - `/api/session-seats` 路由已删除，改人数的入口不存在；
 *   - 管理界面不再展示「调整参与人数」。
 *
 * 将来若要恢复可变席位数，可参照 git 历史找回本文件与 server.js 的 /api/session-seats 段落，
 * 并同步恢复：DDL 默认值、db.js 的 clamp、前端入口、README、test/seat.test.mjs。
 */

/**
 * 席位号清单：门店现场实际可用的座位编号就是这些（4、7 号位不存在）。
 * 落库的 seat_no 直接取这里的值，**不是** 1…N 连续排；全链路都按真实编号展示。
 */
const SEAT_NOS = [1, 2, 3, 5, 6, 8];

/** 固定席位数（= 清单长度）。系统里唯一合法的席位数。 */
const SEAT_COUNT = SEAT_NOS.length;

/** 是否是合法席位数：只有 SEAT_COUNT 一个值合法。 */
function isSeatCount(v) {
  return v === SEAT_COUNT;
}

/**
 * 严格解析：只有恰好等于 SEAT_COUNT 才算合法，其余一律 null（字符串数字也接受）。
 * 保留它是为了让外部入口能明确拒绝「指定其他人数」，而不是静默吞掉。
 */
function parseSeatCount(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return isSeatCount(n) ? n : null;
}

/**
 * 席位号列表（升序）：固定清单本身，不做任何换算。
 * 返回副本，调用方改了不会污染真源。
 */
function seatNos() {
  return SEAT_NOS.slice();
}

module.exports = {
  SEAT_NOS,
  SEAT_COUNT,
  isSeatCount,
  parseSeatCount,
  seatNos
};
