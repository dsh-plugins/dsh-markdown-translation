import type { ComponentType } from 'react';
import { mountPluginConfig } from '@dsh-plugin/dsh-config-api/client';
import { createEnvironment } from './environment.js';
import { TranslationBody, type TranslationBodyProps } from './TranslationBody.js';

export const name = '@dsh-plugin/dsh-markdown-translation';
export const inject = ['slots'];
const bodySlot = 'conversation.chat.reasoning.body';
const officialTranslation = '@deepseek-ai/dsh-experimental-client-ui-cot-translation';

interface Entry {
  module?: string;
  registrant?: string;
  locale?: string;
  options: { priority?: number };
  inject?: (...args: never[]) => Record<string, unknown>;
}
interface Slots {
  entries(key: string): readonly Entry[];
  subscribe(key: string, listener: () => void): () => void;
  inject(key: string, callback: () => (() => void)): () => void;
  register(options: { name: string; priority: number; registrant: string; locale?: string; inject: NonNullable<Entry['inject']> }, component: ComponentType<Omit<TranslationBodyProps, 'environment'>>): () => void;
}
interface ClientContext {
  slots: Slots;
  get?(key: string): unknown;
  effect(effect: () => (() => void)): unknown;
  logger: { warn(message: string): void };
}

/** 使用公开插槽覆盖官方正文，保留官方注入回调及其宿主模型路由。 */
export function apply(ctx: ClientContext): void {
  const { slots } = ctx;
  const clientCtx: Parameters<typeof mountPluginConfig>[0] = {
    slots: slots as unknown as Parameters<typeof mountPluginConfig>[0]['slots'],
    get: key => ctx.get?.(key) ?? (key === 'slots' ? slots : undefined),
    effect: fn => ctx.effect(() => fn() ?? (() => {})),
  };
  mountPluginConfig(clientCtx, {
    id: 'dsh-markdown-translation',
    packageName: name,
  });
  ctx.effect(() => {
    const environment = createEnvironment(message => { ctx.logger.warn(message); });
    const offSlot = slots.inject(bodySlot, () => {
      let selected: Entry | undefined;
      let offEntry: (() => void) | undefined;
      const sync = (): void => {
        // 部分旧版不记录包名，保留官方命名空间作为识别依据。
        const official = slots.entries(bodySlot).find(entry => entry.locale === 'cotTranslation'
          && (entry.module === undefined || entry.module === officialTranslation)
          && entry.registrant !== name && typeof entry.inject === 'function');
        if (official === selected) { return; }
        const previous = offEntry;
        offEntry = undefined;
        selected = official;
        previous?.();
        if (!official?.inject) { return; }
        offEntry = slots.register({
          name: bodySlot,
          priority: (official.options.priority ?? 0) - 10,
          registrant: name,
          locale: official.locale,
          inject: official.inject,
        }, props => <TranslationBody {...props} environment={environment} />);
      };
      const unsubscribe = slots.subscribe(bodySlot, sync);
      sync();
      return () => {
        unsubscribe();
        offEntry?.();
        selected = undefined;
      };
    });
    return () => { offSlot(); environment.dispose(); };
  });
}
