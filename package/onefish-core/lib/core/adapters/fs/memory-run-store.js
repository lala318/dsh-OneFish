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

  /** 阶段 2：代码生成的整理清单（JSON），由 memory MCP 进程读取校验。 */
  function manifestPath(day) {
    return path.join(dir, `${day}.manifest.json`);
  }

  /** memory_apply_ops 的逐日运行状态：rejected 尝试、已修正标记、批次序号。 */
  function applyStatePath(day) {
    return path.join(dir, `${day}.apply.json`);
  }

  /** 最终未修正的 rejected op：主人待裁清单（JSONL，逐条可读）。 */
  function pendingPath(day) {
    return path.join(dir, `${day}.pending.jsonl`);
  }

  /** 阶段 3：只读质量度量报告（JSON，日终生成，doctor 可另算/读取）。 */
  function qualityPath(day) {
    return path.join(dir, `${day}.quality.json`);
  }

  function readJsonFile(file) {
    const raw = readText(file);
    if (raw === null) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  function writeJsonFile(file, value) {
    writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
    return file;
  }

  function readManifest(day) {
    const value = readJsonFile(manifestPath(day));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  function writeManifest(day, manifest) {
    const file = writeJsonFile(manifestPath(day), manifest);
    logger(`记忆整理清单已写入：${file}`);
    return file;
  }

  function readApplyState(day) {
    const value = readJsonFile(applyStatePath(day));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  function writeApplyState(day, state) {
    return writeJsonFile(applyStatePath(day), state);
  }

  function readPending(day) {
    const raw = readText(pendingPath(day));
    if (!raw) return [];
    return raw.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' ? [row] : [];
      } catch {
        return [];
      }
    });
  }

  function writePending(day, rows = []) {
    const file = pendingPath(day);
    const list = Array.isArray(rows) ? rows : [];
    writeAtomic(file, list.length ? `${list.map((row) => JSON.stringify(row)).join('\n')}\n` : '');
    logger(`记忆主人待裁清单已写入：${file}（${list.length} 条）`);
    return file;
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

  function writeQuality(day, report) {
    return writeJsonFile(qualityPath(day), report);
  }

  function readQuality(day) {
    const value = readJsonFile(qualityPath(day));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  /** 所有有 pending 文件的日子（doctor 汇总主人待裁条数用）。 */
  function pendingDays() {
    try {
      return fs.readdirSync(dir)
        .filter((name) => name.endsWith('.pending.jsonl'))
        .map((name) => name.slice(0, -'.pending.jsonl'.length))
        .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day))
        .sort();
    } catch {
      return [];
    }
  }

  /** 所有 pending 行（每条附 day）；读不到的旧文件按空处理。 */
  function readAllPending() {
    return pendingDays().flatMap((day) => readPending(day).map((row) => ({ day, ...row })));
  }

  return {
    dir,
    inputPath, summaryPath, manifestPath, applyStatePath, pendingPath, qualityPath,
    writeInput, readInput, writeSummary, readSummary,
    readManifest, writeManifest, readApplyState, writeApplyState, readPending, writePending,
    writeQuality, readQuality, pendingDays, readAllPending,
  };
}
