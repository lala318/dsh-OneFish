import { validateManifest } from '@onefish/component-sdk';

export const MANIFEST = validateManifest({
  manifestVersion: 1,
  id: 'self-reminder',
  name: '自用定时记事',
  version: '0.1.0',
  apiVersion: 1,
  core: '^0.1.0',
  capabilities: {
    tools: true,
    jobs: true,
  },
  state: false,
});

export function createSelfReminderComponent() {
  let reminders = null;
  return {
    manifest: MANIFEST,
    async start(scope) {
      if (!scope?.reminders) throw new Error('Core 未提供 jobs 记事 API');
      reminders = scope.reminders;
    },
    async stop() {
      reminders = null;
    },
    async health() {
      return { id: MANIFEST.id, status: reminders ? 'running' : 'stopped', ...(reminders?.status() || {}) };
    },
  };
}

export default { MANIFEST, createSelfReminderComponent };
