/**
 * Register OneFish component modules inside the single OneFish Core DSH plugin.
 * Component modules are not Cordis plugins and never enter the profile bundle list.
 */
export async function registerChildComponents({ core, entries = [], logger = () => {}, importer = null } = {}) {
  if (!core?.components || typeof core.components.register !== 'function') {
    const error = 'OneFish component registry is unavailable';
    logger(`OneFish 子组件未加载：${error}`);
    return { handles: [], loaded: [], failed: entries.map((entry) => ({ id: entry.id, error })) };
  }

  const load = importer || ((entry) => import(entry.url));
  const handles = [];
  const loaded = [];
  const failed = [];
  for (const entry of entries) {
    const id = String(entry?.id || '').trim();
    try {
      const module = await load(entry);
      const create = module?.[entry.factory];
      if (typeof create !== 'function') throw new Error(`组件没有导出 ${entry.factory}`);
      const handle = await core.components.register(create());
      handles.push(handle);
      if (handle.status === 'running') {
        loaded.push(id);
        logger(`OneFish 子组件已注册：${id}`);
      } else {
        failed.push({ id, error: core.components.get(id)?.error || '组件启动失败' });
        logger(`OneFish 子组件启动失败 ${id}：${core.components.get(id)?.error || 'unknown'}`);
      }
    } catch (error) {
      const message = String(error?.message ?? error);
      failed.push({ id, error: message });
      logger(`OneFish 子组件加载失败 ${id || '(unknown)'}：${message}`);
    }
  }
  return { handles, loaded, failed };
}
