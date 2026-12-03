/**
 * 组件消息 broker（DSH 侧）。
 *
 * 组件只调用 scoped handle 的 session.submit；这里负责：
 *   - 把入站信封包装成 DSH prompt
 *   - 串行排队，避免同一天会话并发 turn
 *   - 把 assistant 文本在 turn/end 交给 auto 模式组件
 *
 * 归属规则（2026-12 起）：
 *   - DSH 发 `agent/inbox/spliced` 时，只有正文和本组件刚发出的 prompt 对得上，
 *     才算这一轮属于组件；用户自己在界面里发的 turn 不会被当成组件的回复。
 *   - 老宿主没有 splice 事件时退回「下一个 turn/start 就是我们的」。
 *   - auto 模式有看门狗：等不到 turn/end 就放弃并回一条 error，不把队列卡死。
 *   - 同一个 requestId 只投递一次，重复提交拿到同一份结果。
 *
 * 注意：MVP 用 FIFO 对应 turn；DSH UI 自己发起的 turn 不参与这个队列。
 */
import { randomUUID } from 'node:crypto';
import { contentText } from '../../domain/consolidation.js';

const CHANNEL_PREFIX = '【频道】';

function formatInbound(envelope, extra = '') {
  const user = envelope.user
    ? `${envelope.user.name || ''}${envelope.user.name && envelope.user.id ? ' / ' : ''}${envelope.user.id || ''}`
    : 'unknown';
  return [
    `${CHANNEL_PREFIX}${envelope.channelKey}`,
    `【来源】${envelope.componentId || ''}`,
    `【用户】${user || 'unknown'}`,
    extra,
    `【消息】${envelope.text}`,
  ].filter(Boolean).join('\n');
}

function textOfEvent(event) {
  const data = event?.data;
  const message = data?.message ?? data;
  return contentText(message?.content ?? data?.content ?? '').trim();
}

/** `agent/inbox/spliced` 里插入的文本块。 */
function splicedTexts(event) {
  const inserted = Array.isArray(event?.data?.inserted) ? event.data.inserted : [];
  const texts = [];
  for (const item of inserted) {
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      const text = String(part?.text ?? '').trim();
      if (text) texts.push(text);
    }
  }
  return texts;
}

function matchesPrompt(texts, promptText) {
  const head = String(promptText || '').slice(0, 120);
  if (!head) return false;
  return texts.some((text) => text.includes(head) || head.includes(text.slice(0, 120)));
}

export function createDshComponentBroker({
  core,
  sessionController,
  components,
  logger = () => {},
  autoTimeoutMs = 180_000,
  requestTtlMs = 10 * 60_000,
} = {}) {
  const queue = [];
  let current = null;
  let pumping = false;
  let activeSessionId = '';
  let watchdog = null;
  const requests = new Map();

  function isAutoMode(item) {
    const record = components?.get?.(item.componentId);
    return record?.manifest?.capabilities?.channel?.outbound === 'auto';
  }

  function formatPrompt(item) {
    const record = components?.get?.(item.componentId);
    const canRender = record?.manifest?.capabilities?.context === true;
    const extra = canRender && typeof record?.component?.renderPrompt === 'function'
      ? record.component.renderPrompt(item.envelope)
      : '';
    return formatInbound(item.envelope, extra);
  }

  function clearWatchdog() {
    if (!watchdog) return;
    clearTimeout(watchdog);
    watchdog = null;
  }

  function armWatchdog(item) {
    clearWatchdog();
    const ms = Math.max(10, Number(autoTimeoutMs) || 180_000);
    watchdog = setTimeout(() => {
      if (current !== item) return;
      const error = new Error('等待 turn/end 超时，已放弃这一轮');
      logger(`组件 ${item.componentId} 等待 turn/end 超时（${ms}ms）`);
      emitError(item, error);
      current = null;
      watchdog = null;
      pump().catch((err) => logger(`组件队列失败：${err?.message ?? err}`));
    }, ms);
    watchdog.unref?.();
  }

  function sweepRequests() {
    const at = Date.now();
    for (const [id, entry] of requests) {
      if (at - entry.at > requestTtlMs) requests.delete(id);
    }
  }

  /** 记住一次 requestId 的结果（或进行中的 promise），重复提交直接复用。 */
  function rememberRequest(requestId, promise) {
    const entry = { at: Date.now(), promise: null, result: null, error: null };
    entry.promise = Promise.resolve(promise).then(
      (value) => { entry.result = value; entry.promise = null; return value; },
      (error) => { entry.error = error; entry.promise = null; entry.at = Date.now(); throw error; },
    );
    entry.promise.catch(() => {});
    requests.set(requestId, entry);
    sweepRequests();
    return entry.promise;
  }

  function replayRequest(requestId) {
    const entry = requests.get(requestId);
    if (!entry) return null;
    if (entry.result) return Promise.resolve(entry.result);
    if (entry.promise) return entry.promise;
    return Promise.reject(entry.error || new Error('request failed'));
  }

  async function sendPrompt(item) {
    const text = formatPrompt(item);
    item.promptText = text;
    const result = await sessionController.prompt({
      sessionId: activeSessionId,
      requestId: item.requestId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    });
    if (result?.accepted === false) {
      throw new Error(result.error || 'DSH prompt was rejected');
    }
    return result;
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // submit 的调用方会 await；这里避免无人等待时出现 unhandled rejection。
    promise.catch(() => {});
    return { promise, resolve, reject };
  }

  function emitError(item, error) {
    const record = components?.get?.(item.componentId);
    if (record?.manifest?.capabilities?.channel?.outbound !== 'auto') return;
    components.emitOutbound(item.componentId, {
      componentId: item.componentId,
      channelKey: item.envelope.channelKey,
      requestId: item.requestId,
      turnId: item.turnId || '',
      kind: 'error',
      text: String(error?.message ?? error),
      replyTo: item.envelope.replyTo || '',
      at: Date.now(),
    });
  }

  /** 放弃当前这一轮（外部打断 / 会话切换 / 超时），让队列继续。 */
  function dropCurrent(reason, { notify = true } = {}) {
    if (!current) return false;
    const item = current;
    current = null;
    clearWatchdog();
    logger(`组件 ${item.componentId} 的这一轮作废：${reason}`);
    // 用户自己在界面上插话不算组件失败，不要回一条 error 给频道。
    if (notify) emitError(item, new Error(reason));
    pump().catch((error) => logger(`组件队列失败：${error?.message ?? error}`));
    return true;
  }

  async function pump() {
    if (pumping || current || queue.length === 0) return;
    pumping = true;
    try {
      while (!current && queue.length > 0) {
        const item = queue[0];
        if (!isAutoMode(item)) {
          // tool 模式不需要在 Core 侧等 turn/end 聚合 assistant 文本。
          // 立即交给 DSH，让 DSH 自己排队；否则一个丢失的 turn 事件就会
          // 把后续 QQ 消息永久卡在 Core 队列里。
          queue.shift();
          try {
            await sendPrompt(item);
            item.admission?.resolve({
              requestId: item.requestId,
              sessionId: activeSessionId,
              accepted: true,
              queued: false,
            });
          } catch (error) {
            logger(`组件 prompt 失败 ${item.componentId}：${error?.message ?? error}`);
            item.admission?.reject(error);
          }
          continue;
        }

        // auto 模式保留“一次一个 turn”的聚合语义。
        queue.shift();
        current = item;
        item.claimed = false;
        item.sawInbox = false;
        armWatchdog(item);
        try {
          await sendPrompt(item);
        } catch (error) {
          logger(`组件 prompt 失败 ${item.componentId}：${error?.message ?? error}`);
          emitError(item, error);
          current = null;
          clearWatchdog();
        }
        if (current) return;
      }
    } finally {
      pumping = false;
      if (!current && queue.length > 0) queueMicrotask(() => { void pump(); });
    }
  }

  async function submit(componentId, envelope) {
    if (!envelope || typeof envelope !== 'object') throw new Error('inbound envelope is required');
    if (!String(envelope.text || '').trim()) throw new Error('inbound text is empty');
    const requestId = String(envelope.requestId || randomUUID());
    const replay = replayRequest(requestId);
    if (replay) return replay;

    const active = await core.session.ensureToday();
    activeSessionId = active.sessionId;
    // 换日后旧 turn 永远等不到 turn/end；先把上一轮放掉，别卡住新消息。
    if (current && current.sessionId && current.sessionId !== activeSessionId) {
      dropCurrent('日会话已切换');
    }
    const item = {
      componentId,
      requestId,
      envelope: { ...envelope, componentId },
      text: '',
      promptText: '',
      turnId: '',
      started: false,
      claimed: false,
      sawInbox: false,
      sessionId: activeSessionId,
      admission: null,
    };
    if (!isAutoMode(item)) item.admission = deferred();
    queue.push(item);
    pump().catch((error) => logger(`组件队列失败：${error?.message ?? error}`));
    if (item.admission) return rememberRequest(requestId, item.admission.promise);
    const result = { requestId, sessionId: activeSessionId, queued: true };
    rememberRequest(requestId, Promise.resolve(result));
    return result;
  }

  function handleEvent(session, event) {
    const sessionId = String(session?.id || event?.sessionId || '');
    if (sessionId && activeSessionId && sessionId !== activeSessionId) return;
    const ev = event?.event && typeof event.event === 'object' ? event.event : event;
    const type = String(ev?.type || '');

    if (type === 'agent/inbox/spliced') {
      const texts = splicedTexts(ev);
      if (!current || !texts.length) return;
      current.sawInbox = true;
      if (matchesPrompt(texts, current.promptText)) {
        current.claimed = true;
      } else {
        // 这一轮是用户自己在界面里发的，不是组件请求触发的。
        dropCurrent('外部输入打断', { notify: false });
      }
      return;
    }

    if (!current) return;
    if (type === 'turn/start') {
      if (current.sawInbox && !current.claimed) {
        dropCurrent('turn 不属于本组件', { notify: false });
        return;
      }
      current.started = true;
      current.turnId = String(ev?.data?.turnId || ev?.data?.turn || '');
      return;
    }
    if (type === 'assistant/message' && current.started) {
      const text = textOfEvent(ev);
      if (text) current.text = current.text ? `${current.text}\n${text}` : text;
      return;
    }
    if (type !== 'turn/end' || !current.started) return;
    const item = current;
    current = null;
    clearWatchdog();
    const record = components?.get?.(item.componentId);
    if (record?.manifest?.capabilities?.channel?.outbound === 'auto') {
      components.emitOutbound(item.componentId, {
        componentId: item.componentId,
        channelKey: item.envelope.channelKey,
        requestId: item.requestId,
        turnId: item.turnId,
        kind: 'assistant',
        text: item.text,
        replyTo: item.envelope.replyTo || '',
        at: Date.now(),
      });
    }
    pump().catch((error) => logger(`组件队列失败：${error?.message ?? error}`));
  }

  return { submit, handleEvent };
}
