import { defineConfig, registerPluginConfig } from '@dsh-plugin/dsh-config-api/host';

export const name = '@dsh-plugin/dsh-markdown-translation';
export const inject: readonly string[] = [];

/** 配置通过 @dsh-plugin/dsh-config-api 保存，语言和模型继续使用官方翻译及辅助模型的设置。 */
export async function apply(ctx: {
  baseUrl?: string;
  get(key: string): unknown;
  effect(fn: () => (() => void) | void): unknown;
  inject?(deps: readonly string[], callback: (ctx: {
    baseUrl?: string;
    get(key: string): unknown;
    effect(fn: () => (() => void) | void): unknown;
  }) => void): void;
}): Promise<void> {
  const injectFn = ctx.inject;
  const configCtx: Parameters<typeof registerPluginConfig>[0] = {
    ...(ctx.baseUrl === undefined ? {} : { baseUrl: ctx.baseUrl }),
    get: key => ctx.get(key),
    ...(typeof injectFn === 'function'
      ? {
          inject: (names, cb) => injectFn.call(ctx, names, scope => cb({
            ...(scope.baseUrl === undefined ? {} : { baseUrl: scope.baseUrl }),
            get: key => scope.get(key),
            effect: fn => scope.effect(() => fn() ?? (() => {})),
          })),
        }
      : {}),
    effect: fn => ctx.effect(() => fn() ?? (() => {})),
  };
  await registerPluginConfig(configCtx, defineConfig({
    id: 'dsh-markdown-translation',
    packageName: name,
    title: '思考翻译格式增强',
    description: '启用官方思考翻译后生效，按完整短句增量翻译并保护 Markdown。',
    fields: [{
      type: 'boolean', key: 'autoRetry', label: '格式校验失败自动重试一次', default: true,
      description: '可能增加一次翻译调用；再次失败时保留该片段原文。'
    }]
  }), { moduleUrl: import.meta.url });
}
