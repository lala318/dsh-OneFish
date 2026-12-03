/**
 * 组件注册表：manifest 校验、生命周期、scoped handle、outbound 订阅。
 *
 * 这一层不读文件；状态目录由 component-store 注入。
 */
import { COMPONENT_API_VERSION, validateComponentManifest } from '../domain/component-manifest.js';

function semverSatisfies(actual, range) {
  const a = String(actual || '').split('.').map(Number);
  const r = String(range || '').trim();
  if (!r) return true;
  if (r.startsWith('^')) {
    const w = r.slice(1).split('.').map(Number);
    // caret：^1.2.3 → <2.0.0；^0.1.0 → <0.2.0；^0.0.3 → <0.0.4
    if (w[0] > 0) return a[0] === w[0] && (a[1] > w[1] || (a[1] === w[1] && a[2] >= w[2]));
    if (w[1] > 0) return a[0] === 0 && a[1] === w[1] && a[2] >= w[2];
    return a[0] === 0 && a[1] === 0 && a[2] === w[2];
  }
  return r === actual;
}

/** 配置快照：组件拿到的是深冻结副本，改它不会影响 Core 的实时配置。 */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function snapshotComponentConfig(config, componentId) {
  const value = config?.components?.[componentId];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.freeze({});
  try {
    return deepFreeze(JSON.parse(JSON.stringify(value)));
  } catch {
    return Object.freeze({});
  }
}

export function createComponentRegistry({
  core,
  componentStore,
  version = '0.1.0',
  logger = () => {},
  submit = null,
  config = {},
} = {}) {
  const records = new Map();
  const outboundListeners = new Map();
  let submitFn = submit;

  function setSubmit(fn) {
    submitFn = typeof fn === 'function' ? fn : null;
  }

  function onOutbound(componentId, handler) {
    if (typeof handler !== 'function') throw new Error('outbound handler must be a function');
    let set = outboundListeners.get(componentId);
    if (!set) {
      set = new Set();
      outboundListeners.set(componentId, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  function emitOutbound(componentId, event) {
    const set = outboundListeners.get(componentId);
    if (!set) return 0;
    let count = 0;
    for (const handler of [...set]) {
      try {
        handler(event);
        count += 1;
      } catch (error) {
        logger(`组件 outbound 处理失败 ${componentId}：${error?.message ?? error}`);
      }
    }
    return count;
  }

  function makeScope(manifest) {
    // 声明 state:false 的组件不落地，也不该拿到一个状态目录。
    const stateDir = manifest.state ? componentStore.ensure(manifest.id) : '';
    const scope = {
      id: manifest.id,
      manifest,
      stateDir,
      config: snapshotComponentConfig(config, manifest.id),
      session: Object.freeze({
        ensureToday: (...args) => core.session.ensureToday(...args),
        current: () => core.session.current(),
        submit: async (envelope) => {
          if (!submitFn) throw new Error('component broker is not ready');
          return submitFn(manifest.id, envelope);
        },
        onOutbound: (handler) => onOutbound(manifest.id, handler),
      }),
      // 只读：人格和记忆的写入权归 Core/主人，组件不能改。
      persona: Object.freeze({
        get: () => core.persona.get(),
        list: () => core.persona.list(),
        block: (opts) => core.persona.block(opts),
      }),
      memory: Object.freeze({
        search: (query, opts) => core.memory.search(query, opts),
        list: (opts) => core.memory.list(opts),
        blocks: () => core.memory.blocks(),
      }),
      bootPack: Object.freeze({
        preview: () => {
          const active = core.session.current();
          const status = core.session.status();
          const day = active?.day || status.stats?.currentDay || '';
          return core.bootPack.build({ day, workspace: active });
        },
      }),
    };
    if (manifest.capabilities.jobs && core.reminders?.forComponent) {
      scope.reminders = core.reminders.forComponent(manifest.id);
    }
    return Object.freeze(scope);
  }

  async function register(component) {
    const manifest = validateComponentManifest(component?.manifest);
    const existing = records.get(manifest.id);
    if (existing) {
      if (existing.status === 'starting' || existing.status === 'running') {
        throw new Error(`component already registered: ${manifest.id}`);
      }
      // 停掉或启动失败的组件允许重新注册（例如换配置后重新启用）。
      outboundListeners.delete(manifest.id);
      records.delete(manifest.id);
    }
    if (!semverSatisfies(version, manifest.core)) {
      throw new Error(`component ${manifest.id} requires core ${manifest.core}, current ${version}`);
    }
    const scope = makeScope(manifest);
    const record = {
      id: manifest.id,
      manifest,
      component,
      scope,
      status: 'starting',
      error: '',
    };
    records.set(manifest.id, record);
    try {
      await component.start?.(scope);
      record.status = 'running';
      logger(`组件已启动：${manifest.id} v${manifest.version}`);
    } catch (error) {
      record.status = 'failed';
      record.error = String(error?.message ?? error);
      logger(`组件启动失败 ${manifest.id}：${record.error}`);
    }
    return {
      id: manifest.id,
      manifest,
      get status() { return record.status; },
      stop: () => stop(manifest.id),
    };
  }

  async function stop(componentId) {
    const record = records.get(componentId);
    if (!record) return false;
    try {
      await record.component.stop?.();
    } catch (error) {
      logger(`组件停止失败 ${componentId}：${error?.message ?? error}`);
    }
    record.status = 'stopped';
    // 停掉的组件不能再收到 assistant 文本，否则等于还在运行。
    outboundListeners.delete(componentId);
    return true;
  }

  function get(componentId) {
    return records.get(componentId) || null;
  }

  function list() {
    return [...records.values()].map((record) => ({
      id: record.id,
      name: record.manifest.name,
      version: record.manifest.version,
      status: record.status,
      error: record.error,
      capabilities: record.manifest.capabilities,
    }));
  }

  function health(componentId) {
    const record = records.get(componentId);
    if (!record) return null;
    return {
      id: record.id,
      status: record.status,
      error: record.error,
      hasStart: typeof record.component.start === 'function',
      hasStop: typeof record.component.stop === 'function',
      hasRenderPrompt: typeof record.component.renderPrompt === 'function',
    };
  }

  return {
    apiVersion: COMPONENT_API_VERSION,
    register,
    stop,
    get,
    list,
    health,
    emitOutbound,
    setSubmit,
  };
}
