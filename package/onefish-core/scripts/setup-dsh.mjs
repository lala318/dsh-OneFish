#!/usr/bin/env node
/**
 * 注册 OneFish Core 到当前 DSH profile（幂等）。
 *
 *   node scripts/setup-onefish-core.mjs [profile]
 *
 * 安装 OneFish Core 作为唯一顶层OneFish DSH插件，并清理旧组件顶层bundle。
 * B站等组件由Core内部注册；三条 MCP server 只挂在 onefish-core preset 里，
 * 本脚本不再往 profile 写 MCP 段，只清理旧版本残留。
 * 不删除旧 surfcore 注册；重启 DSH 后两个插件并存，便于回退。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const BUNDLE = 'onefish-core';
const CHILD_BUNDLES = ['onefish-component-bili', 'onefish-component-self-reminder'];
// 旧版本 setup 写进 profile 的 MCP 标记：core 作为总入口，一并清掉两个组件的旧段。
const LEGACY_MCP_MARKERS = ['onefish-component-web-search', 'onefish-core', ...CHILD_BUNDLES];
const MCP_PRESET_NOTE = 'MCP 已迁移到 onefish-core preset（presets/onefish-core.patch.yml），不再写入 profile；这里只清理旧版本残留的 MCP 段。';
const dryRun = process.argv.includes('--dry-run') || process.argv.includes('-n');

function log(message) {
  console.log(`[setup-onefish-core]${dryRun ? ' (dry-run)' : ''} ${message}`);
}

function fatal(message) {
  console.error(`[setup-onefish-core] ERROR: ${message}`);
  process.exit(1);
}

function ensureDir(dir) {
  if (dryRun) { log(`将创建目录：${dir}`); return; }
  fs.mkdirSync(dir, { recursive: true });
}

function backupFile(file) {
  if (dryRun || !fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.bak-onefish-core-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

function ensureDirLink(linkPath, targetPath, label) {
  if (dryRun) {
    log(`将创建 ${label}：${linkPath} -> ${targetPath}`);
    return linkPath;
  }
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const current = path.resolve(fs.readlinkSync(linkPath));
      if (current.toLowerCase() === path.resolve(targetPath).toLowerCase()) return linkPath;
      fs.unlinkSync(linkPath);
    } else {
      fatal(`${label} 已存在且不是链接：${linkPath}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') fatal(`${label} 检查失败：${error?.message ?? error}`);
  }
  ensureDir(path.dirname(linkPath));
  fs.symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  log(`${label} 已创建：${linkPath}`);
  return linkPath;
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  if (dryRun) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function patchProfilePackage(profileDir, linkDir) {
  const file = path.join(profileDir, 'package.json');
  const pkg = readJson(file, null) || {
    name: `dsh-profile-${path.basename(profileDir)}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  };
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];

  const linkValue = `link:${linkDir.replace(/\\/g, '/')}`;
  const changed = [];
  if (pkg.dependencies[BUNDLE] !== linkValue) {
    pkg.dependencies[BUNDLE] = linkValue;
    changed.push(`dependency ${BUNDLE} -> ${linkValue}`);
  }
  if (!pkg.dsh.profile.bundles.includes(BUNDLE)) {
    pkg.dsh.profile.bundles.push(BUNDLE);
    changed.push(`bundle added: ${BUNDLE}`);
  }
  for (const child of CHILD_BUNDLES) {
    if (Object.hasOwn(pkg.dependencies, child)) {
      delete pkg.dependencies[child];
      changed.push(`stale dependency removed: ${child}`);
    }
    const nextBundles = pkg.dsh.profile.bundles.filter((name) => name !== child);
    if (nextBundles.length !== pkg.dsh.profile.bundles.length) {
      pkg.dsh.profile.bundles = nextBundles;
      changed.push(`stale top-level bundle removed: ${child}`);
    }
  }
  if (changed.length) {
    backupFile(file);
    writeJson(file, pkg);
    for (const line of changed) log(line);
  } else {
    log(`profile package.json 已是最新：${file}`);
  }
}

/**
 * 删掉旧版本 setup 写进 profile 的 MCP 段（web-search / core / 两个组件），可重复执行。
 * 只认 setup 脚本自己写的 BEGIN/END 标记，不碰其他配置。
 */
function stripLegacyMcpBlock(text, marker) {
  const begin = `# === ${marker} MCP BEGIN ===`;
  const end = `# === ${marker} MCP END ===`;
  const start = text.indexOf(begin);
  if (start < 0) return text;
  const stop = text.indexOf(end, start);
  if (stop < 0) return text;
  return `${text.slice(0, start)}${text.slice(stop + end.length)}`
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/g, '');
}

/**
 * 清理旧版本写进 profile 的 MCP 段，可重复执行。
 *
 * 阶段 B 起三条 MCP 只挂在 onefish-core preset（presets/onefish-core.patch.yml）里，
 * 全局不再注册；这里保留清理，让老机器升级后跑一次 setup 就能自动去掉残留段。
 */
function cleanupProfileMcp(profileDir) {
  const file = path.join(profileDir, 'cordis.patch.yml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  // 旧的自定义 web-search MCP 已由 DSH 原生 web 工具取代；两个组件的 MCP 也已迁进 preset。
  const next = LEGACY_MCP_MARKERS.reduce((value, marker) => stripLegacyMcpBlock(value, marker), text);
  log(MCP_PRESET_NOTE);
  if (next === text) {
    log(`profile 里没有旧的 MCP 段：${file}`);
    return;
  }
  if (dryRun) {
    log(`将清理 profile 里旧的 MCP 段：${file}`);
    return;
  }
  backupFile(file);
  fs.writeFileSync(file, next, 'utf8');
  log(`已清理 profile 里旧的 MCP 段：${file}`);
}

const setupArgs = process.argv.slice(2);
let profile = setupArgs.find((arg) => !arg.startsWith('-')) || '';
if (!profile) {
  try {
    const { detectProfile } = await import('./detect-profile.mjs');
    profile = await detectProfile();
  } catch {
    profile = String(process.env.DSH_PROFILE ?? '').trim() || 'desktop';
  }
}

if (profile === '.' || profile === '..' || profile === 'node_modules'
  || /[\\/\x00-\x1f<>:"|?*]/.test(profile) || /[. ]$/.test(profile)) {
  fatal(`非法 profile：${JSON.stringify(profile)}`);
}

const pluginDir = PACKAGE_ROOT;
const profileDir = path.join(DSH_HOME, 'profiles', profile);
if (!fs.existsSync(path.join(pluginDir, 'package.json'))) fatal(`插件包不存在：${pluginDir}`);
if (!fs.existsSync(path.join(profileDir, 'package.json'))) fatal(`profile 不存在：${profileDir}`);
if (!fs.existsSync(path.join(PACKAGE_ROOT, 'presets', 'onefish-core.patch.yml'))) {
  fatal('缺少 presets/onefish-core.patch.yml');
}

log(`profile：${profile}`);
log(`插件：${pluginDir}`);

const installLink = ensureDirLink(path.join(DSH_HOME, 'plugins', BUNDLE), pluginDir, 'bundle install link');
ensureDirLink(path.join(profileDir, 'node_modules', BUNDLE), installLink, 'profile node_modules link');
patchProfilePackage(profileDir, installLink);
cleanupProfileMcp(profileDir);

log('');
log('注册完成。下一步：');
log('  1) 完全退出 DSH，再打开');
log('  2) 设置里应出现 OneFish（OneFish Core）');
log('  3) 在 DSH 对话窗口选择 preset「OneFish Core」开始对话');
log('  4) 旧 SurfCore 仍保留，可随时切回');
