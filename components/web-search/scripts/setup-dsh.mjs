#!/usr/bin/env node
/**
 * 把 web-search MCP 注册到当前 DSH profile（幂等）。
 *   node scripts/setup-dsh.mjs [profile]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const begin = '# === onefish-component-web-search MCP BEGIN ===';
const end = '# === onefish-component-web-search MCP END ===';
const profile = process.argv[2] || process.env.DSH_PROFILE || 'desktop';
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

const file = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
let patch = '';
try { patch = fs.readFileSync(file, 'utf8'); } catch {}
if (patch.charCodeAt(0) === 0xfeff) patch = patch.slice(1);

const blockRe = new RegExp(`${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`, 'm');
patch = patch.replace(blockRe, '').replace(/\s+$/g, '');

const nodeExe = process.env.DSH_NODE
  || path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
const mcpEntry = path.join(packageRoot, 'lib', 'mcp.mjs');
if (!fs.existsSync(mcpEntry)) {
  console.error(`[setup-onefish-web-search] ERROR: 找不到 MCP 入口：${mcpEntry}`);
  process.exit(1);
}
const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;

const block = [
  begin,
  '- insert:',
  '    - id: mcp-onefish-web-search',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: onefish-web-search',
  '        transport: stdio',
  `        command: ${quote(nodeExe)}`,
  '        args:',
  `          - ${quote(mcpEntry)}`,
  '        toolCallTimeoutMs: 60000',
  end,
  '',
].join('\n');

fs.writeFileSync(file, `${patch ? `${patch}\n\n` : ''}${block}`, 'utf8');
console.log(`[setup-onefish-web-search] 已写入 ${file}`);
console.log('完全退出并重启 DSH 后，工具应出现为 mcp__onefish-web-search__web_search / web_fetch。');
