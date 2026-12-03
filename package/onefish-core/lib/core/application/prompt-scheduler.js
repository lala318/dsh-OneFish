export const DEFAULT_REMINDER_QUIET_WINDOW_MS = 3 * 60 * 1000;
export const DEFAULT_REMINDER_RETRY_MS = 30 * 1000;

const MAX_BATCH_CHARS = 24_000;

function clockOf(timestamp) {
  const date = new Date(Number(timestamp) || 0);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function buildReminderPrompt(items = []) {
  const lines = [
    '【定时记事】这是我预留给自己的内部事项，到期后请结合当前上下文继续处理。不要把这条记事当成需要主动通知主人的要求。',
    '',
  ];
  for (const [index, item] of items.entries()) {
    const line = `${index + 1}. ${clockOf(item.dueAt)}｜${String(item.text || '').trim()}`;
    if (lines.join('\n').length + line.length > MAX_BATCH_CHARS) break;
    lines.push(line);
  }
  return lines.join('\n');
}

export function createPromptScheduler({
  reminders,
  idle,
  session,
  prompt = null,
  logger = () => {},
  now = () => Date.now(),
  quietWindowMs = DEFAULT_REMINDER_QUIET_WINDOW_MS,
  retryMs = DEFAULT_REMINDER_RETRY_MS,
} = {}) {
  if (!reminders) throw new Error('reminder service is required');
  if (!idle) throw new Error('idle service is required');
  if (!session) throw new Error('session service is required');
  let busy = false;

  function status() {
    const pending = reminders.pendingDue({ at: now() });
    return {
      ok: true,
      busy,
      quietWindowMs,
      dueCount: pending.count,
      nextDue: pending.items[0] || null,
    };
  }

  async function check({ allowIdle = false, manualIdle = false } = {}) {
    if (busy) return { fired: false, reason: 'busy' };
    busy = true;
    try {
      const at = now();
      const pending = reminders.pendingDue({ at });
      // 有到期事项、但都在退避/租约里时不抢：让空闲钟照常判断。
      if (pending.count > 0 && Number(pending.claimable ?? pending.count) > 0) {
        const current = session.current ? session.current() : null;
        if (!current?.sessionId) return { fired: false, reason: 'no-active-session', dueCount: pending.count };
        const lastActivityAt = Number(current.lastActivityAt) || 0;
        const quietForMs = lastActivityAt > 0 ? Math.max(0, at - lastActivityAt) : Number.POSITIVE_INFINITY;
        if (quietForMs < quietWindowMs) {
          return { fired: false, reason: 'conversation-active', dueCount: pending.count, quietForMs };
        }
        if (!prompt) return { fired: false, reason: 'prompt-unavailable', dueCount: pending.count };

        const batch = await reminders.claimDue({ at });
        if (!batch) return { fired: false, reason: 'already-claimed', dueCount: pending.count };
        const text = buildReminderPrompt(batch.items);
        try {
          const result = await prompt({
            sessionId: current.sessionId,
            text,
            requestId: batch.batchId,
            reason: 'self-reminder',
          });
          if (result?.accepted === false) throw new Error(result.error || 'DSH prompt was rejected');
        } catch (error) {
          // 这一批没送出去，退回 scheduled 重试。
          await reminders.markFailed(batch.batchId, error, { at: now(), retryMs });
          logger(`定时记事投递失败，将重试：${error?.message ?? error}`);
          return { fired: false, reason: 'prompt-failed', error: String(error?.message ?? error), requestId: batch.batchId };
        }

        // 投递已经成功。之后的记账失败不能回滚成「未投递」，否则同一条会被再发一次。
        let marked = { count: 0 };
        let bookkeepingError = '';
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            marked = await reminders.markDelivered(batch.batchId, { at: now() });
            bookkeepingError = '';
            break;
          } catch (error) {
            bookkeepingError = String(error?.message ?? error);
            if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 120 * attempt));
          }
        }
        if (bookkeepingError) {
          logger(`定时记事已投递但记账失败：${batch.batchId}（${bookkeepingError}）`);
        }
        if (marked.count !== batch.items.length) {
          logger(`定时记事投递状态不完整：${batch.batchId}（${marked.count}/${batch.items.length}）`);
        }
        logger(`定时记事已送入会话：${current.sessionId}（${marked.count} 条）`);
        return {
          fired: true,
          kind: 'reminder',
          sessionId: current.sessionId,
          count: marked.count,
          ids: batch.items.map((item) => item.id),
          requestId: batch.batchId,
          text,
          ...(bookkeepingError ? { bookkeepingError } : {}),
        };
      }

      if (!allowIdle || !idle.check) {
        return {
          fired: false,
          reason: pending.count > 0 ? 'reminders-backoff' : 'no-due-reminders',
          dueCount: pending.count,
        };
      }
      return await idle.check({ manual: manualIdle });
    } finally {
      busy = false;
    }
  }

  return Object.freeze({ check, status, buildReminderPrompt, get quietWindowMs() { return quietWindowMs; } });
}
