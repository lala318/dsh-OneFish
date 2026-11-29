import assert from 'node:assert/strict';
import test from 'node:test';
import { MANIFEST, createSelfReminderComponent } from '../lib/index.js';

test('组件是 jobs 工具组件，不声明频道出站', async () => {
  assert.equal(MANIFEST.id, 'self-reminder');
  assert.equal(MANIFEST.capabilities.jobs, true);
  assert.equal(MANIFEST.capabilities.tools, true);
  assert.equal(MANIFEST.capabilities.channel, null);

  const component = createSelfReminderComponent();
  await assert.rejects(() => component.start({}), /记事 API/);
  const reminders = {
    status: () => ({ ownerId: 'self-reminder', active: 0 }),
  };
  await component.start({ reminders });
  assert.deepEqual(await component.health(), { id: 'self-reminder', status: 'running', ownerId: 'self-reminder', active: 0 });
  await component.stop();
  assert.equal((await component.health()).status, 'stopped');
});

console.log('✅ 定时记事组件测试通过');
