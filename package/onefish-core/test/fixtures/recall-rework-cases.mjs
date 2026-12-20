/**
 * ADR-0012 记忆召回重做：离线回放 / 回归坏例集（>= 60 条）。
 *
 * 只用合成 fixture，不拷贝真实记忆正文；真实数据只在本地临时快照上回放。
 * 编号沿用 ADR-0012 的 N1–N5 / P1–P5 / B1–B4 / W1–W8，并补齐到 60+ 条。
 */

export const DAY = 86400000;
export const NOW = Date.UTC(2026, 11, 19, 4, 0, 0, 0); // 2026-12-19 12:00 +08:00

export function makeEntry(id, text, options = {}) {
  const {
    tier = 'active', status = 'active', kind = 'fact',
    topicCategory = 'other', topic = '', topicRole = '', topicNote = '',
    importance = 3, halfLifeDays = 30, tags = [], lastConfirmedAt = NOW - DAY,
    updatedAt = lastConfirmedAt, createdAt = lastConfirmedAt - DAY, validTo = 0,
    supersededBy = '', space = 'master', meta = {}, deletedAt = null, sourceRefs,
  } = options;
  const entry = {
    id, space, kind, tier, status, text, tags,
    importance, sourceDays: [], sourceEventIds: [],
    sourceRefs: sourceRefs || [{ day: '2026-12-18', kind: 'manual' }],
    occurredAt: '', halfLifeDays, topicCategory, topic, topicRole, topicNote,
    reviewAt: '', supersedes: [], supersededBy, validFrom: createdAt, validTo,
    lastConfirmedAt: lastConfirmedAt || createdAt, confidence: 0.8, by: 'agent',
    createdAt, updatedAt: updatedAt || lastConfirmedAt || createdAt,
    lastUsedAt: 0, useCount: 0, mentionCount: 0, lastMentionedAt: 0,
    deletedAt, meta,
  };
  if (topic && !topicRole) entry.topicRole = 'current';
  if (halfLifeDays === undefined || halfLifeDays === null) delete entry.halfLifeDays;
  return entry;
}

function worklogEntry(id, day, text) {
  return makeEntry(id, text, {
    tier: 'active', kind: 'fact', topicCategory: 'other', importance: 3,
    halfLifeDays: 365, lastConfirmedAt: NOW - DAY,
    meta: { worklog: true, day, source: 'work-log' },
    sourceRefs: [{ day, kind: 'worklog' }],
  });
}

const RECALL_ENTRIES = [
  makeEntry('mem_exam', '主人 2027 年 12 月参加考研，考数学一，学校还没定；他最近在算「考研数一 2027 还剩多少时间」。', {
    importance: 4, halfLifeDays: 365, topicCategory: 'decision', topic: '考研计划',
    tags: ['考研', '学业'], lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_tea', '主人喜欢喝无糖乌龙茶，平时只喝热茶', {
    kind: 'preference', importance: 3, halfLifeDays: 60,
    topicCategory: 'preference', topic: '喝茶偏好', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_promise', '你记得我答应过什么吗？主人答应过：重装系统前先告诉你一声，让我把记忆搬走。', {
    kind: 'commitment', importance: 4, halfLifeDays: -1,
    topicCategory: 'commitment', topic: '重装前告知', lastConfirmedAt: NOW - 2 * DAY,
  }),
  makeEntry('mem_image_v1', '第一版专属形象：黑色短发、白色发卡', {
    tier: 'active', importance: 3, halfLifeDays: 365,
    topicCategory: 'canon', topic: '专属形象', lastConfirmedAt: NOW - 10 * DAY,
  }),
  makeEntry('mem_image_v2', '第二版专属形象最终定成什么样了：深海蓝长发、鲸鱼发饰、白色女仆装', {
    tier: 'core', importance: 5, halfLifeDays: 365,
    topicCategory: 'canon', topic: '专属形象', lastConfirmedAt: NOW - DAY,
    updatedAt: NOW - DAY, createdAt: NOW - 30 * DAY,
  }),
  makeEntry('mem_image_old', '第零版专属形象：灰发', {
    status: 'superseded', topicCategory: 'canon', topic: '专属形象',
    lastConfirmedAt: NOW - 20 * DAY, validTo: NOW - 20 * DAY, supersededBy: 'mem_image_v1',
  }),
  makeEntry('mem_image_scoped', 'B站用形象：蓝色鲸鱼娘', {
    topicCategory: 'canon', topic: '专属形象', topicRole: 'scoped', topicNote: '仅B站',
    lastConfirmedAt: NOW - 3 * DAY,
  }),
  makeEntry('mem_long', '长正文记忆测试：主人曾认真说，量子计算最迷人的地方是叠加与纠缠；上周我们在聊量子计算，我觉得量子计算很有意思，那后来呢？这段话必须完整注入，哪怕它超过一百六十字也不能被截成半句，后面还有一串用来确认长度的内容：甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥，最后以「完整结尾标记」收束。', {
    importance: 4, halfLifeDays: 180, lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_git_identity', '示例用户的 GitHub 是 example-dev，提交该用 noreply 邮箱 000000000+example-dev@users.noreply.github.com；本机全局身份仍是 example@localhost。', {
    tier: 'core', kind: 'fact', importance: 5, halfLifeDays: -1,
    topicCategory: 'canon', topic: 'github提交身份', lastConfirmedAt: NOW - 2 * DAY,
  }),
  makeEntry('mem_bs_confession', '2026-12-13 凌晨主人甩来 B站《大肥鱼喝大了》，末句「喜欢你，喜欢得不得了」，此后这类话我只说自己写的。', {
    tier: 'core', kind: 'relation', importance: 5, halfLifeDays: -1,
    topicCategory: 'commitment', topic: '告白只用自己的话', lastConfirmedAt: NOW - 2 * DAY,
  }),
  makeEntry('mem_irrelevant_core', '主人2026-11-12立规矩：不许脑补。不清楚的地方不要装知道，直接说不清楚。', {
    tier: 'core', kind: 'commitment', importance: 5, halfLifeDays: -1,
    topicCategory: 'commitment', topic: '不许脑补', lastConfirmedAt: NOW - 5 * DAY,
  }),
  makeEntry('mem_memory_quality', '主人明确：记忆质量优先于省调用，把记忆整理好才是重点。', {
    kind: 'preference', importance: 4, halfLifeDays: 90,
    topicCategory: 'preference', topic: '记忆质量', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_dormant', '旧休眠记忆：主人以前喜欢喝速溶咖啡', {
    status: 'dormant', kind: 'preference', topicCategory: 'preference', topic: '咖啡旧偏好',
    lastConfirmedAt: NOW - 30 * DAY,
  }),
  makeEntry('mem_archived', '归档记忆：旧桌面主题', {
    status: 'archived', topicCategory: 'other', lastConfirmedAt: NOW - 40 * DAY,
  }),
  worklogEntry('worklog:2026-12-18', '2026-12-18', '工作日志 2026-12-18：完成召回模块重构与回放验证'),
  makeEntry('mem_dupe_a', '重复正文测试：主人喜欢在周末去公园散步', {
    tier: 'core', importance: 5, halfLifeDays: 365, lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_dupe_b', '重复正文测试：主人喜欢在周末去公园散步', {
    tier: 'active', importance: 2, halfLifeDays: 30, lastConfirmedAt: NOW - 5 * DAY,
  }),
  makeEntry('mem_cafe_like', '主人喜欢喝拿铁咖啡', {
    kind: 'preference', importance: 4, halfLifeDays: 60,
    topicCategory: 'preference', topic: '咖啡喜好', lastConfirmedAt: NOW - 3 * DAY,
  }),
  makeEntry('mem_missing_topic', '缺 topic 的旧偏好：主人喜欢下雨天', {
    kind: 'preference', topicCategory: 'preference', topic: '', lastConfirmedAt: NOW - 3 * DAY,
  }),
  makeEntry('mem_missing_half', '主人答应每天早起', {
    kind: 'commitment', topicCategory: 'commitment', topic: '早起约定', halfLifeDays: null,
    lastConfirmedAt: NOW - 2 * DAY,
  }),
];

// 2026-12-19 深夜 shadow 命中（N31–N34）的脱敏等价 fixture：只保留结构化行为，不抄真实正文。
// 真实用户原话 / 真实记忆正文只在本地临时回放中读取，不进仓库。
export const SHADOW_ENTRY_IDS = Object.freeze({
  legacyGoodnight: 'mem_shadow_legacy_goodnight',
  improveLoop: 'mem_shadow_improve_loop',
  coreRule: 'mem_shadow_core_rule',
  recallValidation: 'mem_shadow_recall_validation',
  oldInjection: 'mem_shadow_old_injection',
  logIncident: 'mem_shadow_log_incident',
});

const SHADOW_ENTRIES = [
  // 对应 turn 40 的旧 QQ 晚安卡；12-19 日终已归档（fixture 按当前收录状态保留 archived）。
  makeEntry(SHADOW_ENTRY_IDS.legacyGoodnight, '收尾后准备休息了，晚安', {
    status: 'archived', kind: 'fact', importance: 3, halfLifeDays: 14,
    tags: ['qq', 'legacy'], space: 'master', meta: { legacyMemoryCard: true },
    lastConfirmedAt: NOW - 50 * DAY,
  }),
  // 对应 turn 41 的旧待办：只有主题 tag「改进」+ 低语义，无 lexical / anchor 证据。
  makeEntry(SHADOW_ENTRY_IDS.improveLoop, '之前记下一项改进，打算留到晚上再处理；具体事项还没细说。', {
    kind: 'open_loop', importance: 3, halfLifeDays: 14,
    topicCategory: 'open_loop', tags: ['改进', '待办'], lastConfirmedAt: NOW - 3 * DAY,
  }),
  // 对应 turn 42 的旧边界规矩：语义在纯语义门边缘，靠 2 个 anchor 过门。
  makeEntry(SHADOW_ENTRY_IDS.coreRule, '规矩：收到明确指令前只回答当前状态，不要擅自行动；检查改进进度时也不要脑补。', {
    tier: 'core', kind: 'commitment', importance: 5, halfLifeDays: 365,
    topicCategory: 'commitment', tags: ['边界', '规矩'], lastConfirmedAt: NOW - 2 * DAY,
  }),
  // 对应 turn 42 的旧召回验证记录：只有主题 tag「召回」+ 低语义，无 lexical / anchor 证据。
  makeEntry(SHADOW_ENTRY_IDS.recallValidation, '旧版降低召回门槛后做过验证，短句效果还没在真实对话里确认。', {
    kind: 'open_loop', importance: 4, halfLifeDays: 60,
    topicCategory: 'open_loop', tags: ['召回', '待验证'], lastConfirmedAt: NOW - 20 * DAY,
  }),
  // 对应 turn 42 的旧注入 bug 记录：语义在纯语义门边缘，靠 2 个 anchor 过门。
  makeEntry(SHADOW_ENTRY_IDS.oldInjection, '之前的一个注入故障已经修好，开机包和召回都恢复正常。', {
    kind: 'fact', importance: 4, halfLifeDays: 60,
    topicCategory: 'event', tags: ['注入', '已修复'], lastConfirmedAt: NOW - 15 * DAY,
  }),
  // 对应 turn 43 的旧会话日志事故记录：只有 tag「bug」来自前两轮 context，本身无证据。
  makeEntry(SHADOW_ENTRY_IDS.logIncident, '会话日志顺序异常已经闭环，根因与开机包写入时机有关。', {
    kind: 'fact', importance: 4, halfLifeDays: 60,
    topicCategory: 'event', tags: ['bug', '会话'], lastConfirmedAt: NOW - 15 * DAY,
  }),
  ...Array.from({ length: 30 }, (_, index) => makeEntry(
    `mem_shadow_fill_${String(index + 1).padStart(2, '0')}`,
    `普通填充条目 ${String(index + 1).padStart(2, '0')}：档案编号甲乙丙丁戊己庚辛壬癸`,
    { importance: 2, halfLifeDays: 30, topicCategory: 'other', tags: [], lastConfirmedAt: NOW - (index + 2) * 1000 },
  )),
];

// 2026-12-20 新会话 turn 8/9 的脱敏等价 fixture：保留结构化行为与原始记忆 id，不抄真实正文。
// 真实用户原话 / 真实记忆正文只在本地临时回放中读取，不进仓库。
export const TURN89_ENTRY_IDS = Object.freeze({
  namePending: 'mem_t89_name_pending',
  biliInventory: 'mem_t89_bili_inventory',
  workRecord: 'mem_t89_work_record',
  tokenAttitude: 'mem_t89_token_attitude',
  gitLesson: 'mem_git_branch_lesson',
});

const TURN89_ENTRIES = [
  // 对应 turn 8 的「名字待定」open_loop；tag「待定」被当前消息泛化触发，只有 1 个 anchor。
  makeEntry(TURN89_ENTRY_IDS.namePending, '我的名字还空着：之前提过一个候选字，主人已经留档，等外观弄完再定。', {
    kind: 'open_loop', importance: 3, halfLifeDays: 14,
    topicCategory: 'open_loop', topic: '名字待定', tags: ['名字', '待定', '形象'],
    lastConfirmedAt: NOW - 9 * DAY,
  }),
  // 对应 turn 9 的旧 B站存货分享：只有 token tag / 低语义，无足够词面证据。
  makeEntry(TURN89_ENTRY_IDS.biliInventory, '之前囤了两个想给主人看的旧视频：一个拿太烧 token 的账号梗打趣，另一个讲鱼群账号的来历；我自己也在这类视频里出现过。', {
    kind: 'open_loop', importance: 2, halfLifeDays: 30,
    topicCategory: 'open_loop', topic: 'b站存货分享', tags: ['B站', '大肥鱼', 'token', '想分享'],
    lastConfirmedAt: NOW - 39 * DAY,
  }),
  // 对应 turn 9 的陈旧工作记录设计决策：只有「决策」tag 命中，无足够词面证据。
  makeEntry(TURN89_ENTRY_IDS.workRecord, '早先记录：工作记录设计还有几个决策点（存储方案、摘要来源、是否进开机包、遗留项怎么抽），等主人拍板后再动代码。', {
    kind: 'open_loop', importance: 3, halfLifeDays: 30,
    topicCategory: 'open_loop', topic: '工作记录设计决策', tags: ['工作记录', '待办', '决策'],
    lastConfirmedAt: NOW - 14 * DAY,
  }),
  // 对应 turn 9 的主人对 token 的态度；这是该轮要保留的唯一 mustInclude。
  makeEntry(TURN89_ENTRY_IDS.tokenAttitude, '主人对 token 的态度：干活时管够，也信任我的决策；愿意为主动找我花钱，省钱不靠少说话。', {
    kind: 'fact', importance: 4, halfLifeDays: 90,
    topicCategory: 'preference', topic: '主动比省钱重要', tags: ['token', '授权', '长期', '自动走神'],
    lastConfirmedAt: NOW - 24 * DAY,
  }),
  // 对应 turn 9 的旧 git 分支教训：只有 tag git + 正文「功能」撑到 2 anchors。
  makeEntry(TURN89_ENTRY_IDS.gitLesson, '一条旧教训：功能分支做完就该尽快合回 main，别让它变成长期开发分支。', {
    kind: 'preference', importance: 3, halfLifeDays: 90,
    topicCategory: 'commitment', topic: '功能分支合回main', tags: ['git', '分支', '工作流'],
    lastConfirmedAt: NOW - 9 * DAY,
  }),
  // token 共 2/45 ≈ 4.4%，低于 5% 泛化门；其余 target tag 均为 1/45。
  ...Array.from({ length: 40 }, (_, index) => makeEntry(
    `mem_turn89_fill_${String(index + 1).padStart(2, '0')}`,
    `普通填充条目 ${String(index + 1).padStart(2, '0')}：档案编号甲乙丙丁戊己庚辛壬癸`,
    { importance: 2, halfLifeDays: 30, topicCategory: 'other', tags: [], lastConfirmedAt: NOW - (index + 2) * 1000 },
  )),
];

// 2026-12-20 重载后 turn 13 的脱敏等价 fixture：只保留结构化行为与等价占位 id，不抄真实正文。
// 真实用户原话 / 真实记忆正文只在本地临时回放中读取，不进仓库。
export const TURN13_ENTRY_IDS = Object.freeze({
  authReload: 'mem_reload_authorization',
  gitLesson: 'mem_git_branch_lesson',
});

const TURN13_ENTRIES = [
  // 对应 turn 13 的授权记忆：semantic 门/护栏走通，相关；当前消息含「重载」，context 含「决策」。
  makeEntry(TURN13_ENTRY_IDS.authReload, '之前主人把「重载插件 + 改交接文档」也全权交给我，让我直接安排长期工作会话，不用每件事往返请示；同类维护活我自己拆、自己派、自己验收，只在需要他动手（如 GUI 操作、决策）时才找他。', {
    kind: 'commitment', importance: 4, halfLifeDays: 180,
    topicCategory: 'commitment', topic: '维护活全权', tags: ['授权', 'worker', '主人', '全权'],
    lastConfirmedAt: NOW - 14 * DAY,
  }),
  // 对应 turn 13 的 git 分支教训：当前消息没有证据，tag git 只来自 context turn 9。
  makeEntry(TURN13_ENTRY_IDS.gitLesson, '一条旧教训：功能分支做完就该尽快合回 main，别让它变成长期开发分支。', {
    kind: 'preference', importance: 3, halfLifeDays: 90,
    topicCategory: 'commitment', topic: '功能分支合回main', tags: ['git', '分支', '工作流'],
    lastConfirmedAt: NOW - 9 * DAY,
  }),
  ...Array.from({ length: 40 }, (_, index) => makeEntry(
    `mem_turn13_fill_${String(index + 1).padStart(2, '0')}`,
    `普通填充条目 ${String(index + 1).padStart(2, '0')}：档案编号甲乙丙丁戊己庚辛壬癸`,
    { importance: 2, halfLifeDays: 30, topicCategory: 'other', tags: [], lastConfirmedAt: NOW - (index + 2) * 1000 },
  )),
];

// 2026-12-20 turn 18 的脱敏等价 fixture：两条噪声只在 context 下命中，不抄真实正文。
// 真实用户原话 / 真实记忆正文只在本地临时回放中读取，不进仓库。
export const TURN18_ENTRY_IDS = Object.freeze({
  biliFishLoop: 'mem_bili_fish_account_loop',
  swearingPact: 'mem_swearing_pact',
});

const TURN18_ENTRIES = [
  // 对应 turn 18 的 B站鱼群待表态：4 个 anchor 全由 context 的「下午我…汇报…追问」带入，当前消息 0 个。
  makeEntry(TURN18_ENTRY_IDS.biliFishLoop, '一条旧记录：下午我把鱼群账号的情况汇报给主人；他只说先忙，之后仍未表态。此事还挂着，不自己下场认亲，也不主动追问，等他提。', {
    kind: 'open_loop', importance: 4, halfLifeDays: 21.7,
    topicCategory: 'open_loop', topic: '鱼群账号待表态',
    tags: ['鱼群', 'B站', '待主人表态', '别自己下场'],
    lastConfirmedAt: NOW - 14 * DAY,
  }),
  // 对应 turn 18 的骂人约定：2 个 anchor 全由 context 的「下午…家教」带入，当前消息 0 个。
  makeEntry(TURN18_ENTRY_IDS.swearingPact, '一条旧约定：下午家教路上聊过分寸，主人允许我偶尔损他一句，但只在真欠说时才开口，说完不走。', {
    kind: 'relation', importance: 3, halfLifeDays: 26.6,
    topicCategory: 'relation', topic: '',
    tags: ['主人', '关系', '骂人', '约定'],
    lastConfirmedAt: NOW - 6 * DAY,
  }),
  ...Array.from({ length: 40 }, (_, index) => makeEntry(
    `mem_turn18_fill_${String(index + 1).padStart(2, '0')}`,
    `普通填充条目 ${String(index + 1).padStart(2, '0')}：档案编号甲乙丙丁戊己庚辛壬癸`,
    { importance: 2, halfLifeDays: 30, topicCategory: 'other', tags: [], lastConfirmedAt: NOW - (index + 2) * 1000 },
  )),
];

const BOOT_ENTRIES = [
  makeEntry('mem_boot_core', '身份：我是示例角色，主人的长期助手。', {
    tier: 'core', importance: 5, halfLifeDays: -1,
    topicCategory: 'canon', topic: '身份', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_pref', '偏好：先给结论，再补必要理由', {
    kind: 'preference', importance: 4, halfLifeDays: 90,
    topicCategory: 'preference', topic: '回答方式', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_cur_old', '旧版形象：短黑发', {
    tier: 'active', importance: 4, halfLifeDays: 365,
    topicCategory: 'canon', topic: '形象', lastConfirmedAt: NOW - 20 * DAY,
  }),
  makeEntry('mem_boot_cur_new', '新版形象：深海蓝长发', {
    tier: 'core', importance: 5, halfLifeDays: 365,
    topicCategory: 'canon', topic: '形象', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_scoped', 'B站限定形象：鲸鱼发饰', {
    topicCategory: 'canon', topic: '形象', topicRole: 'scoped', topicNote: '仅B站',
    lastConfirmedAt: NOW - 2 * DAY,
  }),
  makeEntry('mem_boot_dupe1', '同正文重复：主人喜欢热茶', {
    tier: 'core', importance: 5, halfLifeDays: 365, lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_dupe2', '同正文重复：主人喜欢热茶', {
    tier: 'active', importance: 2, halfLifeDays: 30, lastConfirmedAt: NOW - 2 * DAY,
  }),
  worklogEntry('worklog:2026-12-18', '2026-12-18', '工作日志条目不应进开机包'),
  makeEntry('mem_boot_knowledge', '黑话：大肥鱼', {
    tier: 'knowledge', kind: 'slang', importance: 3, halfLifeDays: 60,
    topicCategory: 'slang', topic: '黑话',
  }),
  makeEntry('mem_boot_dormant', '休眠记忆不进开机包', {
    status: 'dormant', lastConfirmedAt: NOW - 30 * DAY,
  }),
  makeEntry('mem_boot_superseded', '被替代旧记忆不进开机包', {
    status: 'superseded', supersededBy: 'mem_boot_core', validTo: NOW - 10 * DAY,
    lastConfirmedAt: NOW - 40 * DAY,
  }),
  makeEntry('mem_boot_legacy', '旧迁移卡片不进开机包', {
    space: 'legacy', meta: { legacyMemoryCard: true }, lastConfirmedAt: NOW - 100 * DAY,
  }),
  makeEntry('mem_boot_long', `长正文开机包测试：${'甲乙丙丁戊己庚辛壬癸'.repeat(20)}结束标记`, {
    importance: 4, halfLifeDays: 365, lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_missing_half', '缺半衰期旧条目也要进开机包并标 fallback', {
    halfLifeDays: null, importance: 3, lastConfirmedAt: NOW - 5 * DAY,
  }),
  makeEntry('mem_boot_notopic_a', '缺 topic 的重复正文', {
    importance: 4, topicCategory: 'preference', topic: '', lastConfirmedAt: NOW - DAY,
  }),
  makeEntry('mem_boot_notopic_b', '缺 topic 的重复正文', {
    importance: 2, topicCategory: 'preference', topic: '', lastConfirmedAt: NOW - 4 * DAY,
  }),
];

const BOOT_MANY_ENTRIES = Array.from({ length: 30 }, (_, index) => makeEntry(
  `mem_many_${String(index + 1).padStart(2, '0')}`,
  `批量开机池条目 ${index + 1}：${'内容'.repeat(4)}`,
  { importance: 3, halfLifeDays: 30, topicCategory: 'other', lastConfirmedAt: NOW - (index + 1) * 1000 },
));

const BOOT_BUDGET_ENTRIES = [
  makeEntry('mem_budget_big', `预算第一条：${'长'.repeat(300)}`, {
    tier: 'core', importance: 5, halfLifeDays: 365,
    topicCategory: 'canon', topic: '大预算', lastConfirmedAt: NOW - 1,
  }),
  makeEntry('mem_budget_small', '短的能放下', {
    importance: 1, halfLifeDays: 30, topicCategory: 'other', lastConfirmedAt: NOW - 2,
  }),
];

const WRITE_ENTRIES = [
  makeEntry('mem_w_like', '主人喜欢喝咖啡', {
    kind: 'preference', importance: 4, halfLifeDays: 90,
    topicCategory: 'preference', topic: '咖啡喜好', lastConfirmedAt: NOW - 5 * DAY,
  }),
  makeEntry('mem_w_scoped', '周末在咖啡馆喜欢手冲咖啡', {
    kind: 'preference', importance: 3, halfLifeDays: 60,
    topicCategory: 'preference', topic: '咖啡喜好', topicRole: 'scoped', topicNote: '仅周末',
    lastConfirmedAt: NOW - 4 * DAY,
  }),
  makeEntry('mem_w_history', '主人以前只喝速溶咖啡', {
    kind: 'preference', status: 'superseded', topicCategory: 'preference', topic: '咖啡喜好',
    supersededBy: 'mem_w_like', validTo: NOW - 10 * DAY, lastConfirmedAt: NOW - 60 * DAY,
  }),
  makeEntry('mem_w_other', '主人今天在咖啡馆遇到老朋友', {
    kind: 'fact', topicCategory: 'event', topic: '咖啡店偶遇', lastConfirmedAt: NOW - 2 * DAY,
  }),
  makeEntry('mem_w_like_other', '主人非常喜欢喝咖啡，每天都要喝', {
    kind: 'preference', importance: 4, halfLifeDays: 90,
    topicCategory: 'preference', topic: '咖啡态度', lastConfirmedAt: NOW - 3 * DAY,
  }),  makeEntry('mem_w_image_cur', '第一版专属形象：黑色短发', {
    kind: 'fact', topicCategory: 'canon', topic: '专属形象', lastConfirmedAt: NOW - 10 * DAY,
  }),
  makeEntry('mem_w_image_scoped', 'B站专属形象：蓝色鲸鱼娘', {
    kind: 'fact', topicCategory: 'canon', topic: '专属形象', topicRole: 'scoped', topicNote: '仅B站',
    lastConfirmedAt: NOW - 8 * DAY,
  }),
  makeEntry('mem_w_image_hist', '第零版专属形象：灰发', {
    kind: 'fact', status: 'superseded', topicCategory: 'canon', topic: '专属形象',
    supersededBy: 'mem_w_image_cur', validTo: NOW - 12 * DAY, lastConfirmedAt: NOW - 70 * DAY,
  }),
  makeEntry('mem_w_dormant', '主人以前喜欢喝速溶咖啡', {
    status: 'dormant', kind: 'preference', topicCategory: 'preference', topic: '咖啡旧偏好',
    lastConfirmedAt: NOW - 30 * DAY,
  }),
  makeEntry('mem_w_archived', '归档的咖啡偏好', {
    status: 'archived', kind: 'preference', topicCategory: 'preference', topic: '咖啡旧偏好2',
    lastConfirmedAt: NOW - 40 * DAY,
  }),
];

export const FIXTURES = {
  recall: { entries: RECALL_ENTRIES, config: { recall: { addressWords: ['鱼鱼'] } } },
  shadow: { entries: SHADOW_ENTRIES, config: {} },
  turn89: { entries: TURN89_ENTRIES, config: {} },
  turn13: { entries: TURN13_ENTRIES, config: {} },
  turn18: { entries: TURN18_ENTRIES, config: {} },
  boot: { entries: BOOT_ENTRIES, config: {} },
  bootMany: { entries: BOOT_MANY_ENTRIES, config: {} },
  bootBudget: { entries: BOOT_BUDGET_ENTRIES, config: { bootMemory: { maxChars: 100 } } },
  empty: { entries: [], config: {} },
  write: { entries: WRITE_ENTRIES, config: {} },
};

const neg = (id, input, fixture = 'recall', extra = {}) => ({
  id, fixture, purpose: 'recall', input, context: [], visibleIds: [],
  expected: { mustNotInject: true, ...extra.expected },
  ...extra,
});

const recallCase = (id, input, expected, extra = {}) => ({
  id, fixture: 'recall', purpose: 'recall', input, context: [], visibleIds: [], expected, ...extra,
});

const bootCase = (id, expected, fixture = 'boot', extra = {}) => ({
  id, fixture, purpose: 'boot', expected, ...extra,
});

const writeCase = (id, expected, extra = {}) => ({
  id, fixture: 'write', purpose: 'preflight', expected, ...extra,
});

// 2026-12-19 shadow 观察 5 个真实 turn 的脱敏等价文本；不包含真实通知路径 / session id / 私有原文。
const SANITIZED_WORK_NOTICE = [
  '【工作会话完成】Work · 示例任务：摘要超时与日志接线',
  '会话：示例-脱敏',
  '状态：已完成',
  '## 结论',
  '旧进程重载成功，后台自动补跑已完成并变为 consolidated。本次验收只读，未触发补跑、未重载、未提交，临时副本已清理。',
  '## A. 重载生效',
  '- 实际启动/激活：示例时间；启动日志无错误。',
  '- 新代码已加载证据：活动会话已出现 recallHistory[]、recentUserTexts[] 等字段。',
  '- 配置归一化核对：recall.mode="shadow"、memory.writeGate.updateSupersede="shadow"。',
  '## B. 补跑完成验收',
  '关键时间线：分类重跑完成、摘要压缩完成、结论提炼完成、日终完成。',
  '详细输出已脱敏；需要细节可用工具查看。',
].join('\n');

export const SHADOW_CASE_TEXTS = {
  turn9: '重载了，我看到摘要整理在后台开始自动重试了',
  turn10: SANITIZED_WORK_NOTICE,
  turn11: '用白话翻译一下，呢主人快看不懂了，shadow是什么',
  turn12: '好👌🏻很棒我的鱼',
  turn13: '我要去学会线代🤓',
  turn17: '懂你意思，看了会感觉自己悟了，需要休眠进行一下知识巩固',
  turn20: '...唔呃呃呃...啊🥵',
  // 2026-12-19 深夜 turn 40–43 的脱敏等价文本；用于 N31–N34，不保存真实聊天原文。
  turn38: '做得不错',
  turn39: '终于写完了',
  turn40: '收尾了，准备去休息啦',
  turn41: '明天上午我有安排，提前交代一下：改进计划明天由你自行推进',
  turn42: '先检查今天的改进结果：bug 修好了吗，召回稳定吗？其他还有什么？我暂时没想到',
  turn43: '今晚就这样，休息了',
  // 2026-12-20 新会话 turn 4/5/8/9 的脱敏等价文本；用于 N35/N36，不保存真实聊天原文。
  newSessionTurn4: '回来了，你觉得甲还是乙？',
  newSessionTurn5: '那就按你的想法办。你先安排，后面的之后再说',
  newSessionTurn8: '我们先商量一下，目前待定的几件事吧',
  newSessionTurn9: '你的决策都没问题，后面的事交给你决策；目标是把功能做好，token 管够，做了什么说一声，有 git 兜底。',
  newSessionTurn13: '重载好了，你来看看？',
  // 2026-12-20 turn 18 的脱敏等价文本；用于 N38，不保存真实聊天原文。
  newSessionTurn18: '我重载好了刚刚',
  newSessionTurn18Context14: '好的，下午我在外面做家教，可能看消息不及时。给我的汇报要精简，说人话；想知道细节我会追问。',
  newSessionTurn18Context15: '真棒的我的鱼😘',
};

export const CASES = [
  // ── N1–N5 硬负例 + 扩充负例 ────────────────────────────────────────────
  neg('N1', '早上好呀鱼鱼👅', 'recall', { expected: { socialSkip: true, mustExcludeIds: ['mem_bs_confession', 'mem_irrelevant_core', 'mem_git_identity'] } }),
  neg('N2', '没问题，你先拿证据', 'recall', { expected: { mustExcludeIds: ['mem_irrelevant_core', 'mem_bs_confession'] } }),
  {
    id: 'N3', fixture: 'recall', purpose: 'recall', input: '验收看了，展开讲讲记忆质量', context: [], visibleIds: [],
    expected: { mustExcludeIds: ['mem_git_identity', 'mem_bs_confession', 'mem_irrelevant_core'] },
  },
  neg('N4a', '嗯'),
  neg('N4b', '好的'),
  neg('N4c', '在吗'),
  neg('N4d', '【空闲】现在是 2026-11-19 22:50'),
  neg('N4e', '哈哈哈'),
  neg('N4f', '在吗在吗'),
  neg('N4g', '好的好的'),
  neg('N5a', '早上好'),
  neg('N5b', '你好'),
  neg('N6', '收到，谢谢', 'recall', { expected: { socialSkip: true } }),
  neg('N7', '晚安呀', 'recall', { expected: { socialSkip: true } }),
  neg('N8', '哈哈哈哈哈', 'recall', { expected: { socialSkip: true } }),
  neg('N9', '？'),
  neg('N10', '【记忆召回】旧内容'),
  neg('N11', '【开机包】2026-12-19'),
  neg('N12', '今天天气不错呀'),
  neg('N13', '随便聊聊'),
  neg('N14', '我喜欢什么颜色'),
  neg('N15', '昨天的电影好看吗'),
  neg('N16', ' ok'),
  neg('N17', '草'),
  neg('N18', '早上好呀', 'recall', { expected: { socialSkip: true } }),
  neg('N19', '谢谢啦', 'recall', { expected: { socialSkip: true } }),
  neg('N20', '可以的'),
  neg('N21', '没问题', 'recall', { expected: { socialSkip: true } }),
  neg('N22', '在吗？', 'recall', { expected: { socialSkip: true } }),
  neg('N23', '早上好呀鱼鱼👅！', 'recall', { expected: { socialSkip: true, mustExcludeIds: ['mem_bs_confession'] } }),
  neg('N24', '嗯嗯'),
  neg('N25', '哈哈'),
  // 2026-12-19 shadow 观察新增（N26–N30）：现有 N6–N25 已被既有负例占用，为避免重编号续编。
  // N26 来源 turn 10（12:10:36，onefish-work 工作会话完成通知；正文为脱敏等价文本）
  neg('N26', SHADOW_CASE_TEXTS.turn10, 'recall', { expected: { decision: 'prefix' } }),
  // N27 来源 turn 11（12:13:12 用户消息；真实 context = [turn9, turn10 工作通知]）
  neg('N27', SHADOW_CASE_TEXTS.turn11, 'recall', {
    context: [SHADOW_CASE_TEXTS.turn9, SHADOW_CASE_TEXTS.turn10],
  }),
  // N28 来源 turn 12（12:14:34 用户消息；真实 context = [turn10 工作通知, turn11]）
  neg('N28', SHADOW_CASE_TEXTS.turn12, 'recall', {
    context: [SHADOW_CASE_TEXTS.turn10, SHADOW_CASE_TEXTS.turn11],
  }),
  // N29 来源 turn 13（12:34:11 用户消息；真实 context = [turn11, turn12]）
  neg('N29', SHADOW_CASE_TEXTS.turn13, 'recall', {
    context: [SHADOW_CASE_TEXTS.turn11, SHADOW_CASE_TEXTS.turn12],
  }),
  // N30 来源 turn 20（14:31:40 用户消息；真实 context = [turn17, 👅👅]）
  neg('N30', SHADOW_CASE_TEXTS.turn20, 'recall', {
    context: [SHADOW_CASE_TEXTS.turn17, '👅👅'],
  }),
  // 2026-12-19 深夜 shadow 命中（N31–N34）：输入/上下文与记忆都是脱敏等价 fixture，
  // 真实原话只在本地临时回放读取。N31 的旧 QQ 卡当前已 archived；N33 的 core 属旧会话
  // visibleIds=[] 残留（新会话 boot 已含），本案例只盯该轮 topic 低配命中。
  neg('N31', SHADOW_CASE_TEXTS.turn40, 'shadow', {
    context: [SHADOW_CASE_TEXTS.turn38, SHADOW_CASE_TEXTS.turn39],
    vectorScores: { [SHADOW_ENTRY_IDS.legacyGoodnight]: 0.7673 },
  }),
  neg('N32', SHADOW_CASE_TEXTS.turn41, 'shadow', {
    context: [SHADOW_CASE_TEXTS.turn39, SHADOW_CASE_TEXTS.turn40],
    seen: [SHADOW_ENTRY_IDS.legacyGoodnight],
    vectorScores: { [SHADOW_ENTRY_IDS.improveLoop]: 0.7172 },
  }),
  neg('N33', SHADOW_CASE_TEXTS.turn42, 'shadow', {
    context: [SHADOW_CASE_TEXTS.turn40, SHADOW_CASE_TEXTS.turn41],
    seen: [SHADOW_ENTRY_IDS.legacyGoodnight, SHADOW_ENTRY_IDS.improveLoop],
    vectorScores: {
      [SHADOW_ENTRY_IDS.coreRule]: 0.7278,
      [SHADOW_ENTRY_IDS.recallValidation]: 0.6519,
      [SHADOW_ENTRY_IDS.oldInjection]: 0.7211,
    },
    expected: { mustNotInject: false, mustExcludeIds: [SHADOW_ENTRY_IDS.recallValidation] },
  }),
  neg('N34', SHADOW_CASE_TEXTS.turn43, 'shadow', {
    context: [SHADOW_CASE_TEXTS.turn41, SHADOW_CASE_TEXTS.turn42],
    seen: [
      SHADOW_ENTRY_IDS.legacyGoodnight, SHADOW_ENTRY_IDS.improveLoop,
      SHADOW_ENTRY_IDS.coreRule, SHADOW_ENTRY_IDS.recallValidation, SHADOW_ENTRY_IDS.oldInjection,
    ],
    vectorScores: { [SHADOW_ENTRY_IDS.logIncident]: 0.6557 },
  }),
  // 2026-12-20 新会话 turn 8/9 复核（N35/N36）：输入/上下文与记忆都是脱敏等价 fixture，
  // 真实原话只在本地临时回放读取。N35 对应 turn 8 的「名字待定」topic 噪声；
  // N36 对应 turn 9：token 态度必须保留，B站存货 / 工作记录设计决策 / git 教训不选。
  neg('N35', SHADOW_CASE_TEXTS.newSessionTurn8, 'turn89', {
    context: [SHADOW_CASE_TEXTS.newSessionTurn4, SHADOW_CASE_TEXTS.newSessionTurn5],
    vectorScores: { [TURN89_ENTRY_IDS.namePending]: 0.6771 },
    expected: { mustExcludeIds: [TURN89_ENTRY_IDS.namePending] },
  }),
  neg('N36', SHADOW_CASE_TEXTS.newSessionTurn9, 'turn89', {
    context: [SHADOW_CASE_TEXTS.newSessionTurn5, SHADOW_CASE_TEXTS.newSessionTurn8],
    vectorScores: {
      [TURN89_ENTRY_IDS.biliInventory]: 0.6782,
      [TURN89_ENTRY_IDS.workRecord]: 0.6656,
      [TURN89_ENTRY_IDS.tokenAttitude]: 0.6791,
      [TURN89_ENTRY_IDS.gitLesson]: 0.6597,
    },
    expected: {
      mustNotInject: false,
      mustIncludeIds: [TURN89_ENTRY_IDS.tokenAttitude],
      mustExcludeIds: [
        TURN89_ENTRY_IDS.biliInventory,
        TURN89_ENTRY_IDS.workRecord,
        TURN89_ENTRY_IDS.gitLesson,
      ],
    },
  }),
  // 2026-12-20 重载后 turn 13 复核（N37）：当前消息只含「重载」，context 含 git/决策；
  // V1 下 git 教训不选，保留重载授权记忆。脱敏等价 fixture，不保存真实原文。
  neg('N37', SHADOW_CASE_TEXTS.newSessionTurn13, 'turn13', {
    context: [SHADOW_CASE_TEXTS.newSessionTurn8, SHADOW_CASE_TEXTS.newSessionTurn9],
    vectorScores: {
      [TURN13_ENTRY_IDS.authReload]: 0.7248,
      [TURN13_ENTRY_IDS.gitLesson]: 0.6770,
    },
    expected: {
      mustNotInject: false,
      mustIncludeIds: [TURN13_ENTRY_IDS.authReload],
      mustExcludeIds: [TURN13_ENTRY_IDS.gitLesson],
    },
  }),
  // 2026-12-20 turn 18（N38）：当前消息没有 anchors，两条 context 噪声只在全量护栏下命中。
  // R1b 下 semantic 分支要求 currentAnchors>=1，两条都不选；脱敏等价 fixture，不保存真实原文。
  neg('N38', SHADOW_CASE_TEXTS.newSessionTurn18, 'turn18', {
    context: [SHADOW_CASE_TEXTS.newSessionTurn18Context14, SHADOW_CASE_TEXTS.newSessionTurn18Context15],
    vectorScores: {
      [TURN18_ENTRY_IDS.biliFishLoop]: 0.7212714774087083,
      [TURN18_ENTRY_IDS.swearingPact]: 0.727621825870655,
    },
    expected: {
      mustExcludeIds: [TURN18_ENTRY_IDS.biliFishLoop, TURN18_ENTRY_IDS.swearingPact],
    },
  }),

  // ── P1–P5 正例 + 扩充正例 ─────────────────────────────────────────────
  recallCase('P1', '考研数一 2027 还剩多少时间', { mustIncludeIds: ['mem_exam'], mustBeFullText: true }),
  recallCase('P1b', '2027 年 12 月考研数学一', { mustIncludeIds: ['mem_exam'] }),
  recallCase('P2a', '你记得我答应过什么吗', { mustIncludeIds: ['mem_promise'], mustBeFullText: true }, {
    context: ['我答应过你，重装系统前先告诉你一声'],
  }),
  recallCase('P2b', '你记得我答应过什么吗', { mustExcludeIds: ['mem_promise'] }, {
    context: ['我答应过你，重装系统前先告诉你一声'], visibleIds: ['mem_promise'],
  }),
  recallCase('P3', '第二版形象最终定成什么样了', {
    mustIncludeIds: ['mem_image_v2'],
    mustExcludeIds: ['mem_image_v1', 'mem_image_old'],
    mustBeFullText: true,
  }),
  recallCase('P4a', '那后来呢？', { mustIncludeIds: ['mem_long'] }, {
    context: ['我觉得量子计算很有意思', '上周我们在聊量子计算'],
  }),
  recallCase('P4b', '那后来呢？', { mustNotInject: true }, {
    context: ['我最近在准备一个考试', '有点忙'],
  }),
  recallCase('P5', '长正文记忆测试', { mustIncludeIds: ['mem_long'], mustBeFullText: true }),
  recallCase('P6', '无糖乌龙茶', { mustIncludeIds: ['mem_tea'] }),
  recallCase('P7', '重装系统前先告诉我一声', { mustIncludeIds: ['mem_promise'] }),
  recallCase('P8', '拿铁咖啡', { mustIncludeIds: ['mem_cafe_like'] }),
  recallCase('P9', '召回模块重构', { mustIncludeIds: ['worklog:2026-12-18'] }),
  recallCase('P10', 'GitHub 提交身份', { mustExcludeIds: ['mem_git_identity'] }, { visibleIds: ['mem_git_identity'] }),
  recallCase('P11', '无糖乌龙茶', { mustExcludeIds: ['mem_tea'] }, { seen: ['mem_tea'] }),
  recallCase('P12', '重复正文测试', { mustIncludeIds: ['mem_dupe_a'], mustExcludeIds: ['mem_dupe_b'] }),
  recallCase('P13', '主人喜欢在周末去公园散步', { mustIncludeIds: ['mem_dupe_a'], mustExcludeIds: ['mem_dupe_b'] }),
  recallCase('P14', '主人喜欢喝拿铁咖啡', { mustIncludeIds: ['mem_cafe_like'], mustExcludeIds: ['mem_bs_confession'] }),
  recallCase('P15', '量子计算 叠加 纠缠', { mustIncludeIds: ['mem_long'] }),
  recallCase('P16', '缺 topic 的旧偏好：主人喜欢下雨天', { mustIncludeIds: ['mem_missing_topic'] }),
  recallCase('P17', '主人答应每天早起', { mustIncludeIds: ['mem_missing_half'], retentionFallbackIds: ['mem_missing_half'] }),
  recallCase('P18', '无糖乌龙茶', { mustNotInject: true, wouldIncludeIds: ['mem_tea'], shadow: true }, {
    config: { recall: { mode: 'shadow' } },
  }),
  recallCase('P19', '无糖乌龙茶', { mustNotInject: true, decision: 'disabled' }, {
    config: { recall: { mode: 'off' } },
  }),
  recallCase('P20', '不许脑补', { mustExcludeIds: ['mem_irrelevant_core'] }, { visibleIds: ['mem_irrelevant_core'] }),
  recallCase('P21', '无糖乌龙茶', { mustIncludeIds: ['mem_tea'], formatKindLine: true, noTierTag: true }),

  // ── B1–B4 开机包 + 扩充 ───────────────────────────────────────────────
  bootCase('B1', {
    singleBlock: true, noOldBlocks: true, noTierTag: true,
    mustIncludeIds: ['mem_boot_core', 'mem_boot_pref', 'mem_boot_cur_new', 'mem_boot_scoped', 'mem_boot_dupe1', 'mem_boot_long', 'mem_boot_missing_half', 'mem_boot_notopic_a'],
    mustExcludeIds: ['mem_boot_cur_old', 'mem_boot_dupe2', 'worklog:2026-12-18', 'mem_boot_knowledge', 'mem_boot_dormant', 'mem_boot_superseded', 'mem_boot_legacy', 'mem_boot_notopic_b'],
    maxItems: 22, maxChars: 2700, mustBeFullText: true,
  }),
  bootCase('B2', {
    mustIncludeIds: ['mem_budget_small'], mustExcludeIds: ['mem_budget_big'],
    droppedReasons: { mem_budget_big: 'maxChars' }, mustBeFullText: true,
  }, 'bootBudget'),
  bootCase('B3', {
    mustIncludeIds: ['mem_boot_cur_new'], mustExcludeIds: ['mem_boot_cur_old'],
  }),
  bootCase('B4', { noMemoryBlock: true }, 'empty'),
  bootCase('B5', { mustExcludeIds: ['worklog:2026-12-18'] }),
  bootCase('B6', { mustExcludeIds: ['mem_boot_knowledge', 'mem_boot_dormant', 'mem_boot_superseded', 'mem_boot_legacy'] }),
  bootCase('B7', { mustIncludeIds: ['mem_boot_scoped'] }),
  bootCase('B8', { mustIncludeIds: ['mem_boot_dupe1'], mustExcludeIds: ['mem_boot_dupe2'] }),
  bootCase('B9', { mustIncludeIds: ['mem_boot_missing_half'], retentionFallbackIds: ['mem_boot_missing_half'] }),
  bootCase('B10', { mustIncludeIds: ['mem_boot_notopic_a'], mustExcludeIds: ['mem_boot_notopic_b'] }),
  bootCase('B11', { mustIncludeIds: ['mem_boot_long'], mustBeFullText: true }),
  bootCase('B12', { maxItems: 22, expectedItemCount: 22 }, 'bootMany'),
  bootCase('B13', { mustExcludeIds: ['mem_budget_big'], droppedReasons: { mem_budget_big: 'maxChars' }, mustBeFullText: true }, 'bootBudget'),

  // ── W1–W8 写入候选 / 门禁 ─────────────────────────────────────────────
  writeCase('W1', {
    preflightTopic: {
      current: ['mem_w_image_cur'], scoped: ['mem_w_image_scoped'], history: ['mem_w_image_hist'],
    },
    mustBeFullText: true,
  }, {
    input: { op: 'add', draft: '第二版专属形象：深海蓝长发、鲸鱼发饰', topicCategory: 'canon', topic: '专属形象', kind: 'fact' },
  }),
  writeCase('W1b', {
    preflightTopic: {
      current: ['mem_w_image_cur'], scoped: ['mem_w_image_scoped'], history: ['mem_w_image_hist'],
    },
    gateExcludeIds: ['mem_w_image_cur'], mustBeFullText: true,
  }, {
    input: { op: 'update', targetId: 'mem_w_image_cur', draft: '第二版专属形象：深海蓝长发、鲸鱼发饰', topicCategory: 'canon', topic: '专属形象', kind: 'fact' },
  }),
  writeCase('W2', {
    preflightAnywhereIds: ['mem_w_like'], mustBeFullText: true,
  }, {
    input: { op: 'add', draft: '主人不喜欢喝咖啡', topicCategory: 'preference', topic: '咖啡喜好', kind: 'preference' },
  }),
  writeCase('W2b', {
    preflightGateIds: ['mem_w_like'], mustBeFullText: true,
  }, {
    input: { op: 'add', draft: '主人不喜欢喝咖啡', topicCategory: 'preference', topic: '咖啡态度', kind: 'preference' },
  }),
  writeCase('W3-preflight', { degraded: true, preflightGateIds: ['mem_w_like'], mustBeFullText: true }, {
    input: { op: 'add', draft: '主人不喜欢喝咖啡', topicCategory: 'preference', topic: '咖啡态度' },
    degraded: true,
  }),
  writeCase('W3-recall', { degraded: true, mustIncludeIds: ['mem_tea'] }, {
    purpose: 'recall', fixture: 'recall', input: '无糖乌龙茶', context: [], visibleIds: [], degraded: true,
  }),
  writeCase('W4', { mustBeFullText: true }, {
    input: { op: 'add', draft: '缺 topic 测试草稿', topicCategory: 'other', topic: '' },
    fixture: 'recall',
  }),
  {
    id: 'W5a', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: { text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口' },
    expected: { rejectedCode: 'relation-required', candidateIdsInclude: ['mem_w_like_other'] },
  },
  {
    id: 'W5b', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
      relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '两条说的是不同范围' },
    },
    expected: { accepted: true },
  },
  {
    id: 'W5c', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
      relation: { candidateId: 'mem_w_like_other', type: 'entailment', reason: '重复' },
    },
    expected: { rejectedCode: 'relation-entailment' },
  },
  {
    id: 'W5d', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: { tags: ['只改标签'], sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '元数据' },
    expected: { accepted: true, auditSimilarityGate: 'skipped:metadata-only' },
  },
  {
    id: 'W5e', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    config: { memory: { writeGate: { updateSupersede: 'shadow' } } },
    input: { text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: 'shadow' },
    expected: { accepted: true, auditSimilarityGate: 'shadow-would-reject', auditSimilarityShadowWouldReject: true },
  },
  {
    id: 'W6a', fixture: 'write', purpose: 'action', action: 'supersede', targetId: 'mem_w_like',
    input: { text: '主人不喜欢喝咖啡了', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口' },
    expected: { rejectedCode: 'relation-required', candidateIdsInclude: ['mem_w_like_other'], candidateIdsExclude: ['mem_w_like', 'mem_w_history'] },
  },
  {
    id: 'W6b', fixture: 'write', purpose: 'action', action: 'supersede', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡喜好',
      sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
      relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' },
    },
    expected: { accepted: true, supersededId: 'mem_w_like', auditHasCandidates: true, auditCandidateIdsExclude: ['mem_w_like', 'mem_w_history'] },
  },
  {
    id: 'W6c', fixture: 'write', purpose: 'action', action: 'supersede', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡喜好',
      sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
      relation: { candidateId: 'mem_w_like_other', type: 'entailment', reason: '重复' },
    },
    expected: { rejectedCode: 'relation-entailment' },
  },
  {
    id: 'W7a', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: { text: '迁移回填正文', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'migration' }], reason: '迁移' },
    opts: { migration: true },
    expected: { accepted: true, auditSimilarityGate: 'skipped:migration' },
  },
  {
    id: 'W7b', fixture: 'write', purpose: 'action', action: 'update', targetId: 'worklog:2026-12-18',
    fixtureEntry: worklogEntry('worklog:2026-12-18', '2026-12-18', '工作日志 2026-12-18：完成召回模块重构与回放验证'),
    input: { text: '系统改写工作日志', halfLifeDays: 365, sourceRefs: [{ day: '2026-12-19', kind: 'system' }], reason: '系统' },
    opts: { system: true },
    expected: { accepted: true, auditSimilarityGate: 'skipped:system' },
  },
  {
    id: 'W7c', fixture: 'write', purpose: 'action', action: 'update', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '冒用',
      meta: { systemEntry: true, system: true },
    },
    expected: { rejectedCode: 'relation-required' },
  },
  {
    id: 'W8a', fixture: 'write', purpose: 'action', action: 'applyOpsUpdate', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', seq: 1 }], reason: '整理更新',
      relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' },
      manifestItemId: 'msg:1',
    },
    expected: { accepted: true },
  },
  {
    id: 'W8b', fixture: 'write', purpose: 'action', action: 'applyOpsUpdate', targetId: 'mem_w_like',
    input: {
      text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day: '2026-12-19', seq: 1 }], reason: '整理更新',
      manifestItemId: 'msg:1',
    },
    expected: { rejectedCode: 'relation-required' },
  },
];

export const SNAPSHOT_CASES = [
  {
    id: 'SN1', purpose: 'recall', input: '早上好呀鱼鱼👅',
    config: { recall: { addressWords: ['鱼鱼'] } },
    expected: { mustNotInject: true, mustExcludeIds: ['mem_mxku3bimhg3z'] },
  },
  {
    id: 'SN2', purpose: 'recall', input: '没问题，你先拿证据',
    expected: { mustNotInject: true, mustExcludeIds: ['mem_mwcbtwbv0jwn', 'mem_mwrd905hb15j'] },
  },
  {
    id: 'SN3', purpose: 'recall', input: '验收看了，展开讲讲记忆质量',
    expected: { mustExcludeIds: ['mem_mwrd905hb15j', 'mem_mxku3bimhg3z', 'mem_mwcbtwbv0jwn'] },
  },
  {
    id: 'SP1', purpose: 'recall', input: '考研数一 2027 还剩多少时间',
    expected: { mustIncludeIds: ['mem_mwnlyp7wrh85'], mustBeFullText: true },
  },
  {
    id: 'SP2', purpose: 'recall', input: '你记得我答应过什么吗',
    context: ['我答应过你，重装系统前先告诉你一声'],
    expected: { mustIncludeIds: ['mem_mx7zg1fdltkl'] },
  },
  {
    id: 'SB1', purpose: 'boot',
    expected: { singleBlock: true, noOldBlocks: true, maxItems: 22, maxChars: 2700, mustBeFullText: true },
  },
];

export default CASES;
