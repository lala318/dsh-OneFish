/**
 * 记忆检索共用纯函数（ADR-0012）：token / IDF / currentWinner / standing /
 * 整条预算 / 整句社交跳过 / 注入渲染。不读写文件，不依赖 service。
 */
import {
  isStableTopicCategory,
  normalizeTopic,
} from './memory-rules.js';

export const STANDING_RECENCY_DAYS = 365;

/** 中文二元组 + 拉丁词（与旧 queryTokens 口径一致，供召回 / 写入共用）。 */
export function queryTokens(query) {
  const text = String(query || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const tokens = new Set();
  for (const word of text.match(/[a-z0-9][a-z0-9._-]{1,}/g) || []) tokens.add(word);
  const cjk = text.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjk) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

export function normalizeQueryText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 正文去重用的规范化文本：NFKC + 小写 + 空白折叠，不做截断。 */
export function normalizeBodyText(text) {
  return normalizeQueryText(text);
}

export function memoryTextChars(text) {
  return Array.from(String(text ?? '')).length;
}

/** 当前条目集合上的 IDF：log((N+1)/(df+1)) + 1。 */
export function buildIdf(documentTokenSets) {
  const docs = Array.isArray(documentTokenSets) ? documentTokenSets : [];
  const n = docs.length;
  const df = new Map();
  for (const tokens of docs) {
    for (const token of tokens instanceof Set ? tokens : new Set(tokens || [])) {
      df.set(token, (df.get(token) || 0) + 1);
    }
  }
  return {
    n,
    df,
    idf(token) {
      if (!token) return 0;
      const count = df.get(token) || 0;
      return Math.log((n + 1) / (count + 1)) + 1;
    },
  };
}

/** IDF 加权的 query token 覆盖率（0~1）；不是“命中 token 数 / 总 token 数”等权。 */
export function idfLexicalScore(queryTokenList, documentTokenSet, idfInfo) {
  const query = [...new Set(queryTokenList || [])];
  if (!query.length) return 0;
  let totalWeight = 0;
  let matchedWeight = 0;
  for (const token of query) {
    const weight = idfInfo.idf(token);
    totalWeight += weight;
    if (documentTokenSet.has(token)) matchedWeight += weight;
  }
  return totalWeight > 0 ? Math.min(1, matchedWeight / totalWeight) : 0;
}

const STOPWORDS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '啦', '嘛', '哟', '喔',
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '自己', '这', '那', '这个', '那个',
  '是', '在', '有', '和', '就', '都', '也', '还', '又', '不', '没', '要', '会', '能', '可以',
  '什么', '怎么', '为什么', '因为', '所以', '但是', '然后', '现在', '今天', '昨天', '明天',
  '一个', '一下', '一点', '一些', '时候', '东西', '事情', '问题', '请问', '帮我', '告诉',
  '记得', '知道', '觉得', '应该', '可能', '需要', '这个', '那个', '哪些', '哪个', '多少',
  '是不是', '有没有', '的话', '还是', '就是', '只是', '真的', '其实', '如果', '虽然',
  '而且', '或者', '以及', '之后', '之前', '起来', '出来', '上来', '下来', '里面', '外面',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'of', 'to', 'in', 'on',
  'at', 'for', 'and', 'or', 'it', 'this', 'that', 'these', 'those', 'with', 'you', 'your',
  'i', 'me', 'my', 'we', 'they', 'he', 'she', 'do', 'does', 'did', 'can', 'could', 'will',
  'would', 'should', 'have', 'has', 'had', 'not', 'no', 'yes', 'what', 'how', 'why', 'who',
  'when', 'where', 'which', 'there', 'here', 'from', 'by', 'as', 'but', 'if', 'then', 'about',
]);

export function isStopToken(token) {
  return STOPWORDS.has(String(token || '').toLowerCase());
}

/** 不同内容 anchor 数（不计停用词 / 高频词）；lexical-only 证据门用。 */
export function contentAnchorCount(queryTokenList, documentTokenSet, idfInfo) {
  const seen = new Set();
  for (const token of new Set(queryTokenList || [])) {
    if (seen.has(token)) continue;
    if (!documentTokenSet.has(token)) continue;
    if (isStopToken(token)) continue;
    if (Array.from(token).length < 2) continue;
    const count = idfInfo.df.get(token) || 0;
    const highFrequency = count > Math.max(2, Math.floor(idfInfo.n * 0.5));
    if (highFrequency) continue;
    seen.add(token);
  }
  return seen.size;
}

/** topic / tags 的归一化短语是否出现在 query 中。 */
export function topicMatchesQuery(queryText, row, { ignoredTags = [] } = {}) {
  const query = normalizeQueryText(queryText);
  if (!query) return false;
  // 显式 topic 始终参与；tags 中高频泛化标签由调用方按池内出现率过滤，不硬编码任何具体词。
  const ignored = new Set(
    (ignoredTags instanceof Set ? [...ignoredTags] : (Array.isArray(ignoredTags) ? ignoredTags : []))
      .map((tag) => normalizeQueryText(tag))
      .filter(Boolean),
  );
  const topicPhrase = normalizeTopic(row?.topic);
  if (topicPhrase && Array.from(topicPhrase).length >= 2 && query.includes(topicPhrase)) return true;
  for (const rawTag of Array.isArray(row?.tags) ? row.tags : []) {
    const phrase = normalizeQueryText(rawTag);
    if (!phrase || Array.from(phrase).length < 2) continue;
    if (ignored.has(phrase)) continue;
    if (query.includes(phrase)) return true;
  }
  return false;
}

/** 五类稳定事实 current 的分组键；缺 topic / scoped / 非稳定类别返回空串。 */
export function stableCurrentKey(row) {
  if (!row || String(row.status || '') !== 'active') return '';
  if (!isStableTopicCategory(row.topicCategory)) return '';
  if (String(row.topicRole || 'current') !== 'current') return '';
  const topic = normalizeTopic(row.topic);
  if (!topic) return '';
  return `${String(row.topicCategory)}\u0000${topic}`;
}

export function compareCurrentWinner(a, b) {
  const left = String(a?.id || '');
  const right = String(b?.id || '');
  return (Number(b?.lastConfirmedAt) || 0) - (Number(a?.lastConfirmedAt) || 0)
    || (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0)
    || (left < right ? -1 : (left > right ? 1 : 0));
}

/** 五类稳定事实 active current 按 topicCategory + 归一化 topic 跨 tier 取唯一现行版。 */
export function pickCurrentWinners(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const key = stableCurrentKey(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const winners = new Map();
  for (const [key, list] of groups) {
    const sorted = [...list].sort(compareCurrentWinner);
    winners.set(key, sorted[0]);
  }
  return winners;
}

/** 365 天新近度：从 updatedAt / lastConfirmedAt 起算，超过 365 天记 0。 */
export function recency365(entry, now = Date.now()) {
  const at = Number(now);
  if (!Number.isFinite(at)) return 0;
  const ts = Math.max(Number(entry?.lastConfirmedAt) || 0, Number(entry?.updatedAt) || 0)
    || (Number(entry?.createdAt) || 0);
  if (!ts) return 0;
  const ageDays = Math.max(0, (at - ts) / 86400000);
  if (ageDays >= STANDING_RECENCY_DAYS) return 0;
  return Math.max(0, Math.min(1, 1 - ageDays / STANDING_RECENCY_DAYS));
}

/** 开机包 standing：0.40 retention + 0.25 importance/5 + 0.20 recency(365d) + 0.15 category/kind priority。 */
export function standingOf(entry, {
  now = Date.now(),
  retention,
  priorityByTopicCategory = {},
  priorityByKindFallback = {},
} = {}) {
  const ret = typeof retention === 'number' ? retention : 1;
  const importance = Math.max(0, Math.min(1, (Number(entry?.importance) || 3) / 5));
  const category = String(entry?.topicCategory ?? '').trim();
  const kind = String(entry?.kind ?? '').trim();
  const priority = (category && Number.isFinite(Number(priorityByTopicCategory[category]))
    ? Number(priorityByTopicCategory[category])
    : (kind && Number.isFinite(Number(priorityByKindFallback[kind]))
      ? Number(priorityByKindFallback[kind])
      : 0.4));
  return 0.40 * ret + 0.25 * importance + 0.20 * recency365(entry, now) + 0.15 * priority;
}

/**
 * 整条预算取舍（ADR-0012）：按输入顺序（已经按 score 降序）逐条加入；
 * 每次加入后若超条数 / 字数，就从当前已选集合里丢掉 score 最低的整条（并列丢后加入的）。
 * 返回 { selected, dropped }，selected 仍保持输入顺序。
 */
export function selectWithinBudget(rows = [], {
  maxItems = Infinity,
  maxChars = Infinity,
  charsOf = (row) => memoryTextChars(row?.text),
  scoreOf = (row) => 0,
  idOf = (row) => String(row?.id ?? ''),
} = {}) {
  const selected = [];
  const dropped = [];
  let chars = 0;
  for (const row of rows) {
    selected.push(row);
    chars += Math.max(0, Number(charsOf(row)) || 0);
    while (selected.length > maxItems || chars > maxChars) {
      let worstIndex = selected.length - 1;
      let worstScore = Number(scoreOf(selected[worstIndex])) || 0;
      for (let index = selected.length - 2; index >= 0; index -= 1) {
        const score = Number(scoreOf(selected[index])) || 0;
        if (score < worstScore) {
          worstScore = score;
          worstIndex = index;
        }
      }
      const [removed] = selected.splice(worstIndex, 1);
      chars -= Math.max(0, Number(charsOf(removed)) || 0);
      const overItems = selected.length + 1 > maxItems;
      const overChars = chars + Math.max(0, Number(charsOf(removed)) || 0) > maxChars;
      dropped.push({
        id: idOf(removed),
        reason: overChars ? 'maxChars' : (overItems ? 'maxItems' : 'budget'),
      });
    }
  }
  return { selected, dropped };
}

/**
 * 整句社交句判定（确定性）：NFKC → 去首尾空白 → 合并词表按最长词优先重复删除 →
 * 去标点 / emoji / 空白；剩余为空且原消息长度 <= socialMaxChars 才算社交句。
 */
export function socialSentenceResult(text, {
  socialWords = [],
  addressWords = [],
  socialParticles = [],
  socialMaxChars = 20,
} = {}) {
  let value = String(text ?? '').normalize('NFKC').trim();
  const originalLength = Array.from(value).length;
  if (!value) return { skip: false, remaining: '', originalLength: 0 };
  const vocab = [...new Set([...socialWords, ...socialParticles, ...addressWords]
    .map((word) => String(word ?? '').normalize('NFKC').trim())
    .filter(Boolean))]
    .sort((a, b) => Array.from(b).length - Array.from(a).length);
  let changed = true;
  while (changed) {
    changed = false;
    for (const word of vocab) {
      if (!word || !value.includes(word)) continue;
      value = value.split(word).join('');
      changed = true;
    }
  }
  const remaining = value.replace(/[\p{P}\p{S}\p{Z}\p{M}\s]/gu, '');
  return {
    skip: remaining === '' && originalLength <= Math.max(1, Number(socialMaxChars) || 20),
    remaining,
    originalLength,
  };
}

export function isSocialSentence(text, options = {}) {
  return socialSentenceResult(text, options).skip;
}

function lineText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 开机包单块：`【长期记忆】` + `- [kind] 完整正文`（不切正文、不带 tier/tags）。 */
export function renderBootBlock(items = [], { title = '【长期记忆】' } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  return `${title}\n${list.map((item) => `- [${String(item.kind || 'fact')}] ${lineText(item.text)}`).join('\n')}`;
}

/** 每轮召回块：`【记忆召回】…` + `- [kind] 完整正文`（无 tier、不截断）。 */
export function renderRecallBlock(items = [], {
  title = '【记忆召回】以下旧记忆可能与当前消息有关（只是线索，不是查证结论）',
} = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  return `${title}\n${list.map((item) => `- [${String(item.kind || 'fact')}] ${lineText(item.text)}`).join('\n')}`;
}
