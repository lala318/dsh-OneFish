#!/usr/bin/env node
/**
 * Retire the former standalone bundle and clean legacy profile MCP blocks.
 * The MCP server itself is mounted by the onefish-core preset, not written here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const bundle = 'onefish-component-self-reminder';
const mcpBegin = '# === onefish-component-self-reminder MCP BEGIN ===';
const mcpEnd = '# === onefish-component-self-reminder MCP END ===';
const mcpPresetNote = 'MCP 已迁移到 onefish-core preset（presets/onefish-core.patch.yml），不再写入 profile；这里只清理旧版本残留的 MCP 段。';
const args = process.argv.slice(2);
const profile = args.find((arg) => !arg.startsWith('-')) || process.env.DSH_PROFILE || 'desktop';
const dryRun = args.includes('--dry-run') || args.includes('-n');
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

function log(message) { console.log(`[setup-${bundle}]${dryRun ? ' (dry-run)' : ''} ${message}`); }
function fail(message) { console.error(`[setup-${bundle}] ERROR: ${message}`); process.exit(1); }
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

/**
 * 清理旧版本写进 profile 的 MCP 段，可重复执行。
 *
 * 阶段 B 起 MCP server 只挂在 onefish-core preset 里，这里不再往 profile 追加；
 * 保留清理是为了老机器升级后跑一次 setup 自动去掉残留段。
 */
function cleanupProfileMcp(profileDir) {
  const file = path.join(profileDir, 'cordis.patch.yml');
  let patch = '';
  try { patch = fs.readFileSync(file, 'utf8'); } catch {}
  if (patch.charCodeAt(0) === 0xfeff) patch = patch.slice(1);
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(`${escape(mcpBegin)}[\\s\\S]*?${escape(mcpEnd)}\\r?\\n?`, 'm');
  const matched = blockRe.test(patch);
  const next = matched ? patch.replace(blockRe, '').replace(/\s+$/g, '') : patch;

  const mcpEntry = path.join(packageRoot, 'lib', 'mcp.mjs');
  if (!fs.existsSync(mcpEntry)) fail(`MCP入口不存在：${mcpEntry}`);

  log(mcpPresetNote);
  if (!matched) {
    log(`profile 里没有旧的 MCP 段：${file}`);
    return;
  }
  if (dryRun) {
    log(`将清理 profile 里旧的 MCP 段：${file}`);
    return;
  }
  backup(file);
  fs.writeFileSync(file, next, 'utf8');
  log(`已清理 profile 里旧的 MCP 段：${file}`);
}

if (profile === '.' || profile === '..' || profile === 'node_modules'
  || /[\\/\x00-\x1f<>:"|?*]/.test(profile) || /[. ]$/.test(profile)) fail(`非法profile：${JSON.stringify(profile)}`);
const profileDir = path.join(dshHome, 'profiles', profile);
if (!fs.existsSync(path.join(packageRoot, 'package.json'))) fail(`组件包不存在：${packageRoot}`);
if (!fs.existsSync(path.join(profileDir, 'package.json'))) fail(`profile不存在：${profileDir}`);

log(`profile：${profile}`);
log('组件由 onefish-core 内部注册；MCP server 只挂在 onefish-core preset 里，此脚本不再写 profile 的 MCP 段。');
removeStandaloneBundle(profileDir);
cleanupProfileMcp(profileDir);
log('完全退出并重启DSH后，OneFish Core 会话里的记事工具应出现为 mcp__onefish-self-reminder__self_reminder_*。');
