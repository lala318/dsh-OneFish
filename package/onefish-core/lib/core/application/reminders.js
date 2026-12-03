import { randomUUID } from 'node:crypto';
import {
  canAddReminder,
  compareReminders,
  normalizeReminderInput,
} from '../domain/reminder.js';

const OWNER_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const MAX_BATCH_SIZE = 20;
const MAX_FINISHED_ITEMS = 500;
const DEFAULT_RETRY_MS = 30_000;
const DEFAULT_LEASE_MS = 2 * 60_000;

function ownerIdOf(value) {
  const id = String(value || '').trim();
  if (!OWNER_ID_RE.test(id)) throw new Error('组件 id 无效');
  return id;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 已送达/已取消的记事只留最近 N 条，避免状态文件无限增长。 */
function pruneFinished(state) {
  const finished = state.items.filter((item) => item.status === 'delivered' || item.status === 'cancelled');
  if (finished.length <= MAX_FINISHED_ITEMS) return;
  const keep = new Set(finished
    .sort((a, b) => (b.deliveredAt || b.cancelledAt || 0) - (a.deliveredAt || a.cancelledAt || 0))
    .slice(0, MAX_FINISHED_ITEMS)
    .map((item) => item.id));
  state.items = state.items.filter((item) => item.status === 'scheduled'
    || item.status === 'dispatching'
    || keep.has(item.id));
}

export function createReminderService({ store, now = () => Date.now(), logger = () => {} } = {}) {
  if (!store) throw new Error('reminder store is required');

  async function add(ownerId, input = {}) {
    const owner = ownerIdOf(ownerId);
    const normalized = normalizeReminderInput(input, { now: now() });
    return store.transact((state) => {
      canAddReminder(state.items, owner);
      const item = {
        id: randomUUID(),
        ownerId: owner,
        ...normalized,
        createdAt: now(),
        status: 'scheduled',
        attempts: 0,
        retryAt: 0,
        dispatchBatchId: '',
        leaseUntil: 0,
        lastAttemptAt: 0,
        deliveredAt: 0,
        cancelledAt: 0,
        lastError: '',
      };
      state.items.push(item);
      pruneFinished(state);
      return clone(item);
    });
  }

  function list(ownerId, { limit = 50, includeFinished = false } = {}) {
    const owner = ownerIdOf(ownerId);
    const max = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
    return store.read().items
      .filter((item) => item.ownerId === owner && (includeFinished || ['scheduled', 'dispatching'].includes(item.status)))
      .sort(compareReminders)
      .slice(0, max)
      .map(clone);
  }

  async function cancel(ownerId, id) {
    const owner = ownerIdOf(ownerId);
    const key = String(id || '').trim();
    if (!key) throw new Error('记事 id 不能为空');
    return store.transact((state) => {
      const item = state.items.find((entry) => entry.id === key && entry.ownerId === owner);
      if (!item) return { cancelled: false, reason: 'not-found' };
      if (item.status === 'dispatching') return { cancelled: false, reason: 'dispatching', item: clone(item) };
      if (item.status !== 'scheduled') return { cancelled: false, reason: item.status, item: clone(item) };
      item.status = 'cancelled';
      item.cancelledAt = now();
      item.retryAt = 0;
      return { cancelled: true, item: clone(item) };
    });
  }

  function status(ownerId) {
    const owner = ownerIdOf(ownerId);
    const items = store.read().items.filter((item) => item.ownerId === owner);
    const active = items.filter((item) => ['scheduled', 'dispatching'].includes(item.status));
    return {
      ownerId: owner,
      active: active.length,
      scheduled: active.filter((item) => item.status === 'scheduled').length,
      dispatching: active.filter((item) => item.status === 'dispatching').length,
      delivered: items.filter((item) => item.status === 'delivered').length,
      cancelled: items.filter((item) => item.status === 'cancelled').length,
      nextDueAt: active.length ? Math.min(...active.map((item) => item.dueAt)) : 0,
    };
  }

  /**
   * due 的记事分两种：已经到期但还在退避/租约里的，和现在就能领的。
   * `count` 用于展示（到期未送达），`claimable` 用于调度决策——
   * 只有 claimable>0 才值得去领取，否则会把空闲钟永远挡在门外。
   */
  function pendingDue({ at = now() } = {}) {
    const due = store.read().items.filter((item) => ['scheduled', 'dispatching'].includes(item.status)
      && item.dueAt <= at);
    const claimable = due.filter((item) => (item.status === 'scheduled'
      ? Number(item.retryAt || 0) <= at
      : Number(item.leaseUntil || 0) <= at));
    return {
      count: due.length,
      claimable: claimable.length,
      items: due.sort(compareReminders).map(clone),
    };
  }

  async function claimDue({ at = now(), leaseMs = DEFAULT_LEASE_MS, limit = MAX_BATCH_SIZE } = {}) {
    const batchLimit = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.trunc(Number(limit) || MAX_BATCH_SIZE)));
    return store.transact((state) => {
      const activeLease = state.items.find((item) => item.status === 'dispatching' && item.leaseUntil > at);
      if (activeLease) return null;

      const eligible = state.items
        .filter((item) => ['scheduled', 'dispatching'].includes(item.status)
          && item.dueAt <= at
          && item.retryAt <= at)
        .sort(compareReminders);
      if (!eligible.length) return null;

      const expiredDispatch = eligible.find((item) => item.status === 'dispatching');
      let batchId = '';
      let batch;
      if (expiredDispatch?.dispatchBatchId) {
        batchId = expiredDispatch.dispatchBatchId;
        batch = eligible.filter((item) => item.dispatchBatchId === batchId);
      } else {
        const retryBatch = eligible.find((item) => item.status === 'scheduled' && item.dispatchBatchId);
        if (retryBatch) {
          batchId = retryBatch.dispatchBatchId;
          batch = eligible.filter((item) => item.status === 'scheduled' && item.dispatchBatchId === batchId);
        } else {
          batch = eligible.filter((item) => item.status === 'scheduled' && !item.dispatchBatchId).slice(0, batchLimit);
          batchId = randomUUID();
        }
      }
      if (!batch?.length) return null;
      const leaseUntil = at + Math.max(10_000, Number(leaseMs) || DEFAULT_LEASE_MS);
      for (const item of batch) {
        item.status = 'dispatching';
        item.dispatchBatchId = batchId;
        item.leaseUntil = leaseUntil;
        item.lastAttemptAt = at;
        item.attempts += 1;
        item.retryAt = 0;
        item.lastError = '';
      }
      logger(`定时记事已领取 ${batch.length} 条（${batchId}）`);
      return { batchId, items: batch.map(clone), leaseUntil };
    });
  }

  async function markDelivered(batchId, { at = now() } = {}) {
    const key = String(batchId || '').trim();
    if (!key) throw new Error('dispatch batch id is required');
    return store.transact((state) => {
      let count = 0;
      for (const item of state.items) {
        if (item.status !== 'dispatching' || item.dispatchBatchId !== key) continue;
        item.status = 'delivered';
        item.deliveredAt = at;
        item.leaseUntil = 0;
        item.retryAt = 0;
        item.lastError = '';
        count += 1;
      }
      pruneFinished(state);
      return { batchId: key, count };
    });
  }

  async function markFailed(batchId, error, { at = now(), retryMs = DEFAULT_RETRY_MS } = {}) {
    const key = String(batchId || '').trim();
    if (!key) throw new Error('dispatch batch id is required');
    const message = String(error?.message ?? error ?? '投递失败').slice(0, 500);
    return store.transact((state) => {
      let count = 0;
      for (const item of state.items) {
        if (item.status !== 'dispatching' || item.dispatchBatchId !== key) continue;
        item.status = 'scheduled';
        item.leaseUntil = 0;
        item.retryAt = at + Math.max(1000, Number(retryMs) || DEFAULT_RETRY_MS);
        item.lastError = message;
        count += 1;
      }
      return { batchId: key, count, retryAt: at + Math.max(1000, Number(retryMs) || DEFAULT_RETRY_MS), error: message };
    });
  }

  function forComponent(componentId) {
    const ownerId = ownerIdOf(componentId);
    return Object.freeze({
      add: (input) => add(ownerId, input),
      list: (options) => list(ownerId, options),
      cancel: (id) => cancel(ownerId, id),
      status: () => status(ownerId),
    });
  }

  return Object.freeze({ add, list, cancel, status, pendingDue, claimDue, markDelivered, markFailed, forComponent });
}
