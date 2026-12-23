/**
 * DSH tools API compatibility helpers (no @deepseek-ai imports).
 *
 * DSH 0.2 exposes `definitions(scope?)`; DSH 0.3 removes it and exposes
 * `getAll(scope?)` instead. Callers that need the old version's global-only
 * view must keep passing no scope; scoped readers pass the Agent (its ScopeKey)
 * on both versions.
 *
 * DSH 0.3 also has versioned style root registries: Native lists the visible
 * registrations; PTC lists only the reserved `run_code` entry. OneFish supports
 * Native only. The utilities below let both guards detect the PTC-only shape
 * without depending on DSH packages.
 */

export const RUN_CODE_TOOL_NAME = 'run_code';

/** Discriminator requested for the dual-version work-tool visibility path. */
export function hasLegacyToolsApi(tools) {
  return typeof tools?.definitions === 'function';
}

/**
 * Which read API exists on this tools object:
 * `definitions` (0.2), `getAll` (0.3), or neither.
 */
export function toolReadApi(tools) {
  if (typeof tools?.definitions === 'function') return 'definitions';
  if (typeof tools?.getAll === 'function') return 'getAll';
  return null;
}

/**
 * Read visible tool names without throwing.
 *
 * @param {object} tools - `agent.ctx.tools` or the root `ctx.tools`.
 * @param {object} [options]
 * @param {object} [options.scope] - Agent scope key; pass the Agent to include
 *   preset-scoped (inherited) tools. Without it, 0.2/0.3 reads only the
 *   unscoped layer.
 * @param {boolean} [options.legacyUnscoped] - For 0.2 work-session MCP probing
 *   only: its historical behavior calls `definitions()` with no scope. This
 *   option never affects 0.3's `getAll(scope)`.
 * @returns {{ api: 'definitions'|'getAll'|null, names: string[], error: string|null }}
 *   `api: null` means neither read API exists (unavailable); `api` plus an
 *   empty `names` means the API succeeded and the scope truly sees no tools.
 */
export function readVisibleToolNames(tools, { scope, legacyUnscoped = false } = {}) {
  const api = toolReadApi(tools);
  if (!api) return { api: null, names: [], error: null };

  let list;
  try {
    list = api === 'definitions'
      ? (legacyUnscoped ? tools.definitions() : tools.definitions(scope))
      : tools.getAll(scope);
  } catch (error) {
    return { api, names: [], error: String(error?.message ?? error) };
  }

  const names = [];
  const seen = new Set();
  for (const definition of Array.isArray(list) ? list : []) {
    const name = String(definition?.name ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return { api, names, error: null };
}

/**
 * DSH 0.3 PTC root: `getAll(agent)` lists only the program entry `run_code`.
 * This is an unambiguous PTC-root sign for the versions OneFish targets; a
 * Native step never exposes the reserved name. A read failure or an empty list
 * does not count as PTC.
 */
export function isPtcRootToolList(read) {
  return read?.api === 'getAll'
    && !read.error
    && read.names.length === 1
    && read.names[0] === RUN_CODE_TOOL_NAME;
}
