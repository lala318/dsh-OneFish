const MAX_TEXT_CHARS = 1000;
const MAX_ACTIVE_PER_OWNER = 100;

export const REMINDER_STATUSES = Object.freeze(['scheduled', 'dispatching', 'delivered', 'cancelled']);

export function normalizeReminderInput(input = {}, { now = Date.now() } = {}) {
  const text = String(input?.text ?? '').trim();
  if (!text) throw new Error('记事内容不能为空');
  if (text.length > MAX_TEXT_CHARS) throw new Error(`记事内容不能超过 ${MAX_TEXT_CHARS} 字`);

  const rawDueAt = input?.dueAt;
  let dueAt = 0;
  if (typeof rawDueAt === 'number') {
    dueAt = rawDueAt;
  } else if (typeof rawDueAt === 'string') {
    const value = rawDueAt.trim();
    if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      throw new Error('dueAt 必须是带时区的 ISO 8601 日期时间');
    }
    dueAt = Date.parse(value);
  }
  if (!Number.isSafeInteger(dueAt) || dueAt < now) {
    throw new Error('dueAt 必须是当前或未来的有效时间（Unix 毫秒或带时区的 ISO 8601）');
  }
  return { dueAt, text };
}

export function canAddReminder(items, ownerId) {
  const active = (Array.isArray(items) ? items : []).filter((item) => item.ownerId === ownerId
    && ['scheduled', 'dispatching'].includes(item.status)).length;
  if (active >= MAX_ACTIVE_PER_OWNER) throw new Error(`每个组件最多保留 ${MAX_ACTIVE_PER_OWNER} 条未完成记事`);
}

export function normalizeReminderItem(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const id = String(input.id || '').trim();
  const ownerId = String(input.ownerId || '').trim();
  const text = String(input.text || '').trim();
  const dueAt = Number(input.dueAt);
  const status = REMINDER_STATUSES.includes(input.status) ? input.status : '';
  if (!id || !ownerId || !text || !Number.isSafeInteger(dueAt) || !status) return null;
  return {
    id,
    ownerId,
    text: text.slice(0, MAX_TEXT_CHARS),
    dueAt,
    createdAt: Math.max(0, Number(input.createdAt) || 0),
    status,
    attempts: Math.max(0, Number(input.attempts) || 0),
    retryAt: Math.max(0, Number(input.retryAt) || 0),
    dispatchBatchId: String(input.dispatchBatchId || ''),
    leaseUntil: Math.max(0, Number(input.leaseUntil) || 0),
    lastAttemptAt: Math.max(0, Number(input.lastAttemptAt) || 0),
    deliveredAt: Math.max(0, Number(input.deliveredAt) || 0),
    cancelledAt: Math.max(0, Number(input.cancelledAt) || 0),
    lastError: String(input.lastError || '').slice(0, 500),
  };
}

export function compareReminders(a, b) {
  return Number(a?.dueAt || 0) - Number(b?.dueAt || 0)
    || Number(a?.createdAt || 0) - Number(b?.createdAt || 0)
    || String(a?.id || '').localeCompare(String(b?.id || ''));
}

export const REMINDER_LIMITS = Object.freeze({ maxTextChars: MAX_TEXT_CHARS, maxActivePerOwner: MAX_ACTIVE_PER_OWNER });
