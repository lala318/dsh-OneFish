/**
 * 记忆整理运行文件：state/memory-runs/<day>.input.jsonl + <day>.md。
 *
 * 输入文件是日终分类后的日常原文（只读素材），memory_day_read 分页读取；
 * 小结文件是整理分身 turn 结束后交回的文字，供审计/重试参考。
 */
import fs from 'node:fs';
import path from 'node:path';

function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function readText(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return text;
  } catch {
    return null;
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function createMemoryRunStore({ paths, logger = () => {} } = {}) {
  if (!paths?.stateDir) throw new Error('memory run store requires paths.stateDir');
  const dir = path.join(paths.stateDir, 'memory-runs');

  function inputPath(day) {
    return path.join(dir, `${day}.input.jsonl`);
  }

  function summaryPath(day) {
    return path.join(dir, `${day}.md`);
  }

  function writeInput(day, rows = []) {
    const file = inputPath(day);
    const lines = rows.map((row) => JSON.stringify({ day, ...row }));
    writeAtomic(file, lines.length ? `${lines.join('\n')}\n` : '');
    logger(`记忆整理输入文件已写入：${file}（${rows.length} 条）`);
    return file;
  }

  function readInput(day) {
    const file = inputPath(day);
    if (!exists(file)) return null;
    const raw = readText(file) ?? '';
    return raw.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' ? [row] : [];
      } catch {
        return [];
      }
    });
  }

  function writeSummary(day, text = '') {
    const file = summaryPath(day);
    writeAtomic(file, `${String(text ?? '').trim()}\n`);
    logger(`记忆整理小结已保存：${file}`);
    return file;
  }

  function readSummary(day) {
    return (readText(summaryPath(day)) ?? '').trim();
  }

  return { dir, inputPath, summaryPath, writeInput, readInput, writeSummary, readSummary };
}
