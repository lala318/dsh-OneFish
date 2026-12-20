/**
 * DSH 一次性补全适配器：为夜间记忆整理开一个临时会话，等它输出 JSON 后归档。
 *
 * 只由 Host 注入；Core 不认识 DSH。失败时抛错，由 session 层记录并保留确定性维护结果。
 */
import { randomUUID } from 'node:crypto';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// DSH 的 assistant/message 里既有正文，也有 reasoning；只取正文，别把思考过程
// 当成结果。没有 type 的旧格式按正文处理。
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text']);

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (!isObject(part)) return '';
    const type = String(part.type || '').trim();
    if (type && !TEXT_PART_TYPES.has(type)) return '';
    return String(part.text ?? part.content ?? '');
  }).filter(Boolean).join('\n');
}

function assistantText(record) {
  const event = isObject(record?.event) ? record.event : record;
  if (!isObject(event) || String(event.type || '') !== 'assistant/message') return '';
  const data = isObject(event.data) ? event.data : {};
  const message = isObject(data.message) ? data.message : data;
  return contentText(message.content ?? data.content ?? message.text ?? data.text).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDshCompletion({
  sessionController,
  workspaceRegistry = null,
  preset = 'onefish-core',
  cwd = '',
  logger = () => {},
  timeoutMs = 180_000,
  pollMs = 1_500,
} = {}) {
  if (!sessionController) return null;
  const defaultTimeoutMs = Math.max(10_000, Number(timeoutMs) || 180_000);

  /** 本次调用超时：options.timeoutMs / request.timeoutMs 优先，否则用适配器默认值。 */
  function resolveTimeoutMs(options = {}, request = {}) {
    const raw = options?.timeoutMs ?? request?.timeoutMs;
    if (raw === undefined || raw === null || raw === '') return defaultTimeoutMs;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(10_000, Math.floor(n)) : defaultTimeoutMs;
  }

  async function waitForAnswer(sessionId, deadline, effectiveTimeoutMs) {
    let last = '';
    while (Date.now() < deadline) {
      try {
        const page = await sessionController.events({
          address: { kind: 'session', sessionId },
          maxMessages: 200,
        }, AbortSignal.timeout(30_000));
        for (const record of asArray(page?.records)) {
          const text = assistantText(record);
          if (text) last = text;
        }
        if (last) return last;
      } catch (error) {
        logger(`记忆整理会话读取失败：${error?.message ?? error}`);
      }
      await sleep(Math.max(250, Number(pollMs) || 1_500));
    }
    logger(`记忆整理会话超时：${sessionId}（${effectiveTimeoutMs}ms）`);
    throw new Error(`记忆整理会话超时：${sessionId}`);
  }

  /**
   * 跑一次一次性补全，返回助手文本。
   *
   * 调用方有两种写法：`complete(promptString)`（日摘要）和
   * `complete({ system, user })`（记忆提炼）。这里统一收口，避免某一边
   * 传字符串时被解构成两个空字段、发出一条空白 prompt。
   */
  async function complete(input = {}, options = {}) {
    const request = typeof input === 'string' ? { user: input } : (input && typeof input === 'object' ? input : {});
    const system = String(request.system || '').trim();
    const user = String(request.user || '').trim();
    const promptText = [system, user].filter(Boolean).join('\n\n');
    if (!promptText) throw new Error('completion prompt is empty');
    const effectiveTimeoutMs = resolveTimeoutMs(options, request);

    let workspaceId = '';
    let workspaceEntity = null;
    if (workspaceRegistry) {
      try {
        const path = String(cwd || '').trim() || undefined;
        workspaceEntity = path && typeof workspaceRegistry.resolveByPath === 'function'
          ? (await workspaceRegistry.resolveByPath(path))
          : null;
        if (!workspaceEntity && typeof workspaceRegistry.create === 'function') {
          workspaceEntity = await workspaceRegistry.create(path, 'onefish-memory');
        }
        workspaceId = String(workspaceEntity?.id || '');
      } catch (error) {
        logger(`记忆整理 workspace 准备失败：${error?.message ?? error}`);
      }
    }

    const created = await sessionController.create({
      agentPreset: preset,
      ...(workspaceId ? { workspaceId } : {}),
      ...(!workspaceId && cwd ? { cwd } : {}),
    });
    const sessionId = String(created?.sessionId || '').trim();
    if (!sessionId) throw new Error('记忆整理会话创建失败');
    try {
      if (workspaceEntity && typeof workspaceEntity.attachSession === 'function'
        && !(Array.isArray(workspaceEntity.sessionIds) && workspaceEntity.sessionIds.includes(sessionId))) {
        try { await workspaceEntity.attachSession(sessionId); } catch (error) {
          logger(`记忆整理会话 attach 失败：${error?.message ?? error}`);
        }
      }
      if (typeof sessionController.rename === 'function') {
        try { await sessionController.rename({ sessionId, title: `memory-consolidate-${new Date().toISOString().slice(0, 10)}` }); } catch {}
      }
      const deadline = Date.now() + effectiveTimeoutMs;
      await sessionController.prompt({
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, AbortSignal.timeout(effectiveTimeoutMs));
      return await waitForAnswer(sessionId, deadline, effectiveTimeoutMs);
    } finally {
      try {
        if (workspaceRegistry && typeof workspaceRegistry.archiveSession === 'function') {
          await workspaceRegistry.archiveSession(sessionId, { stopActivity: true });
        } else if (typeof sessionController.closeSession === 'function') {
          await sessionController.closeSession({ sessionId });
        } else if (typeof sessionController.deleteSession === 'function') {
          await sessionController.deleteSession({ sessionId });
        }
      } catch (error) {
        logger(`记忆整理会话清理失败：${error?.message ?? error}`);
      }
    }
  }

  return { complete };
}
