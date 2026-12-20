#!/usr/bin/env node
/**
 * OneFish 记忆迁移 CLI（ADR-0011 Migration 0–7；独立 runId、可审计、幂等）。
 *
 *   node scripts/memory-migrate.mjs inventory [--home DIR] [--day YYYY-MM-DD] [--out FILE]
 *   node scripts/memory-migrate.mjs baseline  [--home DIR] [--run-id ID] [--day YYYY-MM-DD]
 *   node scripts/memory-migrate.mjs backup    [--home DIR] [--label LABEL]
 *   node scripts/memory-migrate.mjs restore   --backup BACKUP_DIR --confirm [--home DIR]
 *   node scripts/memory-migrate.mjs apply     --proposals PROPOSALS.json [--home DIR] [--run-id ID] [--day YYYY-MM-DD] [--min-confidence 0.8]
 *   node scripts/memory-migrate.mjs validate  [--home DIR] [--run-id ID]
 *   node scripts/memory-migrate.mjs --help
 *
 * 说明：
 *   - inventory 是纯只读清点：不 mkdir、不写任何文件、不加载向量模型；默认输出结构化 JSON。
 *   - 真实数据只允许执行 inventory；baseline/backup/apply/restore 是写操作，必须在主人明确批准后执行。
 *   - 默认不覆盖没有基线快照的条目；不 hardDelete、不自动删条；历史/软删/draft/rejected 保持原样。
 *   - proposals 格式见 --help 与 lib/memory-migrate.js 注释。每条建议必须有 reason/confidence；
 *     冲突组、core/承诺边界、低置信等默认只进 review 清单，不自动生效；主人在对应 proposal 显式写
 *     ownerApproved:true 后才应用（工具不会替主人审批）。
 *   - restore 必须同时给 --backup 与 --confirm；默认不动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyProposals,
  backupMemory,
  createBaseline,
  inventory,
  restoreMemory,
  validateMigration,
} from '../lib/memory-migrate.js';

const HELP = `OneFish 记忆迁移工具（ADR-0011）

用法：
  node scripts/memory-migrate.mjs <command> [options]

命令：
  inventory  只读清点：缺 halfLifeDays / 五类缺 topic / meta.dormant / active open_loop 缺 reviewAt /
             缺 sourceRefs / draft|rejected / 同 topic 多 active current / 近重复（词面粗筛）/
             系统条目缺字段 / 基线缺失。输出结构化 JSON；--out 才会写报告文件。
             参数：--home DIR  --day YYYY-MM-DD  --out FILE
  baseline   为每条存量追加基线快照到 <space>/audit/migration-baseline.jsonl（不改条目；重跑跳过已建项）。
             参数：--home DIR  --run-id ID  --day YYYY-MM-DD
  backup     备份整个记忆目录到 <home>/state/memory-migrations/backups/<时间戳>/，写 manifest.json + sha256。
             参数：--home DIR  --label TEXT
  restore    从备份恢复；必须显式给 --backup 与 --confirm，否则拒绝且不做任何修改。
             参数：--backup DIR  --confirm  --home DIR
  apply      按 proposals JSON 回填/清理；所有写入走 memory service 门禁、审计、独立 runId；缺基线拒绝覆盖。
             参数：--proposals FILE  --home DIR  --run-id ID  --day YYYY-MM-DD  --min-confidence 0.8
  validate   迁移后对账：总条目不减少/无 hardDelete、基线齐备、适用条目 halfLife/topic/reviewAt/sourceRefs、
             系统条目固定 halfLife、同 topic 最多 1 条 active current、时间戳未重置、review 未决项。
             通过退出码 0，有缺口退出码 1。
             参数：--home DIR  --run-id ID
  --help     显示本帮助。

proposals JSON 格式（格式自定）：
{
  "schema": "onefish-memory-migration-proposals-v1",
  "runId": "可选；缺省由 day + proposals 内容 hash 生成，保证重跑幂等",
  "day": "YYYY-MM-DD",
  "minAutoConfidence": 0.8,
  "proposals": [
    {
      "id": "mem_xxx",
      "action": "update | merge | supersede | scoped | archive",
      "reason": "为什么这样建议（必填）",
      "confidence": 0.95,
      "needsOwnerReview": false,
      "ownerApproved": false,
      "halfLifeDays": 90,
      "topicCategory": "preference",
      "topic": "咖啡喜好",
      "topicRole": "current | scoped",
      "topicNote": "仅出差场景",
      "reviewAt": "2026-12-31",
      "sourceRefs": [{ "day": "2026-12-16", "seq": 3 }],
      "status": "active | dormant | archived",
      "text": "可选：合并后的最终正文（旧版仍留档）",
      "tags": ["可选"],
      "supersededBy": "最终版 id（action=supersede 必填）",
      "mergeIds": ["旧版 id（action=merge 必填；旧版会被标 superseded，supersededBy=本 proposal id）"]
    }
  ]
}

安全规则：
  - 缺基线（audit/migration-baseline.jsonl 无该 id）→ 拒绝覆盖，先跑 baseline。
  - core / commitment 边界、低置信（< minAutoConfidence）、merge / supersede / scoped / archive 等
    默认只生成 review 清单（state/memory-migrations/<runId>/review.json）；只有对应 proposal 显式
    ownerApproved:true 才会应用。工具不替主人审批。
  - draft / rejected、历史 superseded / archived、软删条目不自动修改；缺字段留在报告里。
  - 系统条目（worklog:<day> 等）只按配置 memory.systemHalfLifeDays 固定回填，不要求 topic。
  - 不 hardDelete、不自动删条；迁移写入保留原 lastConfirmedAt / validFrom / updatedAt。
`;

function parseArgs(argv) {
  const args = [...argv];
  const opts = {};
  const positionals = [];
  while (args.length) {
    const token = args.shift();
    if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--confirm') opts.confirm = true;
    else if (token === '--json') opts.json = true;
    else if (token === '--summary') opts.summary = true;
    else if (token.startsWith('--')) {
      const key = token.slice(2);
      const eq = key.indexOf('=');
      if (eq >= 0) opts[key.slice(0, eq)] = key.slice(eq + 1);
      else if (args.length && !args[0].startsWith('--')) opts[key] = args.shift();
      else opts[key] = true;
    } else positionals.push(token);
  }
  return { command: positionals[0] || '', opts, positionals };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function inventorySummary(report) {
  const c = report.counts;
  return [
    `记忆迁移只读清点 ${report.day} · 条目 ${c.totalEntries}（live ${c.liveEntries} / 软删 ${c.deletedEntries} / 系统 ${c.systemEntries}）`,
    `缺 halfLifeDays ${c.missingHalfLifeDays}（适用 ${c.missingHalfLifeApplicable} / 历史等 ${c.missingHalfLifeHistorical}）`,
    `五类缺 topicCategory ${c.missingTopicCategory} / 缺 topic ${c.missingTopic}`,
    `meta.dormant ${c.legacyDormant} · active open_loop 缺 reviewAt ${c.activeOpenLoopsMissingReviewAt}`,
    `缺 sourceRefs ${c.missingSourceRefs}（系统条目缺 sourceRefs ${c.systemMissingSourceRefs} / 缺字段 ${c.systemMissingFields}）`,
    `draft/rejected ${c.draftOrRejected} · 同 topic 多 active current ${c.conflictGroups} 组/${c.conflictEntries} 条`,
    `近重复（词面粗筛）${c.nearDuplicatePairs} 对 · 缺基线 ${c.baselineMissing}（适用 ${c.baselineMissingApplicable}）`,
  ].join('\n');
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !command) {
    process.stdout.write(HELP);
    return 0;
  }
  const home = typeof opts.home === 'string' ? opts.home : '';
  const day = typeof opts.day === 'string' ? opts.day : '';
  try {
    if (command === 'inventory') {
      const report = inventory({ home, day });
      if (opts.out && typeof opts.out === 'string') {
        const file = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        report.writtenTo = file;
      }
      if (opts.summary) process.stdout.write(`${inventorySummary(report)}\n`);
      else printJson(report);
      return 0;
    }
    if (command === 'baseline') {
      const result = createBaseline({ home, day, runId: typeof opts['run-id'] === 'string' ? opts['run-id'] : '' });
      printJson(result);
      return 0;
    }
    if (command === 'backup') {
      const result = backupMemory({ home, label: typeof opts.label === 'string' ? opts.label : '' });
      printJson(result);
      return 0;
    }
    if (command === 'restore') {
      const backupDir = typeof opts.backup === 'string' ? opts.backup : '';
      const result = restoreMemory({ home, backupDir, confirm: opts.confirm === true });
      printJson(result);
      return result.ok ? 0 : 1;
    }
    if (command === 'apply') {
      const proposalsPath = typeof opts.proposals === 'string' ? opts.proposals : '';
      if (!proposalsPath) throw new Error('apply 需要 --proposals FILE');
      const result = await applyProposals({
        home,
        proposalsPath,
        runId: typeof opts['run-id'] === 'string' ? opts['run-id'] : '',
        day,
        minAutoConfidence: opts['min-confidence'] !== undefined ? Number(opts['min-confidence']) : null,
      });
      printJson(result);
      return result.ok ? 0 : 1;
    }
    if (command === 'validate') {
      const result = validateMigration({ home, day, runId: typeof opts['run-id'] === 'string' ? opts['run-id'] : '' });
      printJson(result);
      return result.passed ? 0 : 1;
    }
    throw new Error(`未知命令：${command}（用 --help 查看）`);
  } catch (error) {
    printJson({ ok: false, error: String(error?.message ?? error) });
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
