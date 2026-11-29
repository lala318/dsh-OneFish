#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReminderStore } from '../lib/core/adapters/fs/reminder-store.js';
import { createReminderService } from '../lib/core/application/reminders.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-reminders-'));
const paths = { reminderFile: path.join(temp, 'state', 'self-reminders.json') };
let now = Date.parse('2026-11-29T10:00:00Z');
const store = createReminderStore({ paths });
const service = createReminderService({ store, now: () => now });
const own = service.forComponent('self-reminder');

try {
  await assert.rejects(() => own.add({ dueAt: 'tomorrow', text: 'bad date' }), /ISO 8601/);
  await assert.rejects(() => own.add({ dueAt: '2026-11-29T09:59:59Z', text: 'past' }), /当前或未来/);
  await assert.rejects(() => own.add({ dueAt: '2026-11-30T10:00:00Z', text: ' ' }), /不能为空/);

  const dueAt = now + 60_000;
  const first = await own.add({ dueAt: new Date(dueAt).toISOString(), text: '继续整理昨天的讨论' });
  assert.equal(first.status, 'scheduled');
  assert.equal(first.ownerId, 'self-reminder');
  assert.equal(own.list().length, 1);
  assert.equal(service.forComponent('other-component').list().length, 0, '组件只能看到自己的记事');

  const ownerlessCancel = await service.forComponent('other-component').cancel(first.id);
  assert.equal(ownerlessCancel.cancelled, false);
  assert.equal(ownerlessCancel.reason, 'not-found');

  const second = await service.forComponent('other-component').add({ dueAt, text: '另一组件的事项' });
  now = dueAt;
  assert.equal(service.pendingDue({ at: now }).count, 2);

  const competingService = createReminderService({ store: createReminderStore({ paths }), now: () => now });
  const [claimA, claimB] = await Promise.all([service.claimDue({ at: now }), competingService.claimDue({ at: now })]);
  assert.equal(Number(Boolean(claimA)) + Number(Boolean(claimB)), 1, '并发调度器只能有一个领取成功');
  const claimed = claimA || claimB;
  assert.equal(claimed.items.length, 2);
  assert.equal(claimed.items.every((item) => item.status === 'dispatching'), true);
  assert.equal(await service.claimDue({ at: now }), null, '同一租约内不能重复领取');

  const failed = await service.markFailed(claimed.batchId, new Error('暂时拒绝'), { at: now, retryMs: 30_000 });
  assert.equal(failed.count, 2);
  assert.equal(service.pendingDue({ at: now }).count, 2, '投递失败事项仍保留');
  assert.equal(await service.claimDue({ at: now }), null, '退避时间内不重试');

  now += 30_000;
  const retry = await service.claimDue({ at: now });
  assert.equal(retry.batchId, claimed.batchId, '重试复用稳定的批次 requestId');
  const delivered = await service.markDelivered(retry.batchId, { at: now });
  assert.equal(delivered.count, 2);
  assert.equal(own.list().length, 0);
  assert.equal(own.status().delivered, 1);

  const recoveryItem = await own.add({ dueAt: now, text: '重启后恢复投递' });
  const uncertain = await service.claimDue({ at: now });
  assert.equal(uncertain.items.some((item) => item.id === recoveryItem.id), true);
  const restartedService = createReminderService({ store: createReminderStore({ paths }), now: () => now });
  assert.equal(await restartedService.claimDue({ at: now }), null, '有效租约阻止重启后的重复抢占');
  now = uncertain.leaseUntil + 1;
  const recovered = await restartedService.claimDue({ at: now });
  assert.equal(recovered.batchId, uncertain.batchId, '租约过期后沿用原 requestId 恢复');
  assert.equal((await restartedService.markDelivered(recovered.batchId, { at: now })).count, 1);

  const cancelMe = await own.add({ dueAt: now + 60_000, text: '可取消事项' });
  const cancelled = await own.cancel(cancelMe.id);
  assert.equal(cancelled.cancelled, true);
  assert.equal(own.list().length, 0);
  assert.equal(own.list({ includeFinished: true }).some((item) => item.id === cancelMe.id && item.status === 'cancelled'), true);

  // 独立 Core 实例从同一文件恢复状态；锁保证并发添加不会互相覆盖。
  const secondService = createReminderService({ store: createReminderStore({ paths }), now: () => now });
  await Promise.all(Array.from({ length: 12 }, (_, index) => secondService.add('parallel-test', {
    dueAt: now + 120_000 + index,
    text: `parallel ${index}`,
  })));
  assert.equal(secondService.list('parallel-test', { limit: 100 }).length, 12);

  console.log('✅ 定时记事存储与服务测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
