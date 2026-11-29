import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeReminderItem } from '../../domain/reminder.js';

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return { version: 1, items: [] };
  const seen = new Set();
  const items = [];
  for (const value of Array.isArray(raw.items) ? raw.items : []) {
    const item = normalizeReminderItem(value);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return { version: 1, items };
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createReminderStore({ paths, lockTimeoutMs = 5000, staleLockMs = 30_000 } = {}) {
  if (!paths?.reminderFile) throw new Error('reminder file path is required');
  const file = paths.reminderFile;
  const lockFile = `${file}.lock`;

  function read() {
    return normalizeState(readJson(file));
  }

  async function acquireLock() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const startedAt = Date.now();
    while (true) {
      try {
        const handle = await fs.promises.open(lockFile, 'wx');
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 'utf8');
        return handle;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.promises.stat(lockFile);
          if (Date.now() - stat.mtimeMs > staleLockMs) {
            await fs.promises.unlink(lockFile).catch(() => {});
            continue;
          }
        } catch (statError) {
          if (statError?.code === 'ENOENT') continue;
        }
        if (Date.now() - startedAt >= lockTimeoutMs) throw new Error('等待定时记事文件锁超时');
        await delay(20);
      }
    }
  }

  async function writeAtomic(state) {
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tmp, `${JSON.stringify(normalizeState(state), null, 2)}\n`, 'utf8');
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function transact(mutator) {
    if (typeof mutator !== 'function') throw new Error('reminder transaction callback is required');
    const lock = await acquireLock();
    try {
      const state = read();
      const result = await mutator(state);
      await writeAtomic(state);
      return result;
    } finally {
      await lock.close().catch(() => {});
      await fs.promises.unlink(lockFile).catch(() => {});
    }
  }

  return { read, transact, file, lockFile };
}
