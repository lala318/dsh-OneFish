/**
 * 日会话生命周期。
 *
 * DSH 拥有会话运行时和消息历史；这里只负责：
 *   - day → sessionId 索引
 *   - 每天新建 / 封存
 *   - 把封存会话整理进全量档案
 *
 * 不保存消息正文，不组装上下文。
 */
import { dayKeyOf, normalizeDayKey, shiftDay } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import { timestampText } from '../domain/timestamp.js';
import { buildDigest, normalizeRecords } from '../domain/consolidation.js';
import { INJECTED_PREFIXES, usableMessages } from '../domain/day-messages.js';
import { buildWorklogMemory } from '../domain/worklog-memory.js';
import { buildMemoryOrganizerPrompt } from './memory-organizer.js';

function safeLimit(value, fallback = 20, max = 100) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

export function createSessionService({
  sessionIndex,
  adapter = null,
  archive = null,
  bootPack = null,
  recall = null,
  workLog = null,
  memoryMaintenance = null,
  memoryOrganizer = null,
  memoryDay = null,
  memoryManifest = null,
  memoryApply = null,
  memoryQuality = null,
  memoryAdd = null,
  dayClassifier = null,
  daySummarizer = null,
  workConclusionExtractor = null,
  config = DEFAULT_CONFIG,
  logger = () => {},
  now = () => Date.now(),
} = {}) {
  if (!sessionIndex) throw new Error('session index store is required');
  const index = sessionIndex;
  const options = { ...DEFAULT_CONFIG, ...config };
  let ensureInflight = null;
  const consolidateInflight = new Map();

  /** 仅保留真实用户原话（ADR-0012：最多 2 条、每条 300 字；排除 onefish-* 注入消息）。 */
  function userHistoryText(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return '';
    const prefixes = [...new Set([
      ...(options.recall?.skipPrefixes || []),
      ...INJECTED_PREFIXES,
    ])].map((prefix) => String(prefix ?? '').trim()).filter(Boolean);
    if (prefixes.some((prefix) => value.startsWith(prefix))) return '';
    return Array.from(value).slice(0, 300).join('');
  }

  function nextRecentUserTexts(current, userText) {
    const cleaned = userHistoryText(userText);
    const list = Array.isArray(current) ? current.slice(-2) : [];
    if (!cleaned) return list;
    if (list[list.length - 1] !== cleaned) list.push(cleaned);
    return list.slice(-2);
  }

  function cooldownIds(active, turnNo) {
    const cooldown = Math.max(0, Number(options.recall?.repeatCooldownTurns ?? 12) || 0);
    const out = new Set();
    for (const row of Array.isArray(active?.recallHistory) ? active.recallHistory : []) {
      const turn = Number(row?.turn) || 0;
      if (!Array.isArray(row?.ids) || turn <= 0) continue;
      if (turn < turnNo && turnNo - turn <= cooldown) {
        for (const id of row.ids) {
          if (id) out.add(String(id));
        }
      }
    }
    return [...out];
  }

  function appendRecallHistory(current, entry) {
    const list = Array.isArray(current) ? current.slice(-49) : [];
    list.push(entry);
    return list.slice(-50);
  }

  function currentDay() {
    return dayKeyOf(now(), { rolloverHour: options.rolloverHour });
  }

  function current() {
    return index.read().active;
  }

  function list({ limit = 20 } = {}) {
    const state = index.read();
    const rows = [
      ...(state.active ? [{ ...state.active, state: 'active' }] : []),
      ...state.recent.map((item) => ({ ...item, state: item.status })),
    ];
    return rows.slice(0, safeLimit(limit, 20, 100));
  }

  function stats() {
    const state = index.read();
    const activeDay = currentDay();
    return {
      active: Boolean(state.active),
      day: state.active?.day || '',
      sessionId: state.active?.sessionId || '',
      workspaceId: state.active?.workspaceId || '',
      workspaceTitle: state.active?.workspaceTitle || '',
      bootPackAt: state.active?.bootPackAt || 0,
      bootPackStatus: state.active?.bootPackStatus || '',
      lastTimestampTurn: state.active?.lastTimestampTurn || 0,
      lastTimestampAt: state.active?.lastTimestampAt || 0,
      timestampError: state.active?.timestampError || '',
      workspaceAttached: state.active?.workspaceAttached === true,
      currentDay: activeDay,
      recent: state.recent.length,
      pending: state.recent.filter((item) => item.status === 'pending' || item.status === 'failed').length,
      consolidated: state.recent.filter((item) => item.status === 'consolidated').length,
      retired: state.recent.filter((item) => item.status === 'retired').length,
    };
  }

  function status() {
    const state = index.read();
    return {
      active: state.active,
      recent: state.recent,
      stats: stats(),
      config: {
        rolloverHour: options.rolloverHour,
        preset: options.preset,
        titlePrefix: options.titlePrefix,
        workspaceTitle: options.workspaceTitle,
        workspacePath: options.workspacePath,
        bootMaxChars: options.bootMaxChars,
        autoConsolidate: options.autoConsolidate,
      },
    };
  }

  function noteActivity(sessionId, event = {}) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const state = index.read();
    if (!state.active || state.active.sessionId !== id) return null;
    const type = String(event?.type || event?.event?.type || '').trim();
    const isMessage = type === 'user/message' || type === 'assistant/message';
    state.active = {
      ...state.active,
      lastActivityAt: now(),
      eventCount: Number(state.active.eventCount || 0) + (isMessage ? 1 : 0),
      lastEventType: type || state.active.lastEventType || '',
    };
    index.write(state);
    return state.active;
  }

  async function ensureWorkspace() {
    if (!options.workspacePath || !adapter || typeof adapter.ensureWorkspace !== 'function') return null;
    try {
      return await adapter.ensureWorkspace({
        path: options.workspacePath,
        title: options.workspaceTitle,
      });
    } catch (error) {
      logger(`DSH workspace 准备失败 ${options.workspacePath}：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * 在 agent/pre-step 里调用：返回要插到本轮用户消息前面的上下文片段。
   *
   * DSH 会在 projectToolUpdates 里丢弃「不属于工具更新」的 developer/message，
   * 所以开机包/时间戳/召回不能再走 developer/message；这里只产出片段，由 Host
   * 在 pre-step 里作为 user 消息提前注入。
   */
  async function prepareContext({ sessionId = '', turn = 0, step = 0, userText = '', hasUserMessage = false } = {}) {
    const id = String(sessionId || '').trim();
    if (!id || !hasUserMessage) return null;
    const state = index.read();
    const active = state.active;
    if (!active || active.sessionId !== id) return null;
    const turnNo = Number(turn);
    const stepNo = Number(step);
    if (!Number.isSafeInteger(turnNo) || turnNo < 1 || !Number.isSafeInteger(stepNo) || stepNo !== 1) return null;

    const at = now();
    const parts = [];
    const patch = {};

    const staleInjecting = active.bootPackStatus === 'injecting'
      && at - Number(active.bootPackInjectingAt || 0) > 60_000;
    const bootPending = active.bootPackStatus === 'pending'
      || staleInjecting
      || (active.bootPackStatus === 'failed' && !active.bootPackAt);
    if (bootPending) {
      const built = bootPack
        ? (typeof bootPack.buildDetailed === 'function'
          ? bootPack.buildDetailed({ day: active.day, workspace: active })
          : { text: bootPack.build({ day: active.day, workspace: active }), memoryIds: [], memoryDropped: [] })
        : { text: '' };
      const text = built?.text || '';
      if (text) {
        parts.push({ kind: 'boot', text });
        patch.bootPackStatus = 'injecting';
        patch.bootPackInjectingAt = at;
        patch.bootPackError = '';
        // ADR-0012：开机包实际/即将注入的 memory ids 是后续召回可见集的来源。
        patch.bootPackMemoryIds = Array.isArray(built.memoryIds) ? built.memoryIds.map(String).slice(0, 200) : [];
        patch.bootPackMemoryDropped = Array.isArray(built.memoryDropped) ? built.memoryDropped.slice(0, 300) : [];
      } else {
        patch.bootPackStatus = 'skipped';
        patch.bootPackAt = at;
        patch.bootPackChars = 0;
        patch.bootPackError = 'boot pack unavailable';
        patch.bootPackMemoryIds = [];
        patch.bootPackMemoryDropped = [];
      }
    }

    const recallDue = recall
      && typeof recall.build === 'function'
      && Number(active.lastRecallTurn || 0) !== turnNo
      && (options.recall?.skipFirstTurn === false || turnNo > 1);
    if (recallDue) {
      const context = Array.isArray(active.recentUserTexts) ? active.recentUserTexts.slice(-2) : [];
      const visibleIds = Array.isArray(active.bootPackMemoryIds) ? active.bootPackMemoryIds.slice() : [];
      const seen = cooldownIds(active, turnNo);
      try {
        const built = await recall.build({
          text: userText,
          context,
          visibleIds,
          seen,
          turn: turnNo,
        });
        const decision = String(built?.decision || built?.reason || 'no-hit');
        const injected = Boolean(built?.text);
        const ids = Array.isArray(built?.items) ? built.items.map((item) => String(item?.id ?? '')).filter(Boolean) : [];
        if (injected) parts.push({ kind: 'recall', text: built.text });
        patch.lastRecallTurn = turnNo;
        patch.lastRecallAt = at;
        patch.lastRecallDecision = decision;
        patch.lastRecallChars = injected ? built.text.length : 0;
        patch.lastRecallError = built?.error
          ? String(built.error).slice(0, 300)
          : (built?.reason === 'timeout' ? 'timeout' : '');
        patch.recallHistory = appendRecallHistory(active.recallHistory, {
          turn: turnNo,
          at,
          ids,
          source: String(built?.source || 'retrieve').slice(0, 40),
          reason: String(built?.reason || decision).slice(0, 80),
          degraded: Boolean(built?.degraded),
          ...(built?.shadow ? { shadow: true } : {}),
        });
        if (injected) logger(`记忆召回已准备：turn ${turnNo} / ${ids.length} 条`);
        else logger(`记忆召回未注入：turn ${turnNo} / ${decision}`);
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 300);
        patch.lastRecallTurn = turnNo;
        patch.lastRecallAt = at;
        patch.lastRecallDecision = 'error';
        patch.lastRecallChars = 0;
        patch.lastRecallError = message;
        patch.recallHistory = appendRecallHistory(active.recallHistory, {
          turn: turnNo,
          at,
          ids: [],
          source: 'retrieve',
          reason: 'error',
          degraded: true,
        });
        logger(`记忆召回构建失败：${message}`);
      }
    }
    // 为下一轮保留最近用户原话（不含助手回复，不把消息原文写进诊断）。
    patch.recentUserTexts = nextRecentUserTexts(active.recentUserTexts, userText);

    // 时间戳放在最后：它离用户消息最近，模型最容易把“现在”对上这句话。
    if (options.timestamp?.enabled !== false
      && turnNo !== Number(active.lastTimestampTurn || 0)
      && turnNo !== Number(active.timestampInjectingTurn || 0)) {
      parts.push({ kind: 'time', text: timestampText(at) });
      patch.lastTimestampTurn = turnNo;
      patch.lastTimestampAt = at;
      patch.timestampInjectingTurn = 0;
      patch.timestampError = '';
    }

    if (Object.keys(patch).length) index.updateActive(patch);
    if (!parts.length) return null;
    return { parts, entry: index.read().active };
  }

  /** pre-step 注入的开机包真正落盘后，把状态从 injecting 改成 injected。 */
  function confirmBootPack({ sessionId = '', chars = 0 } = {}) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const state = index.read();
    const active = state.active;
    if (!active || active.sessionId !== id) return null;
    if (active.bootPackStatus === 'injected') return active;
    return index.updateActive({
      bootPackStatus: 'injected',
      bootPackAt: now(),
      bootPackChars: Math.max(0, Number(chars) || active.bootPackChars || 0),
      bootPackError: '',
      bootPackInjectingAt: 0,
    });
  }

  async function createDaily(day, workspace = null) {
    if (!adapter) throw new Error('DSH session adapter is not available');
    const title = `${options.titlePrefix} ${day}`;
    const created = await adapter.createDaily({
      preset: options.preset,
      title,
      day,
      workspaceId: workspace?.workspaceId || '',
      cwd: workspace?.workspacePath || options.workspacePath,
    });
    const sessionId = String(created?.sessionId || '').trim();
    if (!sessionId) throw new Error('DSH session.create returned no sessionId');
    const workspaceRequired = Boolean(workspace?.workspaceId);
    const workspaceAttached = created?.workspaceAttached === true;
    const workspaceAttachError = String(created?.workspaceAttachError || '');
    if (workspaceRequired && !workspaceAttached && workspaceAttachError) {
      logger(`日会话 workspace 未 attach：${sessionId} / ${workspaceAttachError}`);
    }
    const entry = {
      day,
      sessionId,
      preset: String(created?.preset || options.preset),
      workspaceId: String(workspace?.workspaceId || ''),
      workspaceTitle: String(workspace?.workspaceTitle || ''),
      workspacePath: String(workspace?.workspacePath || options.workspacePath || ''),
      workspaceAttached: workspaceRequired ? workspaceAttached : true,
      createdAt: now(),
      lastActivityAt: now(),
      eventCount: 0,
      status: 'active',
      bootPackAt: 0,
      bootPackChars: 0,
      bootPackStatus: 'pending',
      bootPackError: '',
      bootPackMemoryIds: [],
      bootPackMemoryDropped: [],
      lastTimestampTurn: 0,
      lastTimestampAt: 0,
      timestampInjectingTurn: 0,
      timestampError: '',
      lastRecallDecision: '',
      recallHistory: [],
      recentUserTexts: [],
      lastError: workspaceAttachError,
    };
    return entry;
  }

  function sameWorkspace(active, workspace) {
    if (!workspace) return true;
    return String(active?.workspaceId || '') === String(workspace.workspaceId || '');
  }

  /** 归档某天（DSH archive，不删除历史）；归档失败不阻塞整理。 */
  async function archiveDay(dayInput, { sessionId = '' } = {}) {
    const day = normalizeDayKey(dayInput);
    const wanted = String(sessionId || '').trim();
    const entry = (wanted ? index.findBySession(wanted) : null) || index.find(day);
    if (!entry) throw new Error(`no session index for ${day}`);
    if (entry.archivedAt) return { ...entry, skipped: true };
    if (!adapter || typeof adapter.archive !== 'function') throw new Error('DSH session adapter archive is not available');
    await adapter.archive(entry.sessionId, { stopActivity: true });
    const updated = index.updateRecent(day, { archivedAt: now() }, { sessionId: entry.sessionId });
    return updated || { ...entry, archivedAt: now() };
  }

  async function ensureToday() {
    if (ensureInflight) return ensureInflight;
    ensureInflight = (async () => {
      const day = currentDay();
      const workspace = await ensureWorkspace();
      const state = index.read();
      if (state.active?.day === day && sameWorkspace(state.active, workspace)) {
        let active = state.active;
        if (active.workspaceId && adapter && typeof adapter.attachWorkspace === 'function') {
          try {
            const attached = await adapter.attachWorkspace(active.sessionId, {
              workspaceId: active.workspaceId,
              path: active.workspacePath || options.workspacePath,
            });
            if (attached?.attached) {
              active = index.updateActive({ workspaceAttached: true, lastError: '' }) || active;
            } else if (attached?.error) {
              active = index.updateActive({ workspaceAttached: false, lastError: attached.error }) || active;
            }
          } catch (error) {
            const message = String(error?.message ?? error);
            logger(`日会话 workspace attach 重试失败 ${active.sessionId}：${message}`);
            active = index.updateActive({ workspaceAttached: false, lastError: message }) || active;
          }
        }
        // 上次进程死在注入中间：状态停在 injecting，永久卡住。超过一分钟且本进程
        // 没有在写，就当失败重来。
        const injectingAt = Number(active.bootPackInjectingAt || 0);
        const staleInjecting = active.bootPackStatus === 'injecting'
          && !active.bootPackAt
          && (!injectingAt || now() - injectingAt > 60_000);
        if ((active.bootPackStatus === 'failed' && !active.bootPackAt) || staleInjecting) {
          active = index.updateActive({
            bootPackStatus: 'pending',
            bootPackError: '',
            bootPackInjectingAt: 0,
            lastError: '',
          }) || active;
        }
        if (active.bootPackStatus === 'pending' && Number(active.eventCount || 0) > 0) {
          // 首个 step 已经过去，但不要在 ensureToday 里放弃：保留 pending，
          // 下一个 step/start 仍可安全注入（不能回到第一轮，但至少不丢内容）。
          active = index.updateActive({ bootPackError: 'waiting for next open step' }) || active;
        } else if (!active.bootPackStatus && !active.bootPackAt) {
          // 旧数据没有状态：置成 pending，交给下一次 pre-step 注入。
          active = index.updateActive({ bootPackStatus: 'pending', bootPackError: '' }) || active;
        }
        return { ...active, created: false, reused: true };
      }
      const previous = state.active;

      // 同一天但 workspace 变了：只有空会话可以无缝迁移；
      // 有消息的会话不强行搬，留给用户/后续迁移工具处理。
      if (previous && previous.day === day && !sameWorkspace(previous, workspace)) {
        if (Number(previous.eventCount || 0) > 0) {
          logger(`日会话 workspace 不一致，但当前会话已有消息，保留原会话 ${previous.sessionId}`);
          return { ...previous, created: false, reused: true, workspaceMismatch: true };
        }
        const created = await createDaily(day, workspace);
        index.sealActive({ status: 'retired', sealedAt: now() });
        try {
          await adapter.archive(previous.sessionId, { stopActivity: true });
          index.updateRecent(previous.day, { archivedAt: now() }, { sessionId: previous.sessionId });
        } catch (error) {
          logger(`旧 workspace 会话归档失败 ${previous.sessionId}：${error?.message ?? error}`);
        }
        index.setActive(created);
        logger(`日会话已迁移到 workspace：${day} / ${created.sessionId}`);
        return { ...created, created: true, previousDay: previous.day, migrated: true };
      }

      const created = await createDaily(day, workspace);
      if (previous) {
        index.sealActive({ status: 'pending', sealedAt: now() });
        if (options.autoConsolidate) {
          // 封存后先归档旧会话，再异步整理；整理失败留 pending。
          queueMicrotask(() => {
            archiveDay(previous.day)
              .catch((error) => logger(`旧会话归档失败 ${previous.day}：${error?.message ?? error}`))
              .finally(() => consolidateDay(previous.day).catch((error) => {
                logger(`日终整理失败 ${previous.day}：${error?.message ?? error}`);
              }));
          });
        }
      }
      index.setActive(created);
      logger(`日会话已创建：${day} / ${created.sessionId}${workspace ? ` @ ${workspace.workspaceTitle}` : ''}`);
      return { ...created, created: true, previousDay: previous?.day || '' };
    })().finally(() => {
      ensureInflight = null;
    });
    return ensureInflight;
  }

  function seal(dayInput) {
    const day = normalizeDayKey(dayInput);
    const state = index.read();
    if (state.active?.day === day) {
      const sealed = index.sealActive({ status: 'pending', sealedAt: now() });
      logger(`日会话已封存：${day}`);
      return sealed;
    }
    return state.recent.find((item) => item.day === day) || null;
  }

  /** 当天全部工作记录；工作摘要是「工作集合 + 这份 jsonl」的素材。 */
  function readWorkRecords(day) {
    if (!workLog) return [];
    try {
      if (typeof workLog.readDay === 'function') return workLog.readDay(day) || [];
      if (typeof workLog.read === 'function') return workLog.read({ day, limit: 100, full: true }) || [];
      return [];
    } catch (error) {
      logger(`工作记录读取失败 ${day}：${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * 整理器输入收口（ADR-0010 §4.3）：只留分类结果里的「日常」集合。
   *
   * 分类结果带逐条 id（seq 或 mN），按 id 过滤出日常 events；没有逐条结果时
   * 退回集合本身。工作集合与 `work/log/<day>.jsonl` 都不进整理器。
   */
  function dailyEventsOf(classified) {
    const rows = Array.isArray(classified?.messages) ? classified.messages : [];
    if (rows.length) {
      const dailyIds = new Set((Array.isArray(classified?.dailyIds) ? classified.dailyIds : []).map(String));
      return rows
        .filter((row) => row?.kind === 'daily' || dailyIds.has(String(row?.id)))
        .map((row) => ({
          ...(row?.message && typeof row.message === 'object' ? row.message : {}),
          id: String(row?.id ?? ''),
        }));
    }
    return (Array.isArray(classified?.daily) ? classified.daily : [])
      .filter((message) => message && typeof message === 'object')
      .map((message, index) => ({
        ...message,
        id: String(message?.seq || `m${index + 1}`),
      }));
  }

  /**
   * 整理某天：写档案 → 记忆维护 → 记忆整理分身 → 日摘要 → 结论提炼 → 工作记忆条目。
   *
   * 关键约束：`consolidated` 只能最后写。派生步骤各自用时间戳记账，失败就把整天
   * 退回 pending，交给 runPending 重试；已经在旧版本里被标成 consolidated 的天，
   * 只补摘要，不重跑记忆整理。
   */
  async function consolidateDay(dayInput, { force = false, sessionId = '' } = {}) {
    const day = normalizeDayKey(dayInput);
    const wanted = String(sessionId || '').trim();
    const entry = (wanted ? index.findBySession(wanted) : null) || index.find(day);
    if (!entry) throw new Error(`no session index for ${day}`);
    if (entry.day !== day) throw new Error(`session ${entry.sessionId} is not day ${day}`);
    const activeSessionId = index.read().active?.sessionId || '';
    // 只拒绝「这个会话还在当值」；同一天被回收的旧会话仍然可以整理。
    if (activeSessionId && activeSessionId === entry.sessionId) {
      throw new Error(`cannot consolidate active day ${day}; seal it first`);
    }
    const summaryState = daySummarizer && archive && typeof archive.summaryStatus === 'function'
      ? archive.summaryStatus(day).status
      : 'done';
    // 摘要缺失（没生成过 / 上次失败）也算没整理完；summaryAt 有值表示已确认处理过。
    const summaryNeeded = Boolean(daySummarizer && archive) && !entry.summaryAt && summaryState !== 'done';
    if (!force && !summaryNeeded && entry.status === 'consolidated' && entry.archivePath && entry.consolidatedAt) {
      return { ...entry, skipped: true };
    }
    const inflightKey = `${day}|${entry.sessionId}`;
    if (consolidateInflight.has(inflightKey)) return consolidateInflight.get(inflightKey);
    const task = (async () => {
      if (!adapter) throw new Error('DSH session adapter is not available');
      if (!archive) throw new Error('archive service is not available');
      const patch = (value) => index.updateRecent(day, value, { sessionId: entry.sessionId });

      const records = await adapter.history(entry.sessionId);
      const result = archive.consolidateDay({ day, sessionId: entry.sessionId, records });
      let updated = patch({
        archivePath: result.archivePath,
        digestPath: result.digestPath,
        sourceHash: result.sourceHash,
        archivedAt: entry.archivedAt || now(),
        lastError: '',
      }) || entry;

      // 旧版本把 consolidated 写得比派生步骤早；这类天只补缺的摘要，不重跑模型。
      const legacyDone = entry.status === 'consolidated';
      const memoryDone = Boolean(updated.memoryMaintainedAt) || (legacyDone && !force);
      const consolidateDone = Boolean(updated.memoryConsolidatedAt) || (legacyDone && !force);
      const failures = [];

      // 对话分域：写档案之后、记忆维护之前。分类失败就不写摘要、不提炼记忆，
      // 由下面统一的 failures 处理退回 pending；下次重跑重新分类。
      let classified = null;
      let classificationFailed = false;
      if (result.count > 0 && dayClassifier) {
        try {
          classified = await dayClassifier.classify({
            day,
            messages: normalizeRecords(records),
            skipPrefixes: options.recall?.skipPrefixes || [],
          });
        } catch (error) {
          classificationFailed = true;
          const message = String(error?.message ?? error);
          failures.push(message.startsWith('对话分域：') ? message : `对话分域：${message}`);
        }
      } else if (result.count > 0) {
        // 没有分域器的旧装配：没有域可分，全部可用消息按日常处理，不额外调用模型。
        classified = {
          daily: usableMessages(normalizeRecords(records), { skipPrefixes: options.recall?.skipPrefixes || [] }),
          work: [],
        };
      }
      const dailyMessages = classified?.daily || [];
      const workMessages = classified?.work || [];
      // 整理器只吃日常集合（ADR-0010 §4.3）；分类失败时这一份也不成立。
      const dailyEvents = classificationFailed ? [] : dailyEventsOf(classified);
      const workRecords = classificationFailed ? [] : readWorkRecords(day);
      const hasDailyMaterial = dailyMessages.length > 0;
      const hasWorkMaterial = workMessages.length > 0 || workRecords.length > 0;

      if (!classificationFailed && memoryMaintenance && !memoryDone) {
        try {
          await memoryMaintenance({ day, digestPath: result.digestPath, sessionId: entry.sessionId });
          updated = patch({ memoryMaintainedAt: now() }) || updated;
        } catch (error) {
          failures.push(`记忆维护：${String(error?.message ?? error)}`);
        }
      }
      if (!classificationFailed && memoryOrganizer && !consolidateDone) {
        // ADR-0010 §4.3：整理分身只吃日常集合，工作集合与 work/log/<day>.jsonl 都不进这里。
        // 整理输入先落成只读文件，memory_day_read 再分页读；整理器提示词也写死只整理日常。
        if (!dailyEvents.length) {
          // 当天没有日常素材（只有工作、或压根没消息）：不调模型，记一笔完成，
          // 免得每次 pending 重跑都空跑一次整理。
          updated = patch({ memoryConsolidatedAt: now() }) || updated;
        } else {
          try {
            const digest = buildDigest({
              day,
              sessionId: entry.sessionId,
              messages: dailyEvents,
              sourceHash: result.sourceHash,
            });
            const prepared = memoryDay
              ? memoryDay.prepareInput({
                day,
                events: dailyEvents,
                skipPrefixes: options.recall?.skipPrefixes || [],
              })
              : null;
            if (prepared && prepared.count === 0) {
              // 过滤注入后一条日常都不剩：同样不建整理会话，直接记完成。
              updated = patch({ memoryConsolidatedAt: now() }) || updated;
              logger(`当天没有日常素材，跳过记忆整理：${day}`);
            } else {
              // 阶段 2：代码先生成整理清单并落盘（state/memory-runs/<day>.manifest.json），
              // 提示词把清单摆给整理分身；memory MCP 进程读同一份清单校验 memory_apply_ops。
              const manifest = memoryManifest
                ? await memoryManifest.generate({ day, sourceHash: result.sourceHash })
                : null;
              if (memoryApply && manifest) memoryApply.begin({ day, runId: manifest.runId });
              const prompt = buildMemoryOrganizerPrompt({ day, manifest });
              // 整理器是 adapter 对象（createDshMemoryOrganizer 返回 { organize }），不是裸函数；
              // 和 dayClassifier / daySummarizer / workConclusionExtractor 一样按对象调用。
              let summaryText = '';
              try {
                const summary = await memoryOrganizer.organize({
                  day,
                  digest,
                  events: dailyEvents,
                  prompt,
                  dayInputPath: prepared?.inputPath || '',
                  sourceHash: result.sourceHash,
                  sessionId: entry.sessionId,
                  runId: manifest?.runId || '',
                  manifestPath: manifest ? `state/memory-runs/${day}.manifest.json` : '',
                  manifest: manifest || undefined,
                });
                summaryText = String(summary ?? '').trim();
                if (!summaryText) throw new Error('记忆整理会话没有返回小结');
              } finally {
                // 即使整理会话失败/超时，也把该轮未修正的 rejected op 固化进主人待裁清单。
                if (memoryApply) {
                  try { memoryApply.finalize({ day }); }
                  catch (error) { logger(`记忆整理待裁清单收尾失败 ${day}：${error?.message ?? error}`); }
                }
              }
              if (memoryDay) memoryDay.writeSummary(day, summaryText);
              else logger(`记忆整理小结 ${day}：${summaryText}`);
              updated = patch({ memoryConsolidatedAt: now() }) || updated;
              logger(`记忆整理完成：${day}（新增/更新/替代/软删见 state/memory-runs/${day}.md）`);
            }
          } catch (error) {
            failures.push(`记忆整理：${String(error?.message ?? error)}`);
          }
        }
      }
      if (!classificationFailed && daySummarizer && archive && result.count === 0 && !updated.summaryAt) {
        // 空白天不需要摘要，记一笔避免每次启动都重新判定。
        updated = patch({ summaryAt: now() }) || updated;
      }
      if (!classificationFailed && daySummarizer && archive && result.count > 0) {
        try {
          const existing = typeof archive.readSummary === 'function' ? archive.readSummary(day) : null;
          const existingWork = workLog && typeof workLog.readSummary === 'function'
            ? workLog.readSummary(day)
            : null;
          const dailyMatches = Boolean(existing) && existing.sourceHash === result.sourceHash;
          // 历史已 consolidated 的天不回补工作摘要，避免重写历史；
          // pending 的天只要缺一份，就按「两份都缺」重新生成。
          const workMatches = !hasWorkMaterial
            || legacyDone
            || (Boolean(existingWork) && existingWork.sourceHash === result.sourceHash);
          const needSummary = force || summaryNeeded || !dailyMatches || !workMatches;
          if (needSummary && (hasDailyMaterial || hasWorkMaterial)) {
            if (hasWorkMaterial && (!workLog || typeof workLog.writeSummary !== 'function')) {
              throw new Error('工作摘要需要 workLog');
            }
            const summary = await daySummarizer.summarizeSplit({
              day,
              dailyMessages,
              workMessages,
              workRecords,
              skipPrefixes: options.recall?.skipPrefixes || [],
            });
            const dailyText = String(summary?.dailyText || '').trim();
            const workText = String(summary?.workText || '').trim();
            if (hasDailyMaterial && !dailyText) throw new Error('日常摘要为空');
            if (hasWorkMaterial && !workText) throw new Error('工作摘要为空');
            if (!dailyText) throw new Error('日常摘要为空');
            // ADR §3.6：先写工作摘要，后写日常摘要；解析全部通过后才落盘。
            if (hasWorkMaterial) {
              workLog.writeSummary(day, { text: workText, sourceHash: result.sourceHash });
            }
            archive.writeSummary(day, { text: dailyText, sourceHash: result.sourceHash });
          }
          updated = patch({ summaryAt: now() }) || updated;
        } catch (error) {
          const message = String(error?.message ?? error);
          logger(`日摘要压缩失败 ${day}：${message}`);
          archive.writeSummaryError?.(day, message);
          failures.push(`日摘要：${message}`);
        }
      }

      // 工作记忆条目（ADR-0010 §4.1）：先把当天工作摘要提炼成 3–5 条项目级结论
      // （§3.5 第 3 次调用，位置在摘要成功之后、写条目前）；提炼失败或输出不合格
      // 只降级成「工作摘要规则压缩到 200 字」，不进 failures、不让当天 pending。
      // 条目 id 固定 worklog:<day>，同 id 重复写入是替换；当天没有工作记录就不写。
      // 条目写入失败只让当天 pending，下次重跑时摘要已 summaryAt、不再重写，只补
      // 这一条（ADR §3.6）；force 重跑会重写摘要，这里跟着刷新条目。
      if (!classificationFailed && memoryAdd && workRecords.length && updated.summaryAt) {
        let workSummary = null;
        try {
          workSummary = workLog && typeof workLog.readSummary === 'function'
            ? workLog.readSummary(day)
            : null;
        } catch (error) {
          logger(`工作摘要读取失败 ${day}：${error?.message ?? error}`);
          workSummary = null;
        }
        let workConclusions = [];
        if (workSummary?.text && workConclusionExtractor) {
          try {
            workConclusions = await workConclusionExtractor.extract({
              day,
              records: workRecords,
              workSummary: workSummary.text,
            });
          } catch (error) {
            logger(`工作结论提炼降级 ${day}：${error?.message ?? error}`);
            workConclusions = [];
          }
        }
        try {
          const entry = workSummary?.text
            ? buildWorklogMemory({ day, text: workSummary.text, conclusions: workConclusions })
            : null;
          if (entry) {
            await memoryAdd(entry);
            updated = patch({ workMemoryAt: now() }) || updated;
          }
        } catch (error) {
          failures.push(`工作记忆：${String(error?.message ?? error)}`);
        }
      }

      // 质量度量报告（ADR-0011 §9）：只读快照，写 state/memory-runs/<day>.quality.json；
      // 摘要由 memoryQuality 内部写一行到 plugin.log。报告失败只记日志，不影响日终状态。
      // 放在 worklog 记忆之后，这样当天生成的系统条目也反映在盘面上（质量度量本身排除系统条目）。
      if (memoryQuality) {
        try {
          const quality = await memoryQuality.report({ day, at: now() });
          if (quality?.warnings?.length) {
            logger(`记忆质量告警 ${day}：${quality.warnings.map((item) => item.message).join('；')}`);
          }
        } catch (error) {
          logger(`记忆质量报告生成失败 ${day}：${error?.message ?? error}`);
        }
      }

      const attempts = Number(updated.attempts || 0) + 1;
      if (failures.length) {
        // 旧版本已标 consolidated 的天只补摘要；补不上时保持原状态，别把它降级。
        updated = patch({
          status: legacyDone ? 'consolidated' : 'pending',
          attempts,
          ...(legacyDone ? {} : { consolidatedAt: 0 }),
          lastError: failures.join('; '),
        }) || updated;
        logger(`日终整理未完成：${day}（${failures.join('；')}）`);
        return { ...updated, ...result, skipped: Boolean(result.skipped), incomplete: true, failures };
      }
      updated = patch({ status: 'consolidated', attempts, consolidatedAt: now(), lastError: '' }) || updated;
      logger(`日终整理完成：${day}（${result.count} 条消息）`);
      return { ...updated, ...result, skipped: Boolean(result.skipped) };
    })().catch((error) => {
      const message = String(error?.message ?? error);
      // 旧版本已经标成 consolidated 的天，补摘要失败时不要把它降级成 failed。
      const keepStatus = entry.status === 'consolidated';
      index.updateRecent(day, {
        status: keepStatus ? 'consolidated' : 'failed',
        attempts: Number(entry.attempts || 0) + 1,
        lastError: message,
      }, { sessionId: entry.sessionId });
      logger(`日终整理失败：${day}（${message}）`);
      throw error;
    }).finally(() => {
      consolidateInflight.delete(inflightKey);
    });
    consolidateInflight.set(inflightKey, task);
    return task;
  }

  async function runPending({ limit = 10 } = {}) {
    const state = index.read();
    const activeSessionId = state.active?.sessionId || '';
    // 自动补摘要只回看最近三天：再往前的天用规则提炼兜底就够了，避免每次启动
    // 都去重跑一堆历史模型调用。
    const summaryCutoff = shiftDay(currentDay(), -3);
    const rows = state.recent
      .filter((item) => item.sessionId !== activeSessionId)
      .filter((item) => {
        if (item.status === 'pending' || item.status === 'failed') return true;
        // 回收过的会话也要补整理，否则那天没有档案、也没有记忆。
        if (item.status === 'retired' && !item.consolidatedAt) return true;
        // 旧版本把摘要失败当成已完成：最近几天补摘要，consolidateDay 内部不会重跑模型。
        if (item.status === 'consolidated' && Number(item.attempts || 0) < 3
          && item.day >= summaryCutoff
          && daySummarizer && typeof archive?.summaryStatus === 'function'
          && archive.summaryStatus(item.day).status !== 'done') return true;
        return false;
      })
      .slice(0, safeLimit(limit, 10, 100));
    const results = [];
    for (const row of rows) {
      if (!row.archivedAt) {
        try {
          results.push(await archiveDay(row.day, { sessionId: row.sessionId }));
        } catch (error) {
          results.push({ day: row.day, archiveError: String(error?.message ?? error) });
        }
      }
      try {
        results.push(await consolidateDay(row.day, { sessionId: row.sessionId }));
      } catch (error) {
        results.push({ day: row.day, error: String(error?.message ?? error) });
      }
    }
    return results;
  }

  async function retire(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) throw new Error('sessionId is required');
    if (!adapter) throw new Error('DSH session adapter is not available');
    // 只整理这个会话真正对应的那一天；找不到索引就不要拿“今天”去顶。
    const before = index.findBySession(id);
    const day = before?.day || '';
    await adapter.archive(id, { stopActivity: true });
    const state = index.read();
    if (state.active?.sessionId === id) {
      index.sealActive({ status: 'retired', sealedAt: now() });
    }
    let found = null;
    for (const item of index.read().recent) {
      if (item.sessionId === id) {
        found = index.updateRecent(item.day, {
          status: 'retired',
          retiredAt: now(),
          archivedAt: now(),
        }, { sessionId: id });
      }
    }
    const result = found || { sessionId: id, archivedAt: now() };
    // 回收不等于「不用整理」：DSH 会话已经归档，但档案、记忆、摘要还得补上。
    // 放在后台跑，接口本身立即返回；失败留 pending，下次启动 runPending 重试。
    if (day && options.autoConsolidate) {
      queueMicrotask(() => {
        archiveDay(day, { sessionId: id })
          .catch((error) => logger(`回收后归档失败 ${day}：${error?.message ?? error}`))
          .finally(() => consolidateDay(day, { sessionId: id })
            .catch((error) => logger(`回收后整理失败 ${day}：${error?.message ?? error}`)));
      });
    }
    return result;
  }

  async function bootstrap() {
    const result = await ensureToday();
    if (options.consolidateOnBootstrap) {
      queueMicrotask(() => {
        runPending().catch((error) => logger(`启动补整理失败：${error?.message ?? error}`));
      });
    }
    return result;
  }

  return {
    current,
    list,
    stats,
    status,
    ensureToday,
    seal,
    archiveDay,
    consolidateDay,
    prepareContext,
    confirmBootPack,
    runPending,
    retire,
    noteActivity,
    bootstrap,
  };
}
