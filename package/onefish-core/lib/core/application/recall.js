/**
 * 每轮记忆召回（ADR-0012 §3）：把「当前消息 + 最近用户原话」交给共享候选引擎，
 * 由证据门 / 可见集 / 整条预算挑出少数旧记忆，再拼成一段注入上下文。
 *
 * 本文件只负责：触发硬跳过、600ms 硬超时（AbortSignal 取消）、shadow / enforce、
 * 注入文本渲染与诊断；候选、打分、门槛与预算在 memory.retrieve 的 recall policy。
 */
import { normalizeConfig } from '../domain/config.js';
import { INJECTED_PREFIXES } from '../domain/day-messages.js';
import {
  queryTokens,
  socialSentenceResult,
  renderRecallBlock,
} from '../domain/memory-retrieval.js';

export { queryTokens };

function normalize(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 旧测试 / 手工兜底用的词面相关度（非新自动召回口径；保留导出只为兼容）。 */
export function lexicalRelevance(tokens, row) {
  if (!tokens.length) return 0;
  const haystack = normalize(`${row?.text || ''} ${(row?.tags || []).join(' ')}`);
  if (!haystack) return 0;
  let matched = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) matched += 1;
  }
  return matched / tokens.length;
}

export function createRecallService({ memory, persona = null, config = {}, logger = () => {} } = {}) {
  const options = normalizeConfig(config && typeof config === 'object' ? config : {}).recall;

  function currentAddressWords() {
    const names = [...(options.addressWords || [])];
    try {
      const cur = typeof persona?.current === 'function' ? persona.current() : null;
      if (cur?.name) names.push(String(cur.name));
    } catch {}
    try {
      const card = typeof persona?.get === 'function' ? persona.get() : null;
      if (card?.name) names.push(String(card.name));
    } catch {}
    return [...new Set(names.map((name) => String(name ?? '').trim()).filter(Boolean))];
  }

  function socialSkip(text) {
    return socialSentenceResult(text, {
      socialWords: options.socialWords,
      addressWords: currentAddressWords(),
      socialParticles: options.socialParticles,
      socialMaxChars: options.socialMaxChars,
    });
  }

  /** 硬跳过（确定性，不做“像不像招呼”的模糊意图判断）。 */
  function skipReason(text) {
    const value = String(text ?? '').trim();
    if (!value) return 'empty';
    const prefixes = [...new Set([
      ...(options.skipPrefixes || []),
      ...INJECTED_PREFIXES,
    ])].map((prefix) => String(prefix ?? '').trim()).filter(Boolean);
    for (const prefix of prefixes) {
      if (value.startsWith(prefix)) return `prefix:${prefix}`;
    }
    if (Array.from(value).length < Number(options.minContentChars || 3)) return 'short';
    if (socialSkip(value).skip) return 'social';
    return '';
  }

  /**
   * 异步构建；返回 { text, items, reason, decision, degraded, source, diagnostics, shadow?, wouldText? }。
   * text 为空表示这轮不注入（shadow / 硬跳过 / 超时 / 无命中 / 降级无命中）。
   */
  async function build({
    text,
    context = [],
    visibleIds = [],
    seen = [],
    turn = 0,
    signal = null,
  } = {}) {
    if (options.enabled === false || options.mode === 'off') {
      return {
        text: '', items: [], reason: 'disabled', decision: 'disabled', degraded: false,
        source: 'retrieve', diagnostics: { purpose: 'recall', skipped: 'disabled' },
      };
    }
    const skip = skipReason(text);
    if (skip) {
      const decision = skip.startsWith('prefix:') ? 'prefix' : skip;
      return {
        text: '', items: [], reason: skip, decision, degraded: false,
        source: 'retrieve', diagnostics: { purpose: 'recall', skipped: skip },
      };
    }

    const timeoutMs = Math.max(100, Number(options.timeoutMs) || 600);
    const controller = new AbortController();
    let timer = null;
    let outerAbort = null;
    if (signal) {
      outerAbort = () => { try { controller.abort(); } catch {} };
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', outerAbort, { once: true });
    }
    let timedOut = false;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch {}
        resolve({ timedOut: true });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    let outcome;
    try {
      const retrievePromise = Promise.resolve().then(() => memory.retrieve({
        purpose: 'recall',
        query: text,
        context,
        visibleIds,
        seen,
        signal: controller.signal,
      })).then((result) => ({ result }));
      outcome = await Promise.race([retrievePromise, timeoutPromise]);
    } catch (error) {
      const message = String(error?.message ?? error);
      logger(`记忆召回检索失败：${message}`);
      return {
        text: '', items: [], reason: 'error', decision: 'error', degraded: true,
        source: 'retrieve', error: message,
        diagnostics: { purpose: 'recall', degraded: true, degradeReason: 'error', error: message },
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && outerAbort) signal.removeEventListener('abort', outerAbort);
    }
    if (outcome?.timedOut || timedOut) {
      logger(`记忆召回超时（${timeoutMs}ms），已取消本轮检索`);
      return {
        text: '', items: [], reason: 'timeout', decision: 'timeout', degraded: true,
        source: 'retrieve', diagnostics: { purpose: 'recall', degraded: true, degradeReason: 'timeout' },
      };
    }
    const result = outcome?.result || {};
    const items = Array.isArray(result.items) ? result.items : [];
    const diagnostics = result.diagnostics && typeof result.diagnostics === 'object' ? result.diagnostics : {};
    const degraded = Boolean(diagnostics.degraded);
    if (!items.length) {
      const decision = degraded ? 'degraded' : 'no-hit';
      return {
        text: '', items: [], reason: decision, decision, degraded,
        source: 'retrieve', diagnostics,
      };
    }
    const fullText = renderRecallBlock(items);
    const shadow = options.mode === 'shadow';
    if (shadow) {
      return {
        text: '', wouldText: fullText, wouldItems: items, items,
        reason: 'ok', decision: 'ok', degraded, shadow: true,
        source: 'retrieve', diagnostics,
      };
    }
    return {
      text: fullText, items, reason: 'ok', decision: 'ok', degraded,
      shadow: false, source: 'retrieve', diagnostics,
    };
  }

  return { build, skipReason, socialSkip, options };
}

/** 从 DSH user/message 事件里取纯文本。 */
export function userMessageText(event = {}) {
  const data = event?.data || event?.event?.data || {};
  const parts = [];
  const content = data?.content ?? data?.message?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && item.type === 'text') parts.push(String(item.text || ''));
    }
  } else if (typeof data?.text === 'string') {
    parts.push(data.text);
  }
  return parts.join('\n').replace(/\n{2,}/g, '\n').trim();
}
