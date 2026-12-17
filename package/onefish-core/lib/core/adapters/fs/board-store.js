/**
 * 留言板文件存储适配器。
 *
 * 每个角色一份纯文本 `characters/<角色id>/board.txt`；没有当前角色时放数据根
 * `board.txt`。整块文件就是全文，规则在 domain/board，这里只读写文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { characterBoardFile } from './paths.js';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function createBoardStore({ paths } = {}) {
  if (!paths) throw new Error('board paths is required');

  function fileFor(characterId = '') {
    const id = String(characterId || '').trim();
    if (id && !SAFE_ID.test(id)) throw new Error('角色 id 不合法');
    return characterBoardFile(paths, id);
  }

  function read(characterId = '') {
    return readText(fileFor(characterId));
  }

  function write(characterId, text) {
    writeTextAtomic(fileFor(characterId), String(text ?? ''));
  }

  return { read, write, fileFor };
}
