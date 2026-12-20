import { randomUUID } from 'node:crypto';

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

  // Node caches ESM modules by URL. DSH HMR only evicts modules under the profile
  // and its linked package roots, so components loaded from this repository can
  // otherwise survive a plugin reload with their old manifest. A fresh query makes
  // each registration read the current component entry and manifest.
  const loadGeneration = randomUUID();
  const load = importer || ((entry) => {
    const url = new URL(entry.url);
    url.searchParams.set('onefish-load', loadGeneration);
    return import(url.href);
  });
  const handles = [];
  const loaded = [];
  const failed = [];
  for (const entry of entries) {
    const id = String(entry?.id || '').trim();
    try {
      const module = await load(entry);
      const create = module?.[entry.factory];
      if (typeof create !== 'function') throw new Error(`组件没有导出 ${entry.factory}`);
      const component = create();
      // 入口 id 和清单 id 必须一致：否则一个写错的文件会占用别人的状态目录和配置。
      const manifestId = String(component?.manifest?.id || '').trim();
      if (id && manifestId && id !== manifestId) {
        throw new Error(`组件 id 与清单不一致：入口 ${id} / 清单 ${manifestId}`);
      }
      const handle = await core.components.register(component);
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
