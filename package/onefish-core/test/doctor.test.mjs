#!/usr/bin/env node
/**
 * doctor 测试：
 *   - onefish-core preset 里三条 MCP 都在 → 通过；缺一条 → 异常；
 *   - profile 顶层还有旧 mcp-onefish-* → 提醒（不是异常）；
 *   - 空目录不再误报异常；
 *   - 合法 profile 注册（MCP 已迁进 preset）→ 0 异常。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXPECTED_MCP_SERVERS,
  inspectPresetMcp,
  inspectProfileMcpResidue,
} from '../scripts/doctor-mcp-checks.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..');
const doctorScript = path.join(packageRoot, 'scripts', 'doctor.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-core-doctor-'));
const dshHome = path.join(temp, 'dsh');

function presetFixture(servers) {
  return [
    '- insert:',
    '    - id: preset-onefish-core',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: onefish-core',
    '        plugins:',
    ...servers.flatMap((server) => [
      `          - id: mcp-${server}`,
      "            name: '@deepseek-ai/dsh-mcp-client'",
      '            config:',
      `              serverName: ${server}`,
    ]),
  ].join('\n');
}

function runDoctor(args = []) {
  const result = spawnSync(process.execPath, [doctorScript, ...args], {
    env: {
      ...process.env,
      ONEFISH_CORE_HOME: temp,
      DSH_HOME: dshHome,
      DSH_PROFILE: '',
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { result, out: `${result.stdout || ''}${result.stderr || ''}` };
}

try {
  // ── MCP preset 检查：真实 preset 三条都在，fixture 缺一条要异常 ──
  const realPresetText = fs.readFileSync(path.join(packageRoot, 'presets', 'onefish-core.patch.yml'), 'utf8');
  const currentPreset = inspectPresetMcp(realPresetText);
  assert.equal(currentPreset.status, 'pass', `当前 preset 应通过：${currentPreset.detail}`);
  assert.deepEqual([...currentPreset.servers].sort(), [...EXPECTED_MCP_SERVERS].sort());

  const all = inspectPresetMcp(presetFixture(EXPECTED_MCP_SERVERS));
  assert.equal(all.status, 'pass', `三条齐全应通过：${all.detail}`);
  const missing = inspectPresetMcp(presetFixture(['onefish-core', 'onefish-bili']));
  assert.equal(missing.status, 'fail', '缺一条应为异常');
  assert.deepEqual(missing.missing, ['onefish-self-reminder'], '应指出缺的是 self-reminder');

  // ── profile 顶层旧残留：按提醒报告 ──
  const cleanProfile = '- id: keep-row\n  name: some-plugin\n';
  const directResidue = [
    '- id: mcp-onefish-core',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  config:',
    '    serverName: onefish-core',
  ].join('\n');
  const insertResidue = [
    '- insert:',
    '    - id: mcp-onefish-bili',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: onefish-bili',
  ].join('\n');
  assert.equal(inspectProfileMcpResidue(cleanProfile).status, 'pass');
  assert.deepEqual(inspectProfileMcpResidue(directResidue).ids, ['mcp-onefish-core']);
  assert.equal(inspectProfileMcpResidue(directResidue).status, 'warn');
  assert.deepEqual(inspectProfileMcpResidue(insertResidue).ids, ['mcp-onefish-bili']);

  // ── 空 home：不误报异常，真实 preset 里的三条 MCP 仍要报通过 ──
  const empty = runDoctor();
  assert.match(empty.out, /OneFish Core 体检/, '应打印体检标题');
  assert.match(empty.out, /Node 运行时：v/, '应报告 Node 版本');
  assert.match(empty.out, /agent preset/, '应检查 preset 是否存在');
  assert.match(empty.out, /MCP 注册（onefish-core preset）：onefish-core preset 已挂 3 条/);
  assert.doesNotMatch(empty.out, /cordis\.patch\.yml 里没有 mcp-onefish-core/, '不应再用旧的 profile 顶层 MCP 口径');
  assert.match(empty.out, /通过 \d+ · 提醒 \d+ · 异常 0/, `空目录下不应有异常项：\n${empty.out}`);
  assert.equal(empty.result.status, 0, `退出码应为 0，实际 ${empty.result.status}\n${empty.out}`);

  // 再跑一次 --init，应该补出人格卡和配置文件
  const init = runDoctor(['--init']);
  assert.match(init.out, /人格卡：已写一版空壳/);
  assert.ok(fs.existsSync(path.join(temp, 'persona.md')), '--init 应写出人格卡');
  assert.ok(fs.existsSync(path.join(temp, 'config.json')), '--init 应写出配置文件');

  // ── 合法 profile：MCP 迁到 preset 后应 0 异常，而不是假异常 ──
  const profile = 'testprofile';
  const profileDir = path.join(dshHome, 'profiles', profile);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-doctor-test',
    private: true,
    dependencies: { 'onefish-core': 'link:test' },
    dsh: { profile: { bundles: ['onefish-core'] } },
  }, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'onefish-core'), { recursive: true });
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  fs.writeFileSync(patchFile, cleanProfile, 'utf8');

  const clean = runDoctor([profile]);
  assert.match(clean.out, /MCP 旧残留（profile 顶层）：profile 顶层没有旧 mcp-onefish-\* 残留/);
  assert.match(clean.out, /MCP 注册（onefish-core preset）：.*已挂 3 条/);
  assert.match(clean.out, /异常 0/, `迁移后的 profile 不应再有假异常：\n${clean.out}`);
  assert.equal(clean.result.status, 0, `退出码应为 0，实际 ${clean.result.status}\n${clean.out}`);

  // ── profile 顶层旧残留：提醒，不阻塞（preset 检查仍通过） ──
  fs.writeFileSync(patchFile, `${cleanProfile}${directResidue}\n`, 'utf8');
  const residue = runDoctor([profile]);
  assert.match(residue.out, /MCP 旧残留（profile 顶层）：profile 顶层仍有旧 MCP 残留：mcp-onefish-core/);
  assert.match(residue.out, /MCP 注册（onefish-core preset）：.*已挂 3 条/);
  assert.match(residue.out, /异常 0/, `旧残留应是提醒而不是异常：\n${residue.out}`);
  assert.equal(residue.result.status, 0, `有提醒但无异常时退出码应为 0，实际 ${residue.result.status}\n${residue.out}`);

  console.log('✅ doctor 测试通过（preset MCP 三条/缺一条、profile 旧残留提醒、0 假异常）');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
