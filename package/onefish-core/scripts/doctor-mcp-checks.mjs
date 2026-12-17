/**
 * doctor 的 MCP 检查（纯函数，便于用测试 fixture 覆盖）：
 *
 * - preset：onefish-core preset 的 plugins 里必须有三条 dsh-mcp-client；
 * - profile：当前 MCP 只应挂在 preset 里；profile 顶层的旧 mcp-onefish-* 残留按「提醒」报告。
 *
 * 文件由 scripts/doctor.mjs 读取后传入；这里不直接访问真实 profile。
 */
import yaml from 'js-yaml';

export const MCP_CLIENT_NAME = '@deepseek-ai/dsh-mcp-client';
export const ONEFISH_PRESET_ID = 'onefish-core';
export const EXPECTED_MCP_SERVERS = Object.freeze([
  'onefish-core',
  'onefish-bili',
  'onefish-self-reminder',
]);

// preset YAML 里有 `disabled: !!js ...`；体检只读结构，遇到自定义 tag 原样保留即可。
const JS_TAG = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data) => data,
});
const YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TAG]);

function parseYaml(text) {
  return yaml.load(String(text ?? ''), { schema: YAML_SCHEMA });
}

function findPreset(node, presetId) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findPreset(item, presetId);
      if (hit) return hit;
    }
    return null;
  }
  if (node.config?.id === presetId && Array.isArray(node.config?.plugins)) return node;
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') {
      const hit = findPreset(value, presetId);
      if (hit) return hit;
    }
  }
  return null;
}

/** 检查 onefish-core preset 里的三条 MCP client。 */
export function inspectPresetMcp(text, { presetId = ONEFISH_PRESET_ID, expected = EXPECTED_MCP_SERVERS } = {}) {
  const expectedList = [...expected];
  let doc;
  try {
    doc = parseYaml(text);
  } catch (error) {
    const message = String(error?.message ?? error);
    return {
      status: 'fail',
      ok: false,
      servers: [],
      missing: expectedList,
      error: message,
      detail: `无法解析 preset：${message}`,
      hint: '检查 presets/onefish-core.patch.yml 是否是合法 YAML；修好后重启 DSH',
    };
  }

  const preset = findPreset(doc, presetId);
  if (!preset) {
    return {
      status: 'fail',
      ok: false,
      servers: [],
      missing: expectedList,
      error: `preset ${presetId} 不存在`,
      detail: `没有找到 preset ${presetId}`,
      hint: '检查 presets/onefish-core.patch.yml 的 preset-onefish-core；修好后重启 DSH',
    };
  }

  const plugins = preset.config.plugins;
  const servers = [...new Set(plugins
    .filter((plugin) => plugin?.name === MCP_CLIENT_NAME)
    .map((plugin) => String(plugin?.config?.serverName ?? '').trim())
    .filter(Boolean))];
  const missing = expectedList.filter((name) => !servers.includes(name));

  if (missing.length) {
    return {
      status: 'fail',
      ok: false,
      servers,
      missing,
      error: `缺少 MCP：${missing.join(' / ')}`,
      detail: `onefish-core preset 缺少 MCP：${missing.join(' / ')}（现有：${servers.join(' / ') || '无'}）`,
      hint: '检查 presets/onefish-core.patch.yml 的 preset-onefish-core.config.plugins；修好后重启 DSH',
    };
  }

  return {
    status: 'pass',
    ok: true,
    servers,
    missing: [],
    error: '',
    detail: `onefish-core preset 已挂 ${expectedList.length} 条：${servers.join(' / ')}`,
    hint: '',
  };
}

/** 检查 profile 顶层是否还留着旧 mcp-onefish-* 条目（旧 setup 写的残留）。 */
export function inspectProfileMcpResidue(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch (error) {
    const message = String(error?.message ?? error);
    return {
      status: 'warn',
      ok: false,
      ids: [],
      error: message,
      detail: `未能解析 profile 的 cordis.patch.yml，无法检查旧 MCP 残留：${message}`,
      hint: '检查该 YAML 是否合法；旧 MCP 残留可用 npm run setup 清理',
    };
  }

  const entries = [];
  const collect = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    entries.push(entry);
    if (Array.isArray(entry.insert)) {
      for (const child of entry.insert) collect(child);
    }
  };
  if (Array.isArray(doc)) {
    for (const entry of doc) collect(entry);
  } else if (doc && typeof doc === 'object') {
    collect(doc);
  }

  const found = new Set();
  for (const entry of entries) {
    if (typeof entry.id === 'string' && entry.id.startsWith('mcp-onefish-')) {
      found.add(entry.id);
      continue;
    }
    const serverName = entry.name === MCP_CLIENT_NAME ? String(entry.config?.serverName ?? '') : '';
    if (serverName.startsWith('onefish-')) found.add(serverName);
  }
  const ids = [...found];

  if (!ids.length) {
    return {
      status: 'pass',
      ok: true,
      ids,
      error: '',
      detail: 'profile 顶层没有旧 mcp-onefish-* 残留',
      hint: '',
    };
  }

  return {
    status: 'warn',
    ok: false,
    ids,
    error: '',
    detail: `profile 顶层仍有旧 MCP 残留：${ids.join('、')}`,
    hint: '跑 npm run setup 清理旧 profile 残留；onefish-core / bili / self-reminder 三条 MCP 在 onefish-core preset 里',
  };
}
