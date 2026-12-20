/**
 * 记忆评分与显式半衰期（ADR-0011 §1）。
 *
 * retention = 2^(-ageDays / halfLifeDays)，ageDays 从 lastConfirmedAt 起算；
 * halfLifeDays = -1（永不衰减）或缺失时 retention = 1。
 * 不再按 importance / useCount / tier 推导衰减速度，也不再自动置 dormant。
 * importance / useCount 仍可参与 memoryScore 的其他项排序，但不决定衰减速度。
 */
const DAY = 86400000;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 保留给排序里的新近度项；不参与 retention 基准。 */
export function lastTouchOf(entry) {
  return Math.max(
    Number(entry?.lastUsedAt) || 0,
    Number(entry?.updatedAt) || 0,
    Number(entry?.createdAt) || 0,
  );
}

/** 历史字段：不再推导，也不作为评分输入。保留导出只为兼容旧调用。 */
export function stabilityDaysOf() {
  return null;
}

/**
 * retention 及其缺字段降级标记（ADR-0012）：
 *   - halfLifeDays = -1：显式永不衰减，retention = 1，不算 fallback；
 *   - 缺 halfLifeDays / 非法 / 无法算出年龄：retention = 1，retentionFallback = true，
 *     不做半衰期衰减、不推断、不写回。
 */
export function retentionStateOf(entry, { now = Date.now() } = {}) {
  const halfLife = entry?.halfLifeDays;
  if (halfLife === -1) return { retention: 1, retentionFallback: false };
  if (!Number.isInteger(halfLife) || halfLife <= 0) return { retention: 1, retentionFallback: true };
  const confirmedAt = Number(entry?.lastConfirmedAt) || Number(entry?.createdAt) || 0;
  const at = Number(now);
  if (!confirmedAt || !Number.isFinite(at)) return { retention: 1, retentionFallback: true };
  const ageDays = Math.max(0, (at - confirmedAt) / DAY);
  if (!Number.isFinite(ageDays)) return { retention: 1, retentionFallback: true };
  return { retention: clamp(Math.pow(2, -ageDays / halfLife), 0, 1), retentionFallback: false };
}

export function retentionOf(entry, { now = Date.now() } = {}) {
  return retentionStateOf(entry, { now }).retention;
}

export function memoryScore(entry, { now = Date.now() } = {}) {
  const importance = clamp((Number(entry?.importance) || 3) / 5, 0, 1);
  const retention = retentionOf(entry, { now });
  const use = Math.min(1, (Number(entry?.useCount) || 0) / 12);
  const recency = clamp(1 - Math.max(0, (now - lastTouchOf(entry)) / DAY) / 365, 0, 1);
  return 0.4 * importance + 0.4 * retention + 0.15 * use + 0.05 * recency;
}

/** 旧自动 dormant 已停用：半衰期到期只进复审（后续阶段），这里恒为 false。 */
export function shouldBeDormant() {
  return false;
}

/** 旧维护阶段写回 retention/stability/dormant 的补丁不再产生；只保留 lastDecayAt 诊断。 */
export function decayPatch(entry, { now = Date.now() } = {}) {
  return { lastDecayAt: now };
}
