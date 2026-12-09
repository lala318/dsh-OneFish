#!/usr/bin/env node
/**
 * B站 setup-dsh 的 profile MCP 回归：
 *   - 旧版本写进 cordis.patch.yml 的 bili MCP 段会被清掉；
 *   - 不再往 profile 追加新的 MCP 段；
 *   - 清理可重复执行，没有残留时不改写文件；
 *   - dry-run 只提示「MCP 已迁移到 onefish-core preset」，不落盘。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真实 profile，也不联网。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const setupScript = path.join(packageRoot, 'scripts', 'setup-dsh.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-bili-setup-'));
process.on('exit', () => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});

const profile = 'testprofile';
const profileDir = path.join(temp, 'profiles', profile);
const patchFile = path.join(profileDir, 'cordis.patch.yml');
const stateDir = path.join(temp, 'component-state');

const legacyPatch = [
  '# keep this row',
  '- insert:',
  '    - id: keep-row',
  "      name: '@deepseek-ai/dsh-tool-todo'",
  '',
  '# === onefish-component-bili MCP BEGIN ===',
  '- insert:',
  '    - id: mcp-onefish-bili',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '# === onefish-component-bili MCP END ===',
  '',
].join('\n');

function runSetup(...extra) {
  const result = spawnSync(process.execPath, [setupScript, profile, ...extra], {
    env: {
      ...process.env,
      DSH_HOME: temp,
      DSH_PROFILE: profile,
      ONEFISH_COMPONENT_STATE_DIR: stateDir,
      ONEFISH_COMPONENT_CONFIG_FILE: path.join(stateDir, 'config.json'),
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const out = `${result.stdout || ''}${result.stderr || ''}`;
  assert.equal(result.status, 0, `setup 退出码应为 0，实际 ${result.status}\n${out}`);
  return out;
}

test('setup-dsh 清理旧的 bili MCP 段，不再写 profile', () => {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2)}\n`, 'utf8');

  fs.writeFileSync(patchFile, legacyPatch, 'utf8');
  const out = runSetup();
  const cleaned = fs.readFileSync(patchFile, 'utf8');
  assert.match(out, /MCP 已迁移到 onefish-core preset/, '应说明 MCP 已迁移到 preset');
  assert.match(out, /已清理 profile 里旧的 MCP 段/, '应报告清理');
  assert.doesNotMatch(cleaned, /onefish-component-bili MCP BEGIN/, '旧 MCP 段应被清掉');
  assert.doesNotMatch(cleaned, /mcp-onefish-bili/, '旧 MCP 条目应被清掉');
  assert.match(cleaned, /keep-row/, '其它段落不能动');

  // 再跑一次：没有残留时不写文件、也不追加。
  const idempotent = runSetup();
  assert.match(idempotent, /profile 里没有旧的 MCP 段/);
  assert.equal(fs.readFileSync(patchFile, 'utf8'), cleaned, '没有残留时不应改写 profile');

  // 本来就干净的文件：原样保留，不追加 MCP 段。
  const cleanPatch = '- insert:\n    - id: keep-row\n      name: keep\n';
  fs.writeFileSync(patchFile, cleanPatch, 'utf8');
  runSetup();
  assert.equal(fs.readFileSync(patchFile, 'utf8'), cleanPatch, '干净文件不应被改写');

  // dry-run：只提示，不落盘。
  fs.writeFileSync(patchFile, legacyPatch, 'utf8');
  const dry = runSetup('--dry-run');
  assert.match(dry, /MCP 已迁移到 onefish-core preset/, 'dry-run 应说明不再写 profile');
  assert.match(dry, /将清理 profile 里旧的 MCP 段/);
  assert.equal(fs.readFileSync(patchFile, 'utf8'), legacyPatch, 'dry-run 不应改 profile');
});
