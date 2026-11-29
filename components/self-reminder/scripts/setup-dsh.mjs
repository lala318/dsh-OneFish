#!/usr/bin/env node
/** Register the self-reminder MCP server and retire its former standalone bundle. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const bundle = 'onefish-component-self-reminder';
const mcpBegin = '# === onefish-component-self-reminder MCP BEGIN ===';
const mcpEnd = '# === onefish-component-self-reminder MCP END ===';
const args = process.argv.slice(2);
const profile = args.find((arg) => !arg.startsWith('-')) || process.env.DSH_PROFILE || 'desktop';
const dryRun = args.includes('--dry-run') || args.includes('-n');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

function log(message) { console.log(`[setup-${bundle}]${dryRun ? ' (dry-run)' : ''} ${message}`); }
function fail(message) { console.error(`[setup-${bundle}] ERROR: ${message}`); process.exit(1); }
function yamlQuote(value) { return `'${String(value).replace(/'/g, "''")}'`; }
function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch { return null; }
}
function backup(file) {
  if (dryRun || !fs.existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, `${file}.bak-${bundle}-${stamp}`);
}
function writeJson(file, value) {
  if (dryRun) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}
function findNodeExe() {
  const candidates = [
    process.env.DSH_NODE,
    path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    process.execPath,
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate) && /node(\.exe)?$/i.test(candidate)) || process.execPath;
}

function removeStandaloneBundle(profileDir) {
  const file = path.join(profileDir, 'package.json');
  const pkg = readJson(file);
  if (!pkg) fail(`无法读取：${file}`);
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  const hadDependency = Object.hasOwn(pkg.dependencies, bundle);
  const next = pkg.dsh.profile.bundles.filter((name) => name !== bundle);
  const hadBundle = next.length !== pkg.dsh.profile.bundles.length;
  if (!hadDependency && !hadBundle) {
    log('profile已未将组件注册为顶层bundle');
    return;
  }
  delete pkg.dependencies[bundle];
  pkg.dsh.profile.bundles = next;
  backup(file);
  writeJson(file, pkg);
  log(`${dryRun ? '将移除' : '已移除'}旧的独立bundle注册：${bundle}`);
}

function patchProfileMcp(profileDir) {
  const file = path.join(profileDir, 'cordis.patch.yml');
  let patch = '';
  try { patch = fs.readFileSync(file, 'utf8'); } catch {}
  if (patch.charCodeAt(0) === 0xfeff) patch = patch.slice(1);
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(`${escape(mcpBegin)}[\\s\\S]*?${escape(mcpEnd)}\\r?\\n?`, 'm');
  patch = patch.replace(blockRe, '').replace(/\s+$/g, '');

  const nodeExe = findNodeExe();
  const mcpEntry = path.join(packageRoot, 'lib', 'mcp.mjs');
  if (!fs.existsSync(mcpEntry)) fail(`MCP入口不存在：${mcpEntry}`);
  const coreHome = path.resolve(process.env.ONEFISH_CORE_HOME || path.join(dshHome, 'onefish-data'));
  const block = [
    mcpBegin,
    '- insert:',
    '    - id: mcp-onefish-self-reminder',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: onefish-self-reminder',
    '        transport: stdio',
    `        command: ${yamlQuote(nodeExe)}`,
    '        args:',
    `          - ${yamlQuote(mcpEntry)}`,
    '        env:',
    `          ONEFISH_CORE_HOME: ${yamlQuote(coreHome)}`,
    '        toolCallTimeoutMs: 60000',
    mcpEnd,
    '',
  ].join('\n');

  if (dryRun) {
    log(`将更新MCP配置：${file}`);
    console.log(block);
    return;
  }
  backup(file);
  fs.writeFileSync(file, `${patch ? `${patch}\n\n` : ''}${block}`, 'utf8');
  log(`已更新MCP配置：${file}`);
}

if (profile === '.' || profile === '..' || profile === 'node_modules'
  || /[\\/\x00-\x1f<>:"|?*]/.test(profile) || /[. ]$/.test(profile)) fail(`非法profile：${JSON.stringify(profile)}`);
const profileDir = path.join(dshHome, 'profiles', profile);
if (!fs.existsSync(path.join(packageRoot, 'package.json'))) fail(`组件包不存在：${packageRoot}`);
if (!fs.existsSync(path.join(profileDir, 'package.json'))) fail(`profile不存在：${profileDir}`);

log(`profile：${profile}`);
log('组件由 onefish-core 内部注册；此脚本只管理MCP server。');
removeStandaloneBundle(profileDir);
patchProfileMcp(profileDir);
log('完全退出并重启DSH后，记事工具应出现为 mcp__onefish-self-reminder__self_reminder_*。');
