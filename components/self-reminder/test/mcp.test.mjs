import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'lib', 'mcp.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-self-reminder-mcp-'));

function parse(result) {
  return JSON.parse(String(result.content?.[0]?.text || '{}'));
}

test('MCP tools can add, list, and cancel private reminders', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, ONEFISH_CORE_HOME: temp, USERPROFILE: temp, HOME: temp },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'self-reminder-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
      'self_reminder_add', 'self_reminder_cancel', 'self_reminder_list',
    ]);

    const dueAt = new Date(Date.now() + 60_000).toISOString();
    const added = parse(await client.callTool({
      name: 'self_reminder_add',
      arguments: { dueAt, text: '回到助手会话继续处理' },
    }));
    assert.equal(added.status, 'scheduled');
    assert.match(added.text, /继续处理/);

    const list = parse(await client.callTool({ name: 'self_reminder_list', arguments: {} }));
    assert.equal(list.status.active, 1);
    assert.equal(list.items[0].id, added.id);

    const cancelled = parse(await client.callTool({ name: 'self_reminder_cancel', arguments: { id: added.id } }));
    assert.equal(cancelled.cancelled, true);
    const after = parse(await client.callTool({ name: 'self_reminder_list', arguments: {} }));
    assert.equal(after.items.length, 0);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
