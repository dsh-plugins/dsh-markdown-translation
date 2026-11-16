import { createConfigClient, type ConfigView } from '@dsh-plugin/dsh-loader/client';

/** 配置变更立即撤销旧路由，读取完成后才允许提交新的翻译。 */
export interface Preferences { ready: boolean; error: boolean; autoRetry: boolean; routeKey: string }
export interface Environment {
  getSnapshot(): Preferences;
  subscribe(listener: () => void): () => void;
  refresh(): void;
  dispose(): void;
  cache: Map<string, string>;
}
export function createEnvironment(warn: (message: string) => void): Environment {
  const lifetime = new AbortController();
  const client = createConfigClient((url, init: RequestInit = {}) => fetch(url, {
    ...init, signal: AbortSignal.any([lifetime.signal, ...(init.signal ? [init.signal] : [])])
  }), url => new EventSource(url));
  let snapshot: Preferences = { ready: false, error: false, autoRetry: true, routeKey: '' };
  const listeners = new Set<() => void>();
  let revision = 0, reading = false;
  const publish = (next: Preferences): void => { snapshot = next; for (const listener of listeners) { listener(); } };
  const read = async (): Promise<void> => {
    if (reading || lifetime.signal.aborted) { return; }
    reading = true;
    try {
      while (!lifetime.signal.aborted) {
        const observed = revision;
        let views: ConfigView[];
        try { views = await client.list(); }
        catch (error) {
          if (lifetime.signal.aborted) { return; }
          warn(`思考翻译配置读取失败：${error instanceof Error ? error.message : String(error)}`);
          publish({ ...snapshot, ready: false, error: true });
          if (observed === revision) { return; }
          continue;
        }
        if (lifetime.signal.aborted) { return; }
        if (observed !== revision) { continue; }
        const own = views.find(view => view.template.id === 'dsh-markdown-translation');
        const auxiliary = views.find(view => view.template.id === 'dsh-auxiliary');
        publish({ ready: own !== undefined, error: own === undefined, autoRetry: own?.value.autoRetry !== false,
          routeKey: JSON.stringify(auxiliary?.value.translation ?? null) });
        return;
      }
    } finally { reading = false; }
  };
  const refresh = (): void => {
    revision++;
    publish({ ...snapshot, ready: false, error: false });
    void read();
  };
  const unsubscribe = client.subscribe(refresh);
  refresh();
  const cache = new Map<string, string>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh, cache,
    dispose() { lifetime.abort(); unsubscribe(); client.dispose(); listeners.clear(); cache.clear(); }
  };
}
