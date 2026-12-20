/**
 * 日终记忆整理会话（DSH 适配器）。
 *
 * 新建一个 onefish-memory preset 的临时会话，发一条整理提示词，等整个 turn
 *（含所有工具调用）以 turn/end 结束，然后取最后一条助手正文当小结。会话结束
 *（成功或失败）按 completion 的做法归档/关闭，不留活会话。
 *
 * 不依赖 DSH 插件宿主；只通过注入的 sessionController / workspaceRegistry 工作。
 */
import { randomUUID } from 'node:crypto';

const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text']);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

function eventOf(record) {
  return isObject(record?.event) ? record.event : record;
}

function assistantText(record) {
  const event = eventOf(record);
  if (!isObject(event) || String(event.type || '') !== 'assistant/message') return '';
  const data = isObject(event.data) ? event.data : {};
  const message = isObject(data.message) ? data.message : data;
  // reasoning 不是小结；只取 text part。
  return contentText(message.content ?? data.content ?? message.text ?? data.text).trim();
}

function reasonKind(event) {
  const reason = event?.data?.reason;
  if (typeof reason === 'string') return reason;
  return String(reason?.kind || '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDshMemoryOrganizer({
  sessionController,
  workspaceRegistry = null,
  preset = 'onefish-memory',
  cwd = '',
  logger = () => {},
  now = () => Date.now(),
  timeoutMs = 15 * 60_000,
  pollMs = 1_500,
} = {}) {
  if (!sessionController) return null;

  async function prepareWorkspace() {
    if (!workspaceRegistry) return null;
    try {
      const path = String(cwd || '').trim() || undefined;
      const workspace = path && typeof workspaceRegistry.resolveByPath === 'function'
        ? (await workspaceRegistry.resolveByPath(path))
        : null;
      if (workspace) return workspace;
      if (typeof workspaceRegistry.create === 'function') {
        return await workspaceRegistry.create(path, 'onefish-memory');
      }
    } catch (error) {
      logger(`记忆整理 workspace 准备失败：${error?.message ?? error}`);
    }
    return null;
  }

  async function cleanup(sessionId) {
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

  /**
   * 轮询会话事件，直到看到 turn/end。
   *
   * 没有 turn/end 时绝不当成功返回（即使已经有助手文本），因为那可能只是
   * 调用工具前的过渡话；超时按失败抛错。
   */
  async function waitForTurnEnd(sessionId, deadline, effectiveTimeoutMs) {
    let lastAssistant = '';
    while (now() < deadline) {
      let page = null;
      try {
        page = await sessionController.events({
          address: { kind: 'session', sessionId },
          maxMessages: 200,
        }, AbortSignal.timeout(Math.min(30_000, Math.max(1, deadline - now()))));
      } catch (error) {
        logger(`记忆整理会话读取失败：${error?.message ?? error}`);
      }
      let ended = null;
      let finalAssistant = '';
      for (const record of asArray(page?.records)) {
        const event = eventOf(record);
        const type = String(event?.type || '');
        if (type === 'assistant/message') {
          const text = assistantText(event);
          if (text) {
            lastAssistant = text;
            finalAssistant = text;
          }
        } else if (type === 'turn/end') {
          ended = event;
          break;
        }
      }
      if (ended) {
        const kind = reasonKind(ended);
        if (kind && kind !== 'completed') {
          throw new Error(`记忆整理会话未正常完成：${kind}`);
        }
        const summary = finalAssistant || lastAssistant;
        if (!summary) throw new Error('记忆整理会话没有返回小结');
        logger(`记忆整理会话结束：${sessionId}（小结 ${summary.length} 字）`);
        return summary;
      }
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(Math.max(1, Number(pollMs) || 1_500), remaining));
    }
    logger(`记忆整理会话超时：${sessionId}（${effectiveTimeoutMs}ms）`);
    throw new Error(`记忆整理会话超时：${sessionId}`);
  }

  /**
   * 跑一次整理会话。
   *
   * @param {{day: string, prompt: string}} input
   * @returns {Promise<string>} 会话最后的助手正文（整理小结）
   */
  async function organize(input = {}) {
    const day = String(input.day ?? '').trim();
    const promptText = String(input.prompt ?? '').trim();
    if (!day) throw new Error('记忆整理缺少 day');
    if (!promptText) throw new Error('记忆整理 prompt 为空');

    const startedAt = now();
    const timeout = Math.max(10, Number(timeoutMs) || 15 * 60_000);
    const deadline = startedAt + timeout;
    const workspace = await prepareWorkspace();
    const created = await sessionController.create({
      agentPreset: preset,
      ...(workspace?.id ? { workspaceId: workspace.id } : {}),
      ...(!workspace?.id && cwd ? { cwd } : {}),
    });
    const sessionId = String(created?.sessionId || '').trim();
    if (!sessionId) throw new Error('记忆整理会话创建失败');

    try {
      if (workspace && typeof workspace.attachSession === 'function'
        && !(Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))) {
        try { await workspace.attachSession(sessionId); } catch (error) {
          logger(`记忆整理会话 attach 失败：${error?.message ?? error}`);
        }
      }
      if (typeof sessionController.rename === 'function') {
        try {
          await sessionController.rename({ sessionId, title: `memory-organize-${day}` });
        } catch (error) {
          logger(`记忆整理会话重命名失败：${error?.message ?? error}`);
        }
      }
      await sessionController.prompt({
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, AbortSignal.timeout(timeout));
      logger(`记忆整理会话已创建：${sessionId}（${day}，preset=${preset}）`);
      return await waitForTurnEnd(sessionId, deadline, timeout);
    } finally {
      await cleanup(sessionId);
    }
  }

  return { organize };
}
