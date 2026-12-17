import { createConfigClient, defaultConfigRoutePrefix, type ConfigView } from '@dsh-plugin/dsh-config-api/client';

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
  const fetchImpl = (url: string, init: RequestInit = {}): Promise<Response> => fetch(url, {
    ...init,
    signal: AbortSignal.any([lifetime.signal, ...(init.signal ? [init.signal] : [])]),
  });
  const ownClient = createConfigClient(fetchImpl, url => new EventSource(url), defaultConfigRoutePrefix('dsh-markdown-translation'));
  const auxClient = createConfigClient(fetchImpl, url => new EventSource(url), defaultConfigRoutePrefix('dsh-auxiliary'));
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
        let own: ConfigView;
        try { own = await ownClient.read('dsh-markdown-translation'); }
        catch (error) {
          if (lifetime.signal.aborted) { return; }
          warn(`思考翻译配置读取失败：${error instanceof Error ? error.message : String(error)}`);
          publish({ ...snapshot, ready: false, error: true });
          if (observed === revision) { return; }
          continue;
        }
        const auxiliary = await auxClient.read('dsh-auxiliary').catch(() => undefined);
        if (lifetime.signal.aborted) { return; }
        if (observed !== revision) { continue; }
        publish({
          ready: true,
          error: false,
          autoRetry: own.value.autoRetry !== false,
          routeKey: JSON.stringify(auxiliary?.value.translation ?? null),
        });
        return;
      }
    } finally { reading = false; }
  };
  const refresh = (): void => {
    revision++;
    publish({ ...snapshot, ready: false, error: false });
    void read();
  };
  const unsubscribeOwn = ownClient.subscribe(refresh);
  let unsubscribeAux = (): void => {};
  try { unsubscribeAux = auxClient.subscribe(refresh); } catch {}
  refresh();
  const cache = new Map<string, string>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh, cache,
    dispose() {
      lifetime.abort();
      unsubscribeOwn();
      unsubscribeAux();
      ownClient.dispose();
      auxClient.dispose();
      listeners.clear();
      cache.clear();
    }
  };
}
