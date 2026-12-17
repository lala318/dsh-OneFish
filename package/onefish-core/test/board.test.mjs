#!/usr/bin/env node
/**
 * 留言板（TXT 整块版）回归：读/写/覆盖/清空、400 码点（含 emoji 与换行）、
 * 401 拒绝不落盘、CRLF 归一、首尾 trim、跨实例持久化、按角色隔离。
 * 只使用临时 ONEFISH_CORE_HOME，不碰真实数据根。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-board-test-'));
const previousHome = process.env.ONEFISH_CORE_HOME;
process.env.ONEFISH_CORE_HOME = temp;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeCharacter(id, name) {
  write(path.join(temp, 'characters', id, 'character.json'), JSON.stringify({ name }));
  write(path.join(temp, 'characters', id, 'persona.md'), `# ${name}\n\n测试人格。\n`);
}

const root = path.resolve(import.meta.dirname, '../..');

try {
  write(path.join(temp, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'c1' }));
  writeCharacter('c1', '角色一');
  writeCharacter('c2', '角色二');

  const core = createCore({ home: temp, repoRoot: root });
  assert.equal(core.persona.current().id, 'c1');

  // 空板：文件还没写时不报错，text 为空
  assert.deepEqual(core.board.read(), { text: '', used: 0, limit: 400 });
  const c1Board = path.join(temp, 'characters', 'c1', 'board.txt');
  assert.equal(fs.existsSync(c1Board), false);

  // 写整块文本 → 读回 → 文件内容就是全文
  const first = core.board.write({ text: '昨天没说完的话' });
  assert.deepEqual(first, { text: '昨天没说完的话', used: 7, limit: 400 });
  assert.deepEqual(core.board.read(), first);
  assert.equal(fs.readFileSync(c1Board, 'utf8'), '昨天没说完的话');

  // CRLF → LF、去掉首尾空白，内部换行与缩进原样保留
  const normalized = core.board.write({ text: '  \n\t第一行\r\n  第二行  \n\n' });
  assert.equal(normalized.text, '第一行\n  第二行');
  assert.equal(normalized.used, 9);
  assert.equal(fs.readFileSync(c1Board, 'utf8'), '第一行\n  第二行');
  assert.equal(core.board.read().text, '第一行\n  第二行');

  // 覆盖成更短的内容
  const shorter = core.board.write({ text: '更短' });
  assert.deepEqual(shorter, { text: '更短', used: 2, limit: 400 });
  assert.equal(core.board.read().text, '更短');

  // 写空串清空（纯空白 trim 后同样为空）
  assert.deepEqual(core.board.write({ text: '' }), { text: '', used: 0, limit: 400 });
  assert.equal(core.board.read().text, '');
  assert.equal(fs.readFileSync(c1Board, 'utf8'), '');
  assert.deepEqual(core.board.write({ text: '   \n ' }), { text: '', used: 0, limit: 400 });
  assert.equal(core.board.read().text, '');

  // 400 码点：换行也算 1 个；emoji 按码点计而不是 UTF-16 长度
  const withNewline = `${'a'.repeat(200)}\n${'b'.repeat(199)}`;
  assert.equal(Array.from(withNewline).length, 400);
  assert.deepEqual(core.board.write({ text: withNewline }), { text: withNewline, used: 400, limit: 400 });
  const emoji400 = '😀'.repeat(400);
  assert.equal(Array.from(emoji400).length, 400);
  assert.equal(emoji400.length, 800);
  const atLimit = core.board.write({ text: emoji400 });
  assert.deepEqual(atLimit, { text: emoji400, used: 400, limit: 400 });
  assert.equal(fs.readFileSync(c1Board, 'utf8'), emoji400);

  // 401 码点：拒绝写入，报错带当前字数和上限，不自动截断、不落盘
  const over400 = `${'a'.repeat(200)}\n${'b'.repeat(200)}`;
  assert.equal(Array.from(over400).length, 401);
  assert.throws(
    () => core.board.write({ text: over400 }),
    (error) => {
      assert.match(error.message, /当前 401 字/);
      assert.match(error.message, /上限 400 字/);
      return true;
    },
  );
  assert.equal(core.board.read().text, emoji400, '拒绝后内存/读取仍是旧内容');
  assert.equal(fs.readFileSync(c1Board, 'utf8'), emoji400, '拒绝后文件不能变');

  // 跨实例持久化：同 home 新 Core 直接读到同一份文本
  const secondCore = createCore({ home: temp, repoRoot: root });
  assert.deepEqual(secondCore.board.read(), { text: emoji400, used: 400, limit: 400 });

  // 按角色隔离：c2 空板，写 c2 不影响 c1
  secondCore.persona.switchTo('c2');
  assert.deepEqual(secondCore.board.read(), { text: '', used: 0, limit: 400 });
  const c2Board = path.join(temp, 'characters', 'c2', 'board.txt');
  const c2Written = secondCore.board.write({ text: '角色二的留言\n第二行' });
  assert.deepEqual(c2Written, { text: '角色二的留言\n第二行', used: 10, limit: 400 });
  assert.equal(fs.readFileSync(c2Board, 'utf8'), '角色二的留言\n第二行');
  secondCore.persona.switchTo('c1');
  assert.equal(secondCore.board.read().text, emoji400);
  secondCore.persona.switchTo('c2');
  assert.equal(secondCore.board.read().text, '角色二的留言\n第二行');

  // 没有当前角色时落到数据根 board.txt
  const noRoleHome = path.join(temp, 'no-role-home');
  fs.mkdirSync(noRoleHome, { recursive: true });
  const noRoleCore = createCore({ home: noRoleHome, repoRoot: root });
  assert.equal(noRoleCore.persona.current(), null);
  assert.deepEqual(noRoleCore.board.read(), { text: '', used: 0, limit: 400 });
  assert.deepEqual(noRoleCore.board.write({ text: '无角色兜底' }), { text: '无角色兜底', used: 5, limit: 400 });
  assert.equal(fs.readFileSync(path.join(noRoleHome, 'board.txt'), 'utf8'), '无角色兜底');

  console.log('✅ 留言板测试通过');
} finally {
  if (previousHome === undefined) delete process.env.ONEFISH_CORE_HOME;
  else process.env.ONEFISH_CORE_HOME = previousHome;
  fs.rmSync(temp, { recursive: true, force: true });
}
