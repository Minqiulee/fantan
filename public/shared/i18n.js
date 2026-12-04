/* =========================================================================
 * 单双竞猜 · 多语言资源（i18n）—— 工作人员端 + 玩家端共用
 * -------------------------------------------------------------------------
 * 组织方式：
 *   1. 三种语言各为一个独立键值对象（zh-CN / zh-HK / en-US），
 *      键名（key）完全一致，便于逐条核对与维护。
 *   2. 所有界面文本、提示、按钮、菜单、错误提示均集中于此，
 *      前端只通过 t(key) 或 data-i18n 属性引用，不散落硬编码。
 *   3. 命名空间：工作人员端用平铺 key，玩家端 key 统一以 "p_" 前缀区分，
 *      两端共用同一套加载与切换逻辑，互不干扰。
 *   4. 新增语言：复制 zh-CN 对象 → 改名 → 逐条翻译即可，无需改动页面。
 *   5. 语言选择持久化到 localStorage，并在 <html lang> 上同步更新。
 *      storage key 由页面通过 init({ storageKey }) 指定，两端各自独立。
 * ========================================================================= */
(function (global) {
  'use strict';

  var LOCALES = {
    'zh-CN': {
      /* ================= 工作人员端 ================= */
      brand: '羊多一点',
      staffTag: '工作人员端',

      loginTitle: '工作人员登录',
      adminLoginTitle: '管理员登录',
      userPlaceholder: '账号',
      pwdPlaceholder: '登录密码',
      unlock: '登录',
      roleAdmin: '管理员',
      errEmptyUser: '请输入账号',
      errEmptyPwd: '请输入密码',
      errEmptyUser: '请输入员工账号',
      switchPwdTitle: '切换场次',
      switchPwdBody: '请输入「切换场次」口令',
      switchPwdOk: '确认切换',
      errLoginFailed: '登录失败',
      errAdminOnly: '该页面需要管理员账号，请用管理员账号登录',
      errNetRetry: '网络异常，请重试',
      errSessionExpired: '会话已失效，请重新登录',

      roundInfo: '第 {round} 轮',
      roundLocked: '已开奖',
      roundOngoing: '进行中',
      statusLocked: '已确认',
      statusInput: '待录入',

      overview: '本轮概况',
      cntReg: '已扫码玩家',
      cntPred: '已提交预测',
      ovVetNew: '老 / 新',

      playerListTitle: '本轮玩家',
      plistCount: '共 {total} 人 · 新 {new} / 老 {vet}',
      tagVet: '老玩家',
      tagNew: '新玩家',
      noPlayerYet: '本轮还没有玩家扫码',

      inputTitle: '录入本轮数字',
      selPreview: '已选数字',
      confirmLock: '确认并锁定本轮数字',
      errPickNumber: '请先点选一个 1-8 的数字',

      /* 自定义确认弹窗 */
      modalCancelText: '取消',
      modalUnpredictedTitle: '仍有玩家未预测',
      modalUnpredictedBody: '还有 <b>{count}</b> 位玩家尚未提交预测。',
      modalDraftNote: '其中 <b>{count}</b> 位已选但未确认，锁定后视为未参赛。',
      modalUnpredictedOk: '仍要结算',
      modalConfirmTitle: '确认本轮数字',
      modalConfirmBody: '本轮数字为「<b>{number}</b>」，确认后立即锁定并开奖，不可修改。',
      modalConfirmOk: '确认锁定',
      modalResetTitle: '开始新一轮',
      modalResetBody: '本轮的登记与预测记录将被清空，玩家需重新登记。',
      modalResetOk: '开始新一轮',
      toastLocked: '已锁定，本轮数字：{number}',
      errConfirmFailed: '确认失败',

      lockedBanner: '✓ 本轮数字已确认并锁定',
      staffBonusTriggered: '本轮命中特殊数字，全员额外奖励已触发',
      // 员工端本局倒计时（与玩家端同一窗口长度，按本局开始时间实时递减）
      rndTimerLab: '本局倒计时',
      rndTimerUnit: '秒',
      rndTimerClosed: '已截止',
      rndTimerWaiting: '等待中',
      resetRound: '开始新一轮',
      toastNewRound: '已进入第 {round} 轮，等待录入',
      startTitle: '开始本局',
      startRound: '开始本局',
      startRoundDone: '本局已开始',
      startStateOn: '进行中',
      startStateOff: '未开始',
      startHint: '点击后，所有已登录玩家会同时进入提交预测，倒计时统一从这一刻开始。',
      modalStartTitle: '开始本局',
      modalStartBody: '所有已登录玩家将同时进入提交预测，倒计时从现在开始。确认开始？',
      modalStartOk: '开始本局',
      toastRoundStarted: '第 {round} 轮已开始，倒计时已启动',
      errRoundAlreadyLocked: '本局已开奖，请先开始新一轮',
      errOpFailed: '操作失败',
      noPlayerReg: '本轮没有玩家登记',

      thPlayer: '玩家',
      thOddEven: '单双',
      thNumber: '数字',
      thOddEvenResult: '单双结果',
      thNumberResult: '数字结果',
      hit: '命中',
      miss: '未中',
      odd: '单',
      even: '双',
      /* 盘面上的单双牌面：与参考盘一致，写「单数羊 (1,3,5,7点)」 */
      oeOddName: '单数羊',
      oeEvenName: '双数羊',
      oeOddNums: '1,3,5,7点',
      oeEvenNums: '2,4,6,8点',
      /* 数字键的单位后缀（1羊 2羊 …） */
      sheepUnit: '羊',

      /* 实时大屏 */
      bs_tag: '实时大屏',
      bs_open: '大屏',
      bs_session: '场次',
      bs_round: '第 {n} 轮',
      bs_locked: '已开奖',
      bs_live: '进行中',
      bs_waiting: '等待玩家扫码…',
      bs_noSession: '当前没有进行中的场次',
      bs_seat: '贵宾{n}',
      bs_result: '本场结果：',
      bs_drawing: '待开奖',
      bs_unauthorized: '大屏需要工作人员权限',
      bs_expired: '会话已失效，请重新输入密码',
      bs_hit: '命中',
      bs_prizeBonus: '全员加奖',
      bs_langSwitch: '切换到{lang}',

      connLost: '⚠ 连接中断，正在重试…',
      logout: '退出登录',
      toastNumberLocked: '数字已锁定：{number}，玩家端已同步开奖',

      err_bad_request: '请求格式错误',
      err_too_many_attempts: '尝试次数过多，请 {retryAfter} 秒后再试',
      err_wrong_password: '密码错误',
      err_username_required: '请输入账号',
      err_account_disabled: '该账号已停用，请联系管理员',
      err_staff_wrong_password: '切换场次口令错误',
      err_staff_session_password_required: '请输入切换场次口令',
      err_staff_too_many_attempts: '口令错误次数过多，请稍后再试',
      err_username_invalid: '账号格式不合法（2–32 位，字母/数字/点/下划线/短横）',
      err_username_taken: '该账号已存在',
      err_account_not_found: '账号不存在',
      err_password_too_short: '密码至少 6 位',
      err_password_too_long: '密码最多 64 位',
      err_password_too_weak: '密码不能与账号相同',
      err_role_invalid: '角色不合法',
      err_status_invalid: '状态不合法',
      err_cannot_disable_self: '不能停用当前登录的账号',
      err_last_admin: '至少要保留一个可用管理员',
      err_nothing_to_update: '没有需要修改的内容',
      err_unauthorized: '未授权，请先登录员工端',
      err_invalid_number: '只能录入 1-8 的整数',
      err_already_locked: '本轮数字已锁定为 {number}，不能重复录入；如需继续请开始新一轮',

      /* 竞猜归档与对账（不含积分） */
      archiveTitle: '当日对账',
      archiveTip: '按锁定时间统计 · 归档只增不改 · 不含积分',
      archiveSessions: '场次',
      archiveRounds: '已归档轮次',
      archiveMembers: '参与人数(去重)',
      exportDetail: '竞猜明细 CSV',
      exportRound: '轮次核对 CSV',
      toastExportStarted: '正在生成 CSV…',
      toastArchiveFailed: '已锁定，但归档写入失败，请稍后重试或联系技术人员',
      err_archive_write_failed: '本轮尚未成功归档，暂不能开始新一轮，请稍后重试',
      err_bad_date_range: '日期格式不正确（应为 YYYY-MM-DD）',

      /* 场次管理（切换在员工端；新建 / 关闭 / 大屏 / 对账在管理界面 /admin） */
      sessionLabel: '当前场次',
      sessionSwitch: '切换场次',
      sessionCreate: '新建场次',
      sessionClose: '关闭场次',
      sessionPickTitle: '选择场次',
      sessionListHint: '最多同时进行 4 场；切换只影响你自己的员工端，不会打扰其他场次。',
      sessionCancelSwitch: '取消切换',
      sessionNoOpen: '当前没有可切换的场次',
      sessionNamePlaceholder: '场次名称（留空自动命名）',
      sessionCreateOk: '新建场次',
      sessionEmpty: '当前没有进行中的场次，请到管理界面新建一个。',
      sessionPlayersCount: '{n} 人',
      sessionStatusOpen: '进行中',
      sessionStatusClosed: '已关闭',
      toastSessionCreated: '已创建并切换到「{name}」',
      toastSessionSwitched: '已切换到「{name}」',
      toastSessionClosed: '场次「{name}」已关闭',
      modalCloseSessionTitle: '关闭场次',
      modalCloseSessionBody: '「<b>{name}</b>」将被关闭：该场次的玩家端会立即断开且不能再入场，本轮不再开奖；已产生的数据保留可回看。',
      modalCloseSessionOk: '确认关闭',
      err_session_not_found: '场次不存在或已被移除',
      err_session_closed: '该场次已关闭，不能再操作',
      err_session_limit: '最多同时进行 {max} 个场次，请先关闭一个',
      err_session_already_closed: '该场次已经关闭',
      err_session_name_too_long: '场次名称过长（最多 {maxLen} 个字）',
      sessionSeatsBtn: '席位设置',
      seatConfigTitle: '设置参与人数',
      seatConfigBody: '当前 {seatCount} 个席位，已占用 {occupied} 个。已占用的席位不能缩出范围。',
      seatConfigPlaceholder: '参与人数（1-64）',
      seatConfigOk: '保存',
      seatConfigSaved: '已设置为 {n} 人',
      seatConfigInvalid: '请输入 1-64 的整数',
      adminSeatCreateBody: '本场参与人数（= 席位数，1-64）。创建后仍可在场次条调整。',
      sessionSeatsMeta: '席位 {used}/{total}',
      err_seat_count_below_occupied: '不能少于已占用的最大席位号 {maxOccupied}（当前已占用 {occupied} 个）',
      err_invalid_seat_count: '参与人数必须是 {min}-{max} 的整数',

      /* 管理界面 /admin */
      adminEntry: '管理',
      adminTag: '管理',
      adminGoCreate: '前往管理界面',
      adminToStaff: '返回工作台',
      adminBack: '返回',
      adminArchiveDesc: '当日场次 / 归档轮次 / 参与人数，导出对账 CSV',
      adminBigscreenDesc: '新窗口打开当前场次的实时大屏',
      adminCreateDesc: '最多同时 4 场，新场次自动切换给你',
      adminCloseDesc: '关闭后玩家端立即断开，数据保留可回看',
      adminNeedSession: '请先新建场次，或切换到一个进行中的场次',
      adminAccountDesc: '建员工账号、设独立密码、停用与改密',
      adminAuditDesc: '谁登录、谁锁定、谁导出，按天查看与导出',
      adminPrizeDesc: '按结果配置玩家端奖品文案（简繁英三语），保存后即时生效',

      /* ---- 奖品设置（结果各一份文案） ---- */
      prizeTitle: '奖品设置',
      prizeHint: '数字与单双是两次独立猜测，按四种组合各配一份文案：都中 / 只中数字 / 只中单双 / 都没中。某一档留空时玩家端显示系统默认文案。',
      ruleVersionLab: '当前规则版本',
      ruleVersionHint: '保存后仅对之后新建的场次生效，正在进行的场次不受影响',
      prizeTierBoth: '数字和单双都中',
      prizeTierBothSub: '两项全对',
      prizeTierNumber: '只中数字',
      prizeTierNumberSub: '数字对、单双不对',
      prizeTierOddeven: '只中单双',
      prizeTierOddevenSub: '单双对、数字不对',
      prizeTierMiss: '未猜中',
      prizeTierMissSub: '两项都没中',
      prizeNameLab: '奖品名称',
      prizeNamePh: '例如：羊绒围巾一条',
      prizeDescLab: '奖品说明',
      prizeDescPh: '例如：凭本页面到前台领取，当日有效',
      pzLangZhCN: '简体中文',
      pzLangZhHK: '繁体中文',
      pzLangEnUS: 'English',
      prizeLangHint: '每档奖品都要按简体中文、繁体中文、英文分别填写；玩家端按自己选择的语言显示对应文案，缺哪一种语言就回退到其他语言，所以三种语言都要填。',
      prizeNeedAllLangs: '「{tier}」的{field}没填 {langs}：同一档的文案三种语言要一起填（说明可以整档留空，但不能只填一部分）',
      prizeSave: '保存配置',
      prizeSaved: '奖品配置已保存',
      prizeLoadFail: '读取奖品配置失败，请重试',
      prizeSaveFail: '保存失败，请重试',

      /* 全员额外奖励配置 */
      bonusTitle: '全员额外奖励',
      bonusSub: '开奖数字命中下方特殊数字时，全员（含未猜中者）额外获得一份奖品；只触发一次',
      bonusNumberLab: '特殊数字（开奖命中即全员加奖）',
      bonusNumberOff: '不启用',
      bonusSaveFail: '额外奖品保存失败，请重试',

      /* ---- 员工账号 ---- */
      accountTitle: '员工账号',
      accountAdd: '新建账号',
      accountEmpty: '还没有员工账号',
      accountColUser: '账号',
      accountColRole: '角色',
      accountColStatus: '状态',
      accountColLast: '最近登录',
      accountStatusActive: '启用',
      accountStatusDisabled: '已停用',
      accountRoleStaff: '员工',
      accountRoleAdmin: '管理员',
      accountCreateTitle: '新建员工账号',
      accountCreateHint: '账号 2–32 位（字母/数字/点/下划线/短横）；密码至少 6 位',
      accountUserPh: '账号，如 mary',
      accountNamePh: '显示名（可选）',
      accountPwdPh: '登录密码',
      accountRoleLabel: '角色',
      accountCreateOk: '创建',
      accountSetPwd: '重置密码',
      accountSetPwdTitle: '重置密码',
      accountSetPwdHint: '重置后该账号的所有登录立即失效，需用新密码重新登录',
      accountDisable: '停用',
      accountEnable: '启用',
      accountSelf: '当前登录',
      accountNever: '从未登录',

      /* ---- 操作日志 ---- */
      auditTitle: '操作日志',
      auditEmpty: '当天没有操作记录',
      auditExport: '导出日志 CSV',
      auditCount: '共 {n} 条',
      action_login: '登录',
      action_login_failed: '登录失败',
      action_logout: '退出',
      action_session_create: '新建场次',
      action_session_select: '切换场次',
      action_session_close: '关闭场次',
      action_round_lock: '锁定开奖',
      action_round_reset: '新一轮',
      action_export_archive: '导出对账',
      action_export_audit: '导出日志',
      action_account_create: '创建账号',
      action_account_update: '修改账号',
      action_account_password: '重置密码',
      action_archive_sync: '归档补齐',
      action_prize_config: '奖品设置',
      action_bonus_config: '额外奖品设置',
      action_switch_denied: '切换口令错误',
      toastAccountCreated: '已创建账号 {name}',
      toastAccountUpdated: '已更新账号',
      toastPwdReset: '密码已重置，该账号需重新登录',
      toastAuditExported: '正在导出日志…',

      /* ================= 玩家端 ================= */
      p_title: '羊多一点',
      p_tag: '玩家端',
      p_logout: '登出',
      p_round: '第 {n} 轮',
      p_inProgress: ' · 进行中',
      p_locked: ' · 已开奖',
      p_st_unreg: '未登记 · 待扫码',
      p_st_ready: '已登记 · 待预测',
      p_st_prize: '已登录 · 等待开始',
      p_st_wait: '已预测 · 等待开奖',
      p_st_expired: '已截止 · 等待开奖',
      p_st_done: '已出结果',
      p_st_seat: '待选席位',

      p_seatTitle: '选择席位',
      p_seatHint: '请选择你所在的席位。同一台设备本场只需选择一次，换轮次不用重选。',
      p_seatLoading: '正在读取席位…',
      p_seatFree: '空闲',
      p_seatOccupied: '已占用',
      p_seatMine: '我的席位',
      p_seatNo: '席位 {n}',
      p_seatJoined: '已加入 {n} 号席位',
      p_seatFail: '选座失败，请重试或联系工作人员',

      p_scanTitle: '扫描我的二维码',
      p_openCam: '打开相机扫描',
      p_camTip: '识别中…',
      p_camStarting: '正在启动相机…',
      p_camDenied: '相机权限被拒绝，请在浏览器设置中允许访问相机，或改用下方手动输入',
      p_camNotFound: '未检测到相机设备，请改用下方手动输入',
      p_camBusy: '相机被其他应用占用，请关闭后重试，或改用手动输入',
      p_camUnavailable: '相机扫描不可用，请改用下方手动输入',
      p_camSwitch: '切换摄像头',
      p_camSwitchOnlyOne: '当前设备无可切换的摄像头',
      p_camSwitchFail: '摄像头切换失败，已保留原镜头',
      p_manualSummary: '手动输入会员号码',
      p_manualPlaceholder: '会员号码',
      p_manualBtn: '提交识别',

      p_predTitle: '提交预测',
      p_predBtn: '确认提交',
      p_oeCol: '单双',
      p_numCol: '数字',

      /* 下注倒计时（顶部） */
      p_betLabel: '下注倒计时',
      p_betUnit: '秒',
      p_betClosed: '已截止',
      p_betExpiredHint: '本轮下注已截止，未提交的选择不再受理。',
      p_autoSubmitted: '倒计时结束，已自动提交你的选择',
      p_notSelected: '未选',
      p_selAny: '请至少选择单双或数字中的一项',

      p_waitTitle: '已提交 · 等待工作人员开奖',
      p_waitHint: '工作人员确认前不会公布数字，请耐心等待～',
      p_waitExpiredTitle: '已截止 · 等待工作人员开奖',
      p_waitExpiredHint: '倒计时结束时未提交，本轮视为未参赛；结果公布后可在本页查看。',

      p_resultLab: '本轮开奖数字',
      p_oePred: '单双预测',
      p_numPred: '数字预测',
      p_resultHint: '等待工作人员开始新一轮。',
      p_guessOE: '猜「{x}」→ {r}',
      p_hitYes: '✓ 命中',
      p_hitNo: '✗ 未中',

      /* 结果奖品（四档，文案由管理界面配置；未配置时不显示奖品卡） */
      p_prizeLab: '本轮奖品',
      p_prizeTierBoth: '数字和单双都中',
      p_prizeTierNumber: '只中数字',
      p_prizeTierOddeven: '只中单双',
      p_prizeTierMiss: '未猜中',

      /* 全员额外奖励（命中特殊数字时触发，独立于个人档位） */
      p_bonusTier: '全员额外奖励',
      p_bonusDefTitle: '本轮命中幸运数字，全员额外获得一份奖品！',

      p_welcome: '欢迎回来，{n}！',
      p_manualEmpty: '请输入二维码内容或编号',
      p_scanNetErr: '网络异常，请重试',
      p_scanFail: '识别失败',
      p_selOddEven: '请先选择「单」或「双」',
      p_selNum: '请再选一个 1-8 的数字',
      p_predSubmitting: '预测已提交，等待开奖！',
      p_predSubmitFail: '提交失败',
      p_predClosed: '本轮已锁定，无法提交',
      p_err_bet_closed: '本轮下注已截止',
      p_err_pick_incomplete: '请至少选择单双或数字中的一项',
      p_logoutConfirm: '确认登出？将清除本机身份，需重新扫码。',
      p_loggedOut: '已登出',

      /* 登录后规则介绍（10 秒自动关闭） */
      p_rulesTitle: '玩法说明',
      p_rule1: '扫描会员码完成登记，即进入本场',
      p_rule2: '先猜本轮开奖数字是「单」还是「双」',
      p_rule3: '再猜一个 1-8 的数字；两项可以只选一项，登记后 30 秒内提交，超时按已选内容自动提交',
      p_rule4: '锁定数字后立即公布结果，命中按规则派彩',
      p_rulesTap: '点击任意位置立即开始',
      p_rulesCountdown: '{n} 秒后自动关闭',

      /* 奖品页（规则之后、本局开始之前） */
      p_prizePageTitle: '本场奖品',
      p_prizeLimit: '限时 {n} 秒',
      p_prizeBonusHint: '若结果是 {n} 只羊时，当局参加者可额外获得 {prize}',
      p_prizeWaiting: '等待工作人员开始本局…',
      p_prizeWaitHint: '本局开始后会自动进入提交预测，请留在本页面等候。',
      p_prizeEmpty: '本场奖品还在准备中',
      p_roundStarted: '本局已开始，请提交你的预测！',

      /* 场次选择 */
      p_sessionLabel: '场次',
      p_pickTitle: '选择场次',
      p_pickHint: '选择你所在的场次需输入场次口令；选错场次看不到本场的开奖结果。',
      p_noSession: '当前没有可参与的场次，请等待工作人员开启',
      p_switchSession: '切换场次',
      p_sessionClosed: '本场次已结束，请重新选择场次',
      p_cancelSwitch: '取消切换',
      p_cancel: '取消',
      p_needPw: '多个场次同时进行，请选择场次并输入口令',
      p_pwTitle: '输入场次口令',
      p_pwPlaceholder: '场次口令',
      p_pwConfirm: '确认',
      p_pwHint: '口令由工作人员提供；验证通过后本机将固定在该场次，刷新或重开页面无需再次输入。',
      p_toast_sessionIn: '已进入「{name}」，如需切换需重新验证口令',
      p_err_pw_empty: '请输入场次口令',
      p_err_pw_fail: '口令错误，请向工作人员确认',
      p_err_need_unlock: '场次验证已失效，请重新选择场次并输入口令',

      /* 玩家端服务端错误码（/api/scan、/api/predict 返回） */
      p_err_bad_request: '请求格式错误',
      p_err_scan_empty: '二维码内容为空，请重新扫描',
      p_err_scan_too_long: '二维码内容超长（>{maxLen} 字符），无法登记',
      p_err_scan_locked: '本轮已开奖，新二维码无法入场，请等待工作人员开始新一轮',
      p_err_round_not_started: '本局还没开始，暂时无法登记，请稍候',
      p_err_predict_not_scanned: '请先扫描你的二维码',
      p_err_predict_closed: '本轮已开奖，预测已截止',
      p_err_predict_duplicate: '你已提交过预测，不能重复提交或修改',
      p_err_predict_invalid_oe: '请选择「单」或「双」',
      p_err_predict_invalid: '数字预测必须是 1-8 的整数',
      p_err_session_not_found: '场次不存在，请重新选择',
      p_err_session_closed: '该场次已结束，请选择其他场次',
      p_err_session_locked: '本机已绑定其他场次，如需切换请重新验证口令',
      p_err_session_need_unlock: '请先输入场次口令',
      p_err_player_wrong_password: '场次口令错误，请向工作人员确认',
      p_err_player_too_many_attempts: '口令错误次数过多，请 {retryAfter} 秒后再试',
      p_err_unlock_password_required: '该场次需要口令才能进入',
      p_err_seat_required: '请先选择席位',
      p_err_seat_taken: '该席位刚被占用，请另选一个',
      p_err_seat_invalid: '席位号不合法',
      p_err_seat_out_of_range: '该席位不存在，请重新选择',
      p_err_device_invalid: '设备标识无效，请刷新页面重试',
      p_err_member_other_seat: '你本轮已在 {seatNo} 号席位登记，请回到该席位',
      p_err_seat_member_conflict: '该席位本轮已有其他玩家，请让原玩家先登出'
    },

    'zh-HK': {
      /* ================= 工作人員端 ================= */
      brand: '羊多一點',
      staffTag: '工作人員端',

      loginTitle: '工作人員登入',
      adminLoginTitle: '管理員登入',
      userPlaceholder: '帳號',
      pwdPlaceholder: '登入密碼',
      unlock: '登入',
      roleAdmin: '管理員',
      errEmptyUser: '請輸入帳號',
      errEmptyPwd: '請輸入密碼',
      errEmptyUser: '請輸入員工帳號',
      switchPwdTitle: '切換場次',
      switchPwdBody: '請輸入「切換場次」口令',
      switchPwdOk: '確認切換',
      errLoginFailed: '登入失敗',
      errAdminOnly: '該頁面需要管理員帳號，請用管理員帳號登入',
      errNetRetry: '網絡異常，請重試',
      errSessionExpired: '會話已失效，請重新登入',

      roundInfo: '第 {round} 輪',
      roundLocked: '已開獎',
      roundOngoing: '進行中',
      statusLocked: '已確認',
      statusInput: '待錄入',

      overview: '本輪概況',
      cntReg: '已掃碼玩家',
      cntPred: '已提交預測',
      ovVetNew: '老 / 新',

      playerListTitle: '本輪玩家',
      plistCount: '共 {total} 人 · 新 {new} / 老 {vet}',
      tagVet: '老玩家',
      tagNew: '新玩家',
      noPlayerYet: '本輪還沒有玩家掃碼',

      inputTitle: '錄入本輪數字',
      selPreview: '已選數字',
      confirmLock: '確認並鎖定本輪數字',
      errPickNumber: '請先點選一個 1-8 的數字',

      /* 自定義確認彈窗 */
      modalCancelText: '取消',
      modalUnpredictedTitle: '仍有玩家未預測',
      modalUnpredictedBody: '還有 <b>{count}</b> 位玩家尚未提交預測。',
      modalDraftNote: '其中 <b>{count}</b> 位已選但未確認，鎖定後視為未參賽。',
      modalUnpredictedOk: '仍要結算',
      modalConfirmTitle: '確認本輪數字',
      modalConfirmBody: '本輪數字為「<b>{number}</b>」，確認後立即鎖定並開獎，不可修改。',
      modalConfirmOk: '確認鎖定',
      modalResetTitle: '開始新一輪',
      modalResetBody: '本輪的登記與預測記錄將被清空，玩家需重新登記。',
      modalResetOk: '開始新一輪',
      toastLocked: '已鎖定，本輪數字：{number}',
      errConfirmFailed: '確認失敗',

      lockedBanner: '✓ 本輪數字已確認並鎖定',
      staffBonusTriggered: '本輪命中特殊數字，全員額外獎勵已觸發',
      // 員工端本局倒數（與玩家端同一窗口長度，按本局開始時間實時遞減）
      rndTimerLab: '本局倒數',
      rndTimerUnit: '秒',
      rndTimerClosed: '已截止',
      rndTimerWaiting: '等待中',
      resetRound: '開始新一輪',
      toastNewRound: '已進入第 {round} 輪，等待錄入',
      startTitle: '開始本局',
      startRound: '開始本局',
      startRoundDone: '本局已開始',
      startStateOn: '進行中',
      startStateOff: '未開始',
      startHint: '點擊後，所有已登錄玩家會同時進入提交預測，倒數統一由這一刻開始。',
      modalStartTitle: '開始本局',
      modalStartBody: '所有已登錄玩家將同時進入提交預測，倒數現在開始。確認開始？',
      modalStartOk: '開始本局',
      toastRoundStarted: '第 {round} 輪已開始，倒數已啟動',
      errRoundAlreadyLocked: '本局已開獎，請先開始新一輪',
      errOpFailed: '操作失敗',
      noPlayerReg: '本輪沒有玩家登記',

      thPlayer: '玩家',
      thOddEven: '單雙',
      thNumber: '數字',
      thOddEvenResult: '單雙結果',
      thNumberResult: '數字結果',
      hit: '命中',
      miss: '未中',
      odd: '單',
      even: '雙',
      /* 盤面上的單雙牌面：與參考盤一致，寫「單數羊 (1,3,5,7點)」 */
      oeOddName: '單數羊',
      oeEvenName: '雙數羊',
      oeOddNums: '1,3,5,7點',
      oeEvenNums: '2,4,6,8點',
      sheepUnit: '羊',

      /* 實時大屏 */
      bs_tag: '實時大屏',
      bs_open: '大屏',
      bs_session: '場次',
      bs_round: '第 {n} 輪',
      bs_locked: '已開獎',
      bs_live: '進行中',
      bs_waiting: '等待玩家掃碼…',
      bs_noSession: '當前沒有進行中的場次',
      bs_seat: '貴賓{n}',
      bs_result: '本場結果：',
      bs_drawing: '待開獎',
      bs_unauthorized: '大屏需要工作人員權限',
      bs_expired: '會話已失效，請重新輸入密碼',
      bs_hit: '命中',
      bs_prizeBonus: '全員加獎',
      bs_langSwitch: '切換到{lang}',

      connLost: '⚠ 連接中斷，正在重試…',
      logout: '退出登入',
      toastNumberLocked: '數字已鎖定：{number}，玩家端已同步開獎',

      err_bad_request: '請求格式錯誤',
      err_too_many_attempts: '嘗試次數過多，請 {retryAfter} 秒後再試',
      err_wrong_password: '密碼錯誤',
      err_username_required: '請輸入帳號',
      err_account_disabled: '該帳號已停用，請聯繫管理員',
      err_staff_wrong_password: '切換場次口令錯誤',
      err_staff_session_password_required: '請輸入切換場次口令',
      err_staff_too_many_attempts: '口令錯誤次數過多，請稍後再試',
      err_username_invalid: '帳號格式不合法（2–32 位，字母/數字/點/下劃線/短橫）',
      err_username_taken: '該帳號已存在',
      err_account_not_found: '帳號不存在',
      err_password_too_short: '密碼至少 6 位',
      err_password_too_long: '密碼最多 64 位',
      err_password_too_weak: '密碼不能與帳號相同',
      err_role_invalid: '角色不合法',
      err_status_invalid: '狀態不合法',
      err_cannot_disable_self: '不能停用當前登入的帳號',
      err_last_admin: '至少要保留一個可用管理員',
      err_nothing_to_update: '沒有需要修改的內容',
      err_unauthorized: '未授權，請先登入員工端',
      err_invalid_number: '只能錄入 1-8 的整數',
      err_already_locked: '本輪數字已鎖定為 {number}，不能重複錄入；如需繼續請開始新一輪',

      /* 對賬歸檔（不含積分） */
      archiveTitle: '當日對賬',
      archiveTip: '按鎖定時間統計 · 歸檔只增不改 · 不含積分',
      archiveSessions: '場次',
      archiveRounds: '已歸檔輪次',
      archiveMembers: '參與人數(去重)',
      exportDetail: '競猜明細 CSV',
      exportRound: '輪次核對 CSV',
      toastExportStarted: '正在生成 CSV…',
      toastArchiveFailed: '已鎖定，但歸檔寫入失敗，請稍後重試或聯絡技術人員',
      err_archive_write_failed: '本輪尚未成功歸檔，暫不能開始新一輪，請稍後重試',
      err_bad_date_range: '日期格式不正確（應為 YYYY-MM-DD）',

      /* 場次管理（切換在員工端；新建 / 關閉 / 大屏 / 對賬在管理界面 /admin） */
      sessionLabel: '當前場次',
      sessionSwitch: '切換場次',
      sessionCreate: '新建場次',
      sessionClose: '關閉場次',
      sessionPickTitle: '選擇場次',
      sessionListHint: '最多同時進行 4 場；切換只影響你自己的員工端，不會打擾其他場次。',
      sessionCancelSwitch: '取消切換',
      sessionNoOpen: '當前沒有可切換的場次',
      sessionNamePlaceholder: '場次名稱（留空自動命名）',
      sessionCreateOk: '新建場次',
      sessionEmpty: '當前沒有進行中的場次，請到管理界面新建一個。',
      sessionPlayersCount: '{n} 人',
      sessionStatusOpen: '進行中',
      sessionStatusClosed: '已關閉',
      toastSessionCreated: '已創建並切換到「{name}」',
      toastSessionSwitched: '已切換到「{name}」',
      toastSessionClosed: '場次「{name}」已關閉',
      modalCloseSessionTitle: '關閉場次',
      modalCloseSessionBody: '「<b>{name}</b>」將被關閉：該場次的玩家端會立即斷開且不能再入場，本輪不再開獎；已產生的數據保留可回看。',
      modalCloseSessionOk: '確認關閉',
      err_session_not_found: '場次不存在或已被移除',
      err_session_closed: '該場次已關閉，不能再操作',
      err_session_limit: '最多同時進行 {max} 個場次，請先關閉一個',
      err_session_already_closed: '該場次已經關閉',
      err_session_name_too_long: '場次名稱過長（最多 {maxLen} 個字）',
      sessionSeatsBtn: '席位設定',
      seatConfigTitle: '設定參與人數',
      seatConfigBody: '目前 {seatCount} 個席位，已佔用 {occupied} 個。已佔用的席位不能縮出範圍。',
      seatConfigPlaceholder: '參與人數（1-64）',
      seatConfigOk: '儲存',
      seatConfigSaved: '已設定為 {n} 人',
      seatConfigInvalid: '請輸入 1-64 的整數',
      adminSeatCreateBody: '本場參與人數（= 席位數，1-64）。建立後仍可在場次條調整。',
      sessionSeatsMeta: '席位 {used}/{total}',
      err_seat_count_below_occupied: '不能少於已佔用的最大席位號 {maxOccupied}（目前已佔用 {occupied} 個）',
      err_invalid_seat_count: '參與人數必須是 {min}-{max} 的整數',

      /* 管理界面 /admin */
      adminEntry: '管理',
      adminTag: '管理',
      adminGoCreate: '前往管理界面',
      adminToStaff: '返回工作台',
      adminBack: '返回',
      adminArchiveDesc: '當日場次 / 歸檔輪次 / 參與人數，導出對賬 CSV',
      adminBigscreenDesc: '新視窗打開當前場次的實時大屏',
      adminCreateDesc: '最多同時 4 場，新場次自動切換給你',
      adminCloseDesc: '關閉後玩家端立即斷開，數據保留可回看',
      adminNeedSession: '請先新建場次，或切換到一個進行中的場次',
      adminAccountDesc: '建員工帳號、設獨立密碼、停用與改密',
      adminAuditDesc: '誰登入、誰鎖定、誰導出，按天查看與導出',
      adminPrizeDesc: '按結果配置玩家端獎品文案（簡繁英三語），儲存後即時生效',

      /* ---- 獎品設置（三類結果各一份文案） ---- */
      prizeTitle: '獎品設置',
      prizeHint: '數字與單雙是兩次獨立猜測，按四種組合各配一份文案：都中 / 只中數字 / 只中單雙 / 都沒中。某一檔留空時玩家端顯示系統預設文案。',
      ruleVersionLab: '當前規則版本',
      ruleVersionHint: '儲存後僅對之後新建的場次生效，正在進行的場次不受影響',
      prizeTierBoth: '數字和單雙都中',
      prizeTierBothSub: '兩項全對',
      prizeTierNumber: '只中數字',
      prizeTierNumberSub: '數字對、單雙不對',
      prizeTierOddeven: '只中單雙',
      prizeTierOddevenSub: '單雙對、數字不對',
      prizeTierMiss: '未猜中',
      prizeTierMissSub: '兩項都沒中',
      prizeNameLab: '獎品名稱',
      prizeNamePh: '例如：羊絨圍巾一條',
      prizeDescLab: '獎品說明',
      prizeDescPh: '例如：憑本頁面到前台領取，當日有效',
      pzLangZhCN: '簡體中文',
      pzLangZhHK: '繁體中文',
      pzLangEnUS: 'English',
      prizeLangHint: '每一檔獎品都要按簡體中文、繁體中文、英文分別填寫；玩家端按自己選擇的語言顯示對應文案，缺哪一種語言就會回退到其他語言，所以三種語言都要填。',
      prizeNeedAllLangs: '「{tier}」的{field}未填 {langs}：同一檔的文案三種語言要一起填（說明可以整檔留空，但不能只填一部分）',
      prizeSave: '儲存配置',
      prizeSaved: '獎品配置已儲存',
      prizeLoadFail: '讀取獎品配置失敗，請重試',
      prizeSaveFail: '儲存失敗，請重試',

      /* 全員額外獎勵配置 */
      bonusTitle: '全員額外獎勵',
      bonusSub: '開獎數字命中下方特殊數字時，全員（含未猜中者）額外獲得一份獎品；只觸發一次',
      bonusNumberLab: '特殊數字（開獎命中即全員加獎）',
      bonusNumberOff: '不啟用',
      bonusSaveFail: '額外獎品儲存失敗，請重試',

      /* ---- 員工帳號 ---- */
      accountTitle: '員工帳號',
      accountAdd: '新建帳號',
      accountEmpty: '還沒有員工帳號',
      accountColUser: '帳號',
      accountColRole: '角色',
      accountColStatus: '狀態',
      accountColLast: '最近登入',
      accountStatusActive: '啟用',
      accountStatusDisabled: '已停用',
      accountRoleStaff: '員工',
      accountRoleAdmin: '管理員',
      accountCreateTitle: '新建員工帳號',
      accountCreateHint: '帳號 2–32 位（字母/數字/點/下劃線/短橫）；密碼至少 6 位',
      accountUserPh: '帳號，如 mary',
      accountNamePh: '顯示名（可選）',
      accountPwdPh: '登入密碼',
      accountRoleLabel: '角色',
      accountCreateOk: '創建',
      accountSetPwd: '重置密碼',
      accountSetPwdTitle: '重置密碼',
      accountSetPwdHint: '重置後該帳號的所有登入立即失效，需用新密碼重新登入',
      accountDisable: '停用',
      accountEnable: '啟用',
      accountSelf: '當前登入',
      accountNever: '從未登入',

      /* ---- 操作日誌 ---- */
      auditTitle: '操作日誌',
      auditEmpty: '當天沒有操作記錄',
      auditExport: '導出日誌 CSV',
      auditCount: '共 {n} 條',
      action_login: '登入',
      action_login_failed: '登入失敗',
      action_logout: '退出',
      action_session_create: '新建場次',
      action_session_select: '切換場次',
      action_session_close: '關閉場次',
      action_round_lock: '鎖定開獎',
      action_round_reset: '新一輪',
      action_export_archive: '導出對賬',
      action_export_audit: '導出日誌',
      action_account_create: '創建帳號',
      action_account_update: '修改帳號',
      action_account_password: '重置密碼',
      action_archive_sync: '歸檔補齊',
      action_prize_config: '獎品設置',
      action_bonus_config: '額外獎品設置',
      action_switch_denied: '切換口令錯誤',
      toastAccountCreated: '已創建帳號 {name}',
      toastAccountUpdated: '已更新帳號',
      toastPwdReset: '密碼已重置，該帳號需重新登入',
      toastAuditExported: '正在導出日誌…',

      /* ================= 玩家端 ================= */
      p_title: '羊多一點',
      p_tag: '玩家端',
      p_logout: '登出',
      p_round: '第 {n} 輪',
      p_inProgress: ' · 進行中',
      p_locked: ' · 已開獎',
      p_st_unreg: '未登記 · 待掃碼',
      p_st_ready: '已登記 · 待預測',
      p_st_prize: '已登錄 · 等待開始',
      p_st_wait: '已預測 · 等待開獎',
      p_st_expired: '已截止 · 等待開獎',
      p_st_done: '已出結果',
      p_st_seat: '待選席位',

      p_seatTitle: '選擇席位',
      p_seatHint: '請選擇你所在的席位。同一台裝置本場只需選擇一次，換輪次不用重選。',
      p_seatLoading: '正在讀取席位…',
      p_seatFree: '空閒',
      p_seatOccupied: '已佔用',
      p_seatMine: '我的席位',
      p_seatNo: '席位 {n}',
      p_seatJoined: '已加入 {n} 號席位',
      p_seatFail: '選座失敗，請重試或聯絡工作人員',

      p_scanTitle: '掃描我的二維碼',
      p_openCam: '打開相機掃描',
      p_camTip: '識別中…',
      p_camStarting: '正在啟動相機…',
      p_camDenied: '相機權限被拒絕，請在瀏覽器設定中允許訪問相機，或改用下方手動輸入',
      p_camNotFound: '未偵測到相機裝置，請改用下方手動輸入',
      p_camBusy: '相機被其他應用程式佔用，請關閉後重試，或改用手動輸入',
      p_camUnavailable: '相機掃描不可用，請改用下方手動輸入',
      p_camSwitch: '切換鏡頭',
      p_camSwitchOnlyOne: '當前裝置無可切換的鏡頭',
      p_camSwitchFail: '切換鏡頭失敗，已保留原鏡頭',
      p_manualSummary: '手動輸入會員號碼',
      p_manualPlaceholder: '會員號碼',
      p_manualBtn: '提交識別',

      p_predTitle: '提交預測',
      p_predBtn: '確認提交',
      p_oeCol: '單雙',
      p_numCol: '數字',

      /* 下注倒數（頂部） */
      p_betLabel: '下注倒數',
      p_betUnit: '秒',
      p_betClosed: '已截止',
      p_betExpiredHint: '本輪下注已截止，未提交的選擇不再受理。',
      p_autoSubmitted: '倒數結束，已自動提交你的選擇',
      p_notSelected: '未選',
      p_selAny: '請至少選擇單雙或數字中的一項',

      p_waitTitle: '已提交 · 等待工作人員開獎',
      p_waitHint: '工作人員確認前不會公布數字，請耐心等待～',
      p_waitExpiredTitle: '已截止 · 等待工作人員開獎',
      p_waitExpiredHint: '倒數結束時未提交，本輪視為未參賽；結果公布後可在本頁查看。',

      p_resultLab: '本輪開獎數字',
      p_oePred: '單雙預測',
      p_numPred: '數字預測',
      p_resultHint: '等待工作人員開始新一輪。',
      p_guessOE: '猜「{x}」→ {r}',
      p_hitYes: '✓ 命中',
      p_hitNo: '✗ 未中',

      /* 結果獎品（四檔，文案由管理介面配置；未配置時不顯示獎品卡） */
      p_prizeLab: '本輪獎品',
      p_prizeTierBoth: '數字和單雙都中',
      p_prizeTierNumber: '只中數字',
      p_prizeTierOddeven: '只中單雙',
      p_prizeTierMiss: '未猜中',

      /* 全員額外獎勵（命中特殊數字時觸發，獨立於個人檔位） */
      p_bonusTier: '全員額外獎勵',
      p_bonusDefTitle: '本輪命中幸運數字，全員額外獲得一份獎品！',

      p_welcome: '歡迎回來，{n}！',
      p_manualEmpty: '請輸入二維碼內容或編號',
      p_scanNetErr: '網絡異常，請重試',
      p_scanFail: '識別失敗',
      p_selOddEven: '請先選擇「單」或「雙」',
      p_selNum: '請再選一個 1-8 的數字',
      p_predSubmitting: '預測已提交，等待開獎！',
      p_predSubmitFail: '提交失敗',
      p_predClosed: '本輪已鎖定，無法提交',
      p_err_bet_closed: '本輪下注已截止',
      p_err_pick_incomplete: '請至少選擇單雙或數字中的一項',
      p_logoutConfirm: '確認登出？將清除本機身份，需重新掃碼。',
      p_loggedOut: '已登出',

      /* 登入後規則介紹（10 秒自動關閉） */
      p_rulesTitle: '玩法說明',
      p_rule1: '掃描會員碼完成登記，即進入本場',
      p_rule2: '先猜本輪開獎數字是「單」還是「雙」',
      p_rule3: '再猜一個 1-8 的數字；兩項可以只選一項，登記後 30 秒內提交，逾時按已選內容自動提交',
      p_rule4: '鎖定數字後立即公佈結果，命中按規則派彩',
      p_rulesTap: '點擊任意位置立即開始',
      p_rulesCountdown: '{n} 秒後自動關閉',

      /* 獎品頁（規則之後、本局開始之前） */
      p_prizePageTitle: '本場獎品',
      p_prizeLimit: '限時 {n} 秒',
      p_prizeBonusHint: '若結果是 {n} 隻羊時，當局參加者可額外獲得 {prize}',
      p_prizeWaiting: '等待工作人員開始本局…',
      p_prizeWaitHint: '本局開始後會自動進入提交預測，請留在本頁面等候。',
      p_prizeEmpty: '本場獎品還在準備中',
      p_roundStarted: '本局已開始，請提交你的預測！',

      /* 場次選擇 */
      p_sessionLabel: '場次',
      p_pickTitle: '選擇場次',
      p_pickHint: '選擇你所在的場次需輸入場次口令；選錯場次看不到本場的開獎結果。',
      p_noSession: '當前沒有可參與的場次，請等待工作人員開啟',
      p_switchSession: '切換場次',
      p_sessionClosed: '本場次已結束，請重新選擇場次',
      p_cancelSwitch: '取消切換',
      p_cancel: '取消',
      p_needPw: '多個場次同時進行，請選擇場次並輸入口令',
      p_pwTitle: '輸入場次口令',
      p_pwPlaceholder: '場次口令',
      p_pwConfirm: '確認',
      p_pwHint: '口令由工作人員提供；驗證通過後本機將固定在該場次，刷新或重開頁面無需再次輸入。',
      p_toast_sessionIn: '已進入「{name}」，如需切換需重新驗證口令',
      p_err_pw_empty: '請輸入場次口令',
      p_err_pw_fail: '口令錯誤，請向工作人員確認',
      p_err_need_unlock: '場次驗證已失效，請重新選擇場次並輸入口令',

      p_err_bad_request: '請求格式錯誤',
      p_err_scan_empty: '二維碼內容為空，請重新掃描',
      p_err_scan_too_long: '二維碼內容超長（>{maxLen} 字符），無法登記',
      p_err_scan_locked: '本輪已開獎，新二維碼無法入場，請等待工作人員開始新一輪',
      p_err_round_not_started: '本局還沒開始，暫時無法登記，請稍候',
      p_err_predict_not_scanned: '請先掃描你的二維碼',
      p_err_predict_closed: '本輪已開獎，預測已截止',
      p_err_predict_duplicate: '你已提交過預測，不能重複提交或修改',
      p_err_predict_invalid_oe: '請選擇「單」或「雙」',
      p_err_predict_invalid: '數字預測必須是 1-8 的整數',
      p_err_session_not_found: '場次不存在，請重新選擇',
      p_err_session_closed: '該場次已結束，請選擇其他場次',
      p_err_session_locked: '本機已綁定其他場次，如需切換請重新驗證口令',
      p_err_session_need_unlock: '請先輸入場次口令',
      p_err_player_wrong_password: '場次口令錯誤，請向工作人員確認',
      p_err_player_too_many_attempts: '口令錯誤次數過多，請 {retryAfter} 秒後再試',
      p_err_unlock_password_required: '該場次需要口令才能進入',
      p_err_seat_required: '請先選擇席位',
      p_err_seat_taken: '該席位剛被佔用，請另選一個',
      p_err_seat_invalid: '席位號不合法',
      p_err_seat_out_of_range: '該席位不存在，請重新選擇',
      p_err_device_invalid: '裝置標識無效，請重新整理頁面再試',
      p_err_member_other_seat: '你本輪已在 {seatNo} 號席位登記，請回到該席位',
      p_err_seat_member_conflict: '該席位本輪已有其他玩家，請讓原玩家先登出'
    },

    'en-US': {
      /* ================= Staff Console ================= */
      brand: 'GOAT More',
      staffTag: 'Staff Console',

      loginTitle: 'Staff Login',
      adminLoginTitle: 'Administrator sign-in',
      userPlaceholder: 'Account',
      pwdPlaceholder: 'Password',
      unlock: 'Sign in',
      roleAdmin: 'Admin',
      errEmptyUser: 'Please enter your account',
      errEmptyPwd: 'Please enter the password',
      errEmptyUser: 'Please enter the staff account',
      switchPwdTitle: 'Switch session',
      switchPwdBody: 'Enter the session-switch passcode',
      switchPwdOk: 'Switch',
      errLoginFailed: 'Login failed',
      errAdminOnly: 'Administrator account required — please sign in as an admin',
      errNetRetry: 'Network error, please retry',
      errSessionExpired: 'Session expired, please log in again',

      roundInfo: 'Round {round}',
      roundLocked: 'Drawn',
      roundOngoing: 'In progress',
      statusLocked: 'Confirmed',
      statusInput: 'Pending entry',

      overview: 'This Round',
      cntReg: 'Scanned players',
      cntPred: 'Predictions submitted',
      ovVetNew: 'Returning / new',

      playerListTitle: 'Players This Round',
      plistCount: '{total} total · {new} new / {vet} returning',
      tagVet: 'Returning',
      tagNew: 'New',
      noPlayerYet: 'No player has scanned in yet',

      inputTitle: 'Enter This Round\'s Number',
      selPreview: 'Selected number',
      confirmLock: 'Confirm & Lock Number',
      errPickNumber: 'Please tap a number from 1 to 8 first',

      /* Custom confirm modal */
      modalCancelText: 'Cancel',
      modalUnpredictedTitle: 'Players still unpredicted',
      modalUnpredictedBody: '<b>{count}</b> player(s) have not submitted their prediction yet.',
      modalDraftNote: '<b>{count}</b> picked but did not confirm — they will not count once locked.',
      modalUnpredictedOk: 'Settle anyway',
      modalConfirmTitle: 'Confirm this round',
      modalConfirmBody: 'This round\'s number is "<b>{number}</b>". It will be locked and drawn immediately, and cannot be changed.',
      modalConfirmOk: 'Confirm & Lock',
      modalResetTitle: 'Start new round',
      modalResetBody: 'This round\'s registrations and predictions will be cleared; players must register again.',
      modalResetOk: 'Start new round',
      toastLocked: 'Locked. This round\'s number: {number}',
      errConfirmFailed: 'Confirmation failed',

      lockedBanner: '✓ Number confirmed & locked',
      staffBonusTriggered: 'Special number hit — all-participant bonus triggered',
      // Staff-side round countdown (same window as the player timer, ticks from round start)
      rndTimerLab: 'Round ends in',
      rndTimerUnit: 's',
      rndTimerClosed: 'Closed',
      rndTimerWaiting: 'Waiting',
      resetRound: 'Start New Round',
      toastNewRound: 'Entered round {round}, awaiting entry',
      startTitle: 'Start This Round',
      startRound: 'Start This Round',
      startRoundDone: 'Round started',
      startStateOn: 'In progress',
      startStateOff: 'Not started',
      startHint: 'Once started, every logged-in player moves to prediction at the same time and the countdown begins.',
      modalStartTitle: 'Start This Round',
      modalStartBody: 'All logged-in players will move to prediction at once and the countdown starts now. Start?',
      modalStartOk: 'Start',
      toastRoundStarted: 'Round {round} started — countdown running',
      errRoundAlreadyLocked: 'This round has already been drawn — start a new round first',
      errOpFailed: 'Operation failed',
      noPlayerReg: 'No players registered this round',

      thPlayer: 'Player',
      thOddEven: 'Odd/Even',
      thNumber: 'Number',
      thOddEvenResult: 'Odd/Even',
      thNumberResult: 'Number',
      hit: 'Hit',
      miss: 'Miss',
      odd: 'Odd',
      even: 'Even',
      /* Board plates mirror the reference pad: "Odd sheep (1,3,5,7)" */
      oeOddName: 'Odd',
      oeEvenName: 'Even',
      oeOddNums: '1,3,5,7',
      oeEvenNums: '2,4,6,8',
      /* Unit suffix for the number keys; empty in English */
      sheepUnit: '',

      /* Live big screen */
      bs_tag: 'Live board',
      bs_open: 'Board',
      bs_gateTitle: 'Open the live board',
      bs_gateHint: 'The board shows every player\'s current pick. Staff only.',
      bs_user: 'Staff account',
      bs_pwd: 'Staff password',
      bs_enter: 'Open',
      bs_session: 'Session',
      bs_round: 'Round {n}',
      bs_locked: 'Drawn',
      bs_live: 'Live',
      bs_total: 'Players',
      bs_picked: 'Confirmed',
      bs_draft: 'Pending',
      bs_unpicked: 'No pick',
      bs_waiting: 'Waiting for players to scan…',
      bs_statePicked: 'Confirmed',
      bs_stateDraft: 'Picked, unconfirmed',
      bs_stateUnpicked: 'No pick',
      bs_seat: 'VIP {n}',
      bs_vet: 'Returning',
      bs_draw: 'Drawn number',
      bs_drawing: 'Not drawn',
      bs_events: 'Recent activity',
      bs_evJoin: 'joined',
      bs_evPick: 'picked',
      bs_evChange: 'changed',
      bs_evLeave: 'left',
      bs_evRound: 'New round',
      bs_logout: 'Exit board',
      bs_noSession: 'No session running',
      bs_unauthorized: 'The board requires staff access',
      bs_expired: 'Session expired, please enter the password again',
      bs_hit: 'Hit',
      bs_prizeBonus: 'Bonus for all',
      bs_langSwitch: 'Switch to {lang}',

      connLost: '⚠ Connection lost, retrying…',
      logout: 'Log out',
      toastNumberLocked: 'Number locked: {number}, players have been updated',

      err_bad_request: 'Malformed request',
      err_too_many_attempts: 'Too many attempts, please retry in {retryAfter} seconds',
      err_wrong_password: 'Incorrect password',
      err_username_required: 'Please enter your account',
      err_account_disabled: 'This account is disabled — contact an administrator',
      err_staff_wrong_password: 'Wrong session-switch passcode',
      err_staff_session_password_required: 'Enter the session-switch passcode',
      err_staff_too_many_attempts: 'Too many wrong passcodes, try again later',
      err_username_invalid: 'Invalid account format (2–32 chars: letters/digits/._-)',
      err_username_taken: 'That account already exists',
      err_account_not_found: 'Account not found',
      err_password_too_short: 'Password must be at least 6 characters',
      err_password_too_long: 'Password must be at most 64 characters',
      err_password_too_weak: 'Password cannot be the same as the account name',
      err_role_invalid: 'Invalid role',
      err_status_invalid: 'Invalid status',
      err_cannot_disable_self: 'You cannot disable the account you are signed in with',
      err_last_admin: 'At least one active administrator must remain',
      err_nothing_to_update: 'Nothing to update',
      err_unauthorized: 'Unauthorized, please log in to the staff console first',
      err_invalid_number: 'Please enter an integer from 1 to 8',
      err_already_locked: 'This round\'s number is already locked to {number}; start a new round to continue',

      /* Archive & reconciliation (no points) */
      archiveTitle: 'Daily reconciliation',
      archiveTip: 'Counted by lock time · append-only · no points',
      archiveSessions: 'Sessions',
      archiveRounds: 'Archived rounds',
      archiveMembers: 'Players (unique)',
      exportDetail: 'Guesses CSV',
      exportRound: 'Rounds CSV',
      toastExportStarted: 'Generating CSV…',
      toastArchiveFailed: 'Locked, but the archive write failed. Retry later or contact support',
      err_archive_write_failed: 'This round is not archived yet; cannot start a new round. Please retry',
      err_bad_date_range: 'Invalid date (expected YYYY-MM-DD)',

      /* Session management (switch lives in the console; new/close/board/reconciliation in /admin) */
      sessionLabel: 'Current session',
      sessionSwitch: 'Switch session',
      sessionCreate: 'New session',
      sessionClose: 'Close session',
      sessionPickTitle: 'Choose session',
      sessionListHint: 'Up to 4 sessions at a time. Switching only affects your own console.',
      sessionCancelSwitch: 'Cancel',
      sessionNoOpen: 'No session available to switch to',
      sessionNamePlaceholder: 'Session name (leave empty to auto-name)',
      sessionCreateOk: 'Create session',
      sessionEmpty: 'No active session right now. Create one in the admin console.',
      sessionPlayersCount: '{n} players',
      sessionStatusOpen: 'Live',
      sessionStatusClosed: 'Closed',
      toastSessionCreated: 'Created and switched to "{name}"',
      toastSessionSwitched: 'Switched to "{name}"',
      toastSessionClosed: 'Session "{name}" closed',
      modalCloseSessionTitle: 'Close session',
      modalCloseSessionBody: 'Session "<b>{name}</b>" will be closed: its players are disconnected immediately and can no longer join, and this round will not be drawn. Existing data is kept for review.',
      modalCloseSessionOk: 'Close session',
      err_session_not_found: 'Session not found or already removed',
      err_session_closed: 'This session is closed and cannot be modified',
      err_session_limit: 'Up to {max} sessions at a time; close one first',
      err_session_already_closed: 'This session is already closed',
      err_session_name_too_long: 'Session name is too long (max {maxLen} characters)',
      sessionSeatsBtn: 'Seats',
      seatConfigTitle: 'Participant limit',
      seatConfigBody: 'Currently {seatCount} seats, {occupied} occupied. Occupied seats cannot be dropped from the range.',
      seatConfigPlaceholder: 'Participants (1-64)',
      seatConfigOk: 'Save',
      seatConfigSaved: 'Set to {n} participants',
      seatConfigInvalid: 'Enter an integer from 1 to 64',
      adminSeatCreateBody: 'Participants for this session (= seats, 1-64). You can adjust it later from the session bar.',
      sessionSeatsMeta: 'Seats {used}/{total}',
      err_seat_count_below_occupied: 'Cannot be lower than the highest occupied seat number {maxOccupied} ({occupied} occupied)',
      err_invalid_seat_count: 'Participants must be an integer from {min} to {max}',

      /* Admin console /admin */
      adminEntry: 'Admin',
      adminTag: 'Admin',
      adminGoCreate: 'Open admin console',
      adminToStaff: 'Back to console',
      adminBack: 'Back',
      adminArchiveDesc: 'Sessions, archived rounds, players, and reconciliation CSV',
      adminBigscreenDesc: 'Open the live board for the current session in a new window',
      adminCreateDesc: 'Up to 4 at a time; the new session switches to you',
      adminCloseDesc: 'Players disconnect immediately; data is kept for review',
      adminNeedSession: 'Create a session, or switch to one that is live',
      adminAccountDesc: 'Create staff accounts with their own passwords; disable or reset',
      adminAuditDesc: 'Who signed in, locked, or exported — view and export by day',
      adminPrizeDesc: 'Configure prize copy per outcome in three languages; live right after saving',

      /* ---- Prize settings (one copy per outcome tier) ---- */
      prizeTitle: 'Prizes',
      prizeHint: 'Number and odd/even are separate guesses — one copy per combination: both / number only / odd/even only / no hit. Leave a tier empty to use the built-in default copy.',
      ruleVersionLab: 'Current rules version',
      ruleVersionHint: 'Applies to sessions created after saving; running sessions keep their version',
      prizeTierBoth: 'Number + Odd/Even',
      prizeTierBothSub: 'Both guesses correct',
      prizeTierNumber: 'Number only',
      prizeTierNumberSub: 'Number correct, odd/even wrong',
      prizeTierOddeven: 'Odd/Even only',
      prizeTierOddevenSub: 'Odd/even correct, number wrong',
      prizeTierMiss: 'No hit',
      prizeTierMissSub: 'Neither correct',
      prizeNameLab: 'Prize name',
      prizeNamePh: 'e.g. Wool scarf',
      prizeDescLab: 'Prize note',
      prizeDescPh: 'e.g. Show this page at the counter, valid today',
      pzLangZhCN: 'Simplified Chinese',
      pzLangZhHK: 'Traditional Chinese',
      pzLangEnUS: 'English',
      prizeLangHint: 'Every prize needs copy in Simplified Chinese, Traditional Chinese and English. The player app shows the copy matching the player\'s language and falls back to another one when it is missing — so fill in all three.',
      prizeNeedAllLangs: '"{tier}" — {field} is missing {langs}. All three languages must be filled together (a note may be left empty in every language, but not in only some).',
      prizeSave: 'Save',
      prizeSaved: 'Prize settings saved',
      prizeLoadFail: 'Failed to load prize settings',
      prizeSaveFail: 'Save failed, try again',

      /* All-participant bonus config */
      bonusTitle: 'Bonus for everyone',
      bonusSub: 'When the draw hits the special number below, every participant (even those who missed) gets an extra prize; triggers only once',
      bonusNumberLab: 'Special number (triggers bonus on hit)',
      bonusNumberOff: 'Disabled',
      bonusSaveFail: 'Failed to save bonus prize',

      /* ---- Staff accounts ---- */
      accountTitle: 'Staff accounts',
      accountAdd: 'New account',
      accountEmpty: 'No staff accounts yet',
      accountColUser: 'Account',
      accountColRole: 'Role',
      accountColStatus: 'Status',
      accountColLast: 'Last login',
      accountStatusActive: 'Active',
      accountStatusDisabled: 'Disabled',
      accountRoleStaff: 'Staff',
      accountRoleAdmin: 'Admin',
      accountCreateTitle: 'New staff account',
      accountCreateHint: 'Account 2–32 chars (letters/digits/._-); password at least 6 chars',
      accountUserPh: 'Account, e.g. mary',
      accountNamePh: 'Display name (optional)',
      accountPwdPh: 'Login password',
      accountRoleLabel: 'Role',
      accountCreateOk: 'Create',
      accountSetPwd: 'Reset password',
      accountSetPwdTitle: 'Reset password',
      accountSetPwdHint: 'All current logins of this account stop working immediately',
      accountDisable: 'Disable',
      accountEnable: 'Enable',
      accountSelf: 'You',
      accountNever: 'Never',

      /* ---- Audit log ---- */
      auditTitle: 'Audit log',
      auditEmpty: 'No activity on this day',
      auditExport: 'Export log CSV',
      auditCount: '{n} entries',
      action_login: 'Sign in',
      action_login_failed: 'Sign-in failed',
      action_logout: 'Sign out',
      action_session_create: 'Create session',
      action_session_select: 'Switch session',
      action_session_close: 'Close session',
      action_round_lock: 'Lock draw',
      action_round_reset: 'New round',
      action_export_archive: 'Export reconciliation',
      action_export_audit: 'Export audit log',
      action_account_create: 'Create account',
      action_account_update: 'Update account',
      action_account_password: 'Reset password',
      action_archive_sync: 'Archive sync',
      action_prize_config: 'Prize settings',
      action_bonus_config: 'Bonus prize settings',
      action_switch_denied: 'Wrong switch passcode',
      toastAccountCreated: 'Account {name} created',
      toastAccountUpdated: 'Account updated',
      toastPwdReset: 'Password reset — that account must sign in again',
      toastAuditExported: 'Exporting audit log…',

      /* ================= Player ================= */
      p_title: 'GOAT More',
      p_tag: 'Player',
      p_logout: 'Log out',
      p_round: 'Round {n}',
      p_inProgress: ' · In progress',
      p_locked: ' · Result out',
      p_st_unreg: 'Not registered · Scan',
      p_st_ready: 'Registered · Predict',
      p_st_prize: 'Logged in · Waiting to start',
      p_st_wait: 'Predicted · Waiting',
      p_st_expired: 'Closed · Waiting',
      p_st_done: 'Result out',
      p_st_seat: 'Pick a seat',

      p_seatTitle: 'Choose a seat',
      p_seatHint: 'Pick the seat you are sitting at. This device only needs to choose once per session — round changes keep the same seat.',
      p_seatLoading: 'Loading seats…',
      p_seatFree: 'Free',
      p_seatOccupied: 'Taken',
      p_seatMine: 'My seat',
      p_seatNo: 'Seat {n}',
      p_seatJoined: 'Joined seat {n}',
      p_seatFail: 'Could not take the seat. Try again or ask staff.',

      p_scanTitle: 'Scan my QR code',
      p_openCam: 'Open camera to scan',
      p_camTip: 'Scanning…',
      p_camStarting: 'Starting camera…',
      p_camDenied: 'Camera permission denied. Allow camera access in browser settings, or enter manually below',
      p_camNotFound: 'No camera device found. Please enter manually below',
      p_camBusy: 'Camera is in use by another app. Close it and retry, or enter manually',
      p_camUnavailable: 'Camera scanning unavailable. Please enter manually below',
      p_camSwitch: 'Switch camera',
      p_camSwitchOnlyOne: 'No switchable camera on this device',
      p_camSwitchFail: 'Failed to switch camera, previous lens kept',
      p_manualSummary: 'Enter ID manually',
      p_manualPlaceholder: 'Enter ID',
      p_manualBtn: 'Submit',

      p_predTitle: 'Place your prediction',
      p_predBtn: 'Confirm & submit',
      p_oeCol: 'Odd/Even',
      p_numCol: 'Number',

      /* Betting countdown (top bar) */
      p_betLabel: 'Betting closes in',
      p_betUnit: 's',
      p_betClosed: 'Closed',
      p_betExpiredHint: 'Betting has closed — unsubmitted picks are no longer accepted.',
      p_autoSubmitted: 'Time is up — your pick was submitted automatically',
      p_notSelected: 'Not picked',
      p_selAny: 'Pick at least one: Odd/Even or a number',

      p_waitTitle: 'Submitted · Waiting for staff to draw',
      p_waitHint: 'The number stays hidden until staff confirms. Please wait～',
      p_waitExpiredTitle: 'Closed · Waiting for staff to draw',
      p_waitExpiredHint: 'Nothing was submitted before the deadline, so this round does not count. The result will appear here.',

      p_resultLab: 'This round\'s number',
      p_oePred: 'Odd/Even guess',
      p_numPred: 'Number guess',
      p_resultHint: 'Wait for staff to start a new round.',
      p_guessOE: 'Guessed "{x}" → {r}',
      p_hitYes: '✓ Hit',
      p_hitNo: '✗ Miss',

      /* Result prize (four tiers, copy configured in admin; card hidden when unset) */
      p_prizeLab: 'Prize',
      p_prizeTierBoth: 'Number + Odd/Even hit',
      p_prizeTierNumber: 'Number only',
      p_prizeTierOddeven: 'Odd/Even only',
      p_prizeTierMiss: 'No hit',

      /* All-participant bonus (triggered on the special number, independent of personal tier) */
      p_bonusTier: 'Bonus for everyone',
      p_bonusDefTitle: 'Lucky number hit — everyone gets a bonus prize!',

      p_welcome: 'Welcome back, {n}!',
      p_manualEmpty: 'Enter QR content or ID',
      p_scanNetErr: 'Network error, try again',
      p_scanFail: 'Recognition failed',
      p_selOddEven: 'Choose "Odd" or "Even" first',
      p_selNum: 'Choose a number from 1-8',
      p_predSubmitting: 'Prediction submitted, waiting for draw!',
      p_predSubmitFail: 'Submit failed',
      p_predClosed: 'This round is locked',
      p_err_bet_closed: 'Betting has closed for this round',
      p_err_pick_incomplete: 'Pick at least one: Odd/Even or a number',
      p_logoutConfirm: 'Log out? This clears your local identity and requires re-scanning.',
      p_loggedOut: 'Logged out',

      /* Rules shown after sign-in (auto-close in 10s) */
      p_rulesTitle: 'How to Play',
      p_rule1: 'Scan your member code to register for this session',
      p_rule2: 'Guess whether the winning number is Odd or Even',
      p_rule3: 'Then pick a number from 1-8 — either guess can be made alone; submit within 30s of registering, or your current pick is auto-submitted',
      p_rule4: 'Results will appear once staff lock in the winning number. Claim your prize according to the rules.',
      p_rulesTap: 'Tap anywhere to start now',
      p_rulesCountdown: 'Closes in {n}s',

      /* Prize page (after the rules, before the round starts) */
      p_prizePageTitle: "Prizes for this session",
      p_prizeLimit: 'Time limit: {n}s',
      p_prizeBonusHint: 'If the result is {n} sheep, participants can recieve additional {prize}',
      p_prizeWaiting: 'Waiting for staff to start this round…',
      p_prizeWaitHint: 'You will be moved to prediction automatically once the round starts — please stay on this page.',
      p_prizeEmpty: 'Prizes for this session are still being prepared',
      p_roundStarted: 'The round has started — submit your prediction now!',

      /* Session picker */
      p_sessionLabel: 'Session',
      p_pickTitle: 'Choose session',
      p_pickHint: 'Enter the session passcode to pick your session; the wrong session shows the wrong results.',
      p_noSession: 'No session available. Please wait for staff to open one',
      p_switchSession: 'Switch session',
      p_sessionClosed: 'This session has ended. Please choose another one',
      p_cancelSwitch: 'Cancel',
      p_cancel: 'Cancel',
      p_needPw: 'Several sessions are running — choose one and enter its passcode',
      p_pwTitle: 'Enter session passcode',
      p_pwPlaceholder: 'Session passcode',
      p_pwConfirm: 'Confirm',
      p_pwHint: 'Ask staff for the passcode. Once verified, this device stays on that session — no need to enter it again after refresh or reopen.',
      p_toast_sessionIn: 'Joined "{name}". Switching again requires the passcode',
      p_err_pw_empty: 'Please enter the session passcode',
      p_err_pw_fail: 'Wrong passcode. Please check with staff',
      p_err_need_unlock: 'Session verification expired — please choose again and enter the passcode',

      p_err_bad_request: 'Malformed request',
      p_err_scan_empty: 'QR content is empty, please scan again',
      p_err_scan_too_long: 'QR content is too long (>{maxLen} characters) to register',
      p_err_scan_locked: 'This round has been drawn; new QR codes cannot enter. Please wait for staff to start a new round',
      p_err_round_not_started: 'This round has not started yet — registering is not available, please wait',
      p_err_predict_not_scanned: 'Please scan your QR code first',
      p_err_predict_closed: 'This round has been drawn; predictions are closed',
      p_err_predict_duplicate: 'You have already submitted a prediction and cannot resubmit or change it',
      p_err_predict_invalid_oe: 'Please choose "Odd" or "Even"',
      p_err_predict_invalid: 'Number prediction must be an integer from 1 to 8',
      p_err_session_not_found: 'Session not found, please choose again',
      p_err_session_closed: 'This session has ended, please choose another one',
      p_err_session_locked: 'This device is bound to another session — re-enter the passcode to switch',
      p_err_session_need_unlock: 'Please enter the session passcode first',
      p_err_player_wrong_password: 'Wrong session passcode. Please check with staff',
      p_err_player_too_many_attempts: 'Too many wrong attempts. Try again in {retryAfter}s',
      p_err_unlock_password_required: 'This session requires a passcode',
      p_err_seat_required: 'Please choose a seat first',
      p_err_seat_taken: 'That seat was just taken — please choose another',
      p_err_seat_invalid: 'Invalid seat number',
      p_err_seat_out_of_range: 'That seat does not exist — please choose again',
      p_err_device_invalid: 'Device id is invalid — please reload the page',
      p_err_member_other_seat: 'You are already registered at seat {seatNo}; please go back to it',
      p_err_seat_member_conflict: 'Someone else is already playing at this seat; ask them to log out first'
    }
  };

  // 预设语言列表（顺序即切换顺序），首项为默认语言
  var LOCALE_ORDER = ['zh-HK', 'zh-CN', 'en-US'];
  var DEFAULT_LOCALE = LOCALE_ORDER[0];
  var STORAGE_KEY = 'oe_i18n_locale';
  // 页面允许的语言白名单（init 时用 locales 传入）。null = 不限，三种语言全开。
  // 只提供部分语言的页面（如大屏只做简繁）靠它把历史存档的其它语言挡在外面。
  var ALLOWED = null;
  var current = null;

  /** 当前页面可用的语言列表：白名单优先，否则为全部预设 */
  function pool() { return (ALLOWED && ALLOWED.length) ? ALLOWED : LOCALE_ORDER; }

  /** 该语言在本页是否可用（既要语言包存在，也要落在白名单内） */
  function isAvailable(loc) {
    if (!loc || !LOCALES[loc]) return false;
    return !ALLOWED || ALLOWED.indexOf(loc) >= 0;
  }

  function detectLocale() {
    var list = pool();
    var saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    if (isAvailable(saved)) return saved;
    var nav = (global.navigator && (global.navigator.language || global.navigator.userLanguage)) || '';
    // 优先精确匹配，再退化为主语言前缀（如 zh-HK → zh），都只在白名单里挑
    if (isAvailable(nav)) return nav;
    var main = String(nav).split('-')[0];
    for (var i = 0; i < list.length; i++) { if (list[i].indexOf(main) === 0) return list[i]; }
    return list[0] || DEFAULT_LOCALE;
  }

  function persist(loc) {
    try { localStorage.setItem(STORAGE_KEY, loc); } catch (e) { /* 隐私模式忽略 */ }
  }

  /** 取当前语言包 */
  function messages() { return LOCALES[current]; }

  /** 格式化：将 {key} 占位符替换为实参 */
  function format(tpl, args) {
    if (!args) return tpl;
    return String(tpl).replace(/\{(\w+)\}/g, function (_, k) {
      return (k in args) ? String(args[k]) : '{' + k + '}';
    });
  }

  /**
   * 翻译主入口：t('key') 或 t('key', {round: 2, number: 5})
   * 缺 key 时返回 key 本身，避免界面出现 undefined。
   */
  function t(key, args) {
    var dict = messages();
    var val = dict[key];
    if (val == null) return key;
    return format(val, args);
  }

  /**
   * 初始化：可覆盖默认 storage key（工作人员端与玩家端各自独立记忆语言）。
   * opts.locales 可选，传入本页允许的语言数组即可收窄白名单
   * （如大屏 ['zh-HK','zh-CN']：界面上只有简繁，历史存过的英文会被拉回默认中文）。
   * 必须在页面渲染前调用。返回当前语言。
   */
  function init(opts) {
    opts = opts || {};
    if (opts.storageKey) STORAGE_KEY = opts.storageKey;
    if (opts.locales && opts.locales.length) {
      var keep = [];
      for (var i = 0; i < opts.locales.length; i++) {
        var loc = opts.locales[i];
        if (LOCALES[loc] && keep.indexOf(loc) < 0) keep.push(loc);
      }
      if (keep.length) ALLOWED = keep;
    }
    current = detectLocale();
    document.documentElement.setAttribute('lang', current);
    // 存档里的语言如果被本页白名单挡掉了（如大屏以前存过 en-US），改写成生效值，
    // 免得每次进来都重算一遍；存档本来就空着的话不写，保持「没选过语言」的语义
    var saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    if (saved && saved !== current) persist(current);
    return current;
  }

  function setLocale(loc) {
    if (!isAvailable(loc)) return false;
    current = loc;
    persist(loc);
    var html = document.documentElement;
    html.setAttribute('lang', loc);
    // 触发自定义事件，供页面重新渲染动态文本
    html.dispatchEvent(new CustomEvent('locale-change', { detail: { locale: loc } }));
    return true;
  }

  function getLocale() { return current; }

  /** 返回「当前语言的下一个」语言（在本页白名单内循环），供语言切换按钮调用 */
  function nextLocale() {
    var list = pool();
    var i = list.indexOf(current);
    if (i < 0) return list[0] || DEFAULT_LOCALE;
    return list[(i + 1) % list.length];
  }

  /**
   * 翻译服务端错误码：t('err_' + code, args)，可加前缀（如玩家端 'p_err_'）。
   * 服务端返回结构化 code（如 wrong_password / unauthorized），
   * 客户端按当前语言翻译；无对应文案时退回 code 本身。
   */
  function errCode(code, args, prefix) {
    var p = prefix || 'err_';
    if (!code) return t('errConfirmFailed');
    var val = messages()[p + code];
    if (val == null) return code;
    return format(val, args);
  }

  // 页面渲染前未显式 init 时，用默认 key 初始化
  current = detectLocale();
  document.documentElement.setAttribute('lang', current);

  global.I18N = {
    init: init,
    t: t,
    setLocale: setLocale,
    getLocale: getLocale,
    nextLocale: nextLocale,
    errCode: errCode
  };
})(window);
