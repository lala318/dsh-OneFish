/**
 * 上下文注入（Host 层）。
 *
 * DSH 的 `projectToolUpdates` 会丢弃所有「不属于工具更新」的 `developer/message`：
 * 它们在会话轨迹里看得见，但不会进入模型请求。开机包、时间戳、记忆召回因此
 * 改成在 `agent/pre-step` 里作为 user 消息插到本轮消息之前。
 *
 * 只对 `onefish-core` preset 的活动日会话生效；其他 agent 原样放行。
 */
import { randomUUID } from 'node:crypto';
import { contentText } from './core/domain/consolidation.js';

export function createContextInjector({ core, ctx, logger = () => {} } = {}) {
  const agentPresets = () => {
    try { return ctx?.get?.('agentPresets') ?? ctx?.agentPresets ?? null; } catch { return null; }
  };

  function isOneFish(agent) {
    try {
      const presets = agentPresets();
      if (!presets || typeof presets.presetForSession !== 'function') return false;
      return presets.presetForSession(agent?.session) === 'onefish-core';
    } catch {
      return false;
    }
  }

  function activeSessionId() {
    try { return String(core?.session?.current?.()?.sessionId || ''); } catch { return ''; }
  }

  function contextMessage(part) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: String(part?.text || '') }],
      source: { kind: `onefish-${String(part?.kind || 'context')}` },
    };
  }

  async function preStep(payload = {}, next) {
    const decision = await next();
    if (!decision || decision.kind !== 'enter') return decision;
    if (payload.signal?.aborted) return decision;
    const batch = Array.isArray(payload.messages) ? payload.messages : [];
    if (!batch.length) return decision;

    const agent = payload.agent;
    const sessionId = String(agent?.session?.id || '').trim();
    if (!sessionId || !isOneFish(agent)) return decision;
    if (activeSessionId() !== sessionId) return decision;

    const userText = batch
      .map((message) => contentText(message?.content))
      .filter(Boolean)
      .join('\n')
      .trim();

    try {
      const prepared = await core.session.prepareContext({
        sessionId,
        turn: payload.turn,
        step: payload.step,
        userText,
        hasUserMessage: true,
      });
      if (!prepared?.parts?.length) return decision;
      return {
        ...decision,
        messages: [...prepared.parts.map(contextMessage), ...decision.messages],
      };
    } catch (error) {
      logger(`上下文注入失败 ${sessionId}：${error?.message ?? error}`);
      return decision;
    }
  }

  /** 开机包 user 消息真正落盘后，把 injecting 状态改成 injected。 */
  function handleEvent(session, event) {
    const ev = event?.event && typeof event.event === 'object' ? event.event : event;
    if (String(ev?.type || '') !== 'user/message') return;
    const sourceKind = String(ev?.data?.source?.kind || '');
    if (sourceKind !== 'onefish-boot') return;
    const sessionId = String(session?.id || ev?.sessionId || '').trim();
    if (!sessionId) return;
    try {
      const chars = contentText(ev?.data?.content).length;
      core.session.confirmBootPack({ sessionId, chars });
    } catch (error) {
      logger(`开机包状态确认失败 ${sessionId}：${error?.message ?? error}`);
    }
  }

  function register() {
    if (!ctx || typeof ctx.on !== 'function') return () => {};
    try {
      const dispose = ctx.on('agent/pre-step', preStep);
      logger('上下文注入已启用（agent/pre-step）');
      return typeof dispose === 'function' ? dispose : () => {};
    } catch (error) {
      logger(`上下文注入注册失败：${error?.message ?? error}`);
      return () => {};
    }
  }

  return { register, handleEvent, preStep };
}
