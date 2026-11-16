import type { ComponentType } from 'react';
import type { DshLoaderUi } from '@dsh-plugin/dsh-loader/client';
import { createEnvironment } from './environment.js';
import { TranslationBody, type TranslationBodyProps } from './TranslationBody.js';

export const name = '@dsh-plugin/dsh-markdown-translation';
export const inject = ['dshLoaderUi'];
const bodySlot = 'conversation.chat.reasoning.body';

interface Entry {
  registrant?: string; locale?: string;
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
  dshLoaderUi: DshLoaderUi;
  effect(effect: () => (() => void)): unknown;
  logger: { warn(message: string): void };
}

/** 使用公开插槽覆盖官方正文，保留官方注入回调及其宿主模型路由。 */
export function apply(ctx: ClientContext): void {
  const slots = ctx.dshLoaderUi.services?.get('slots') as Slots | undefined;
  if (!slots || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function') {
    throw new Error('思考翻译格式增强需要 DSH 0.2.2 的公开插槽接口');
  }
  ctx.effect(() => {
    const environment = createEnvironment(message => { ctx.logger.warn(message); });
    const offSlot = slots.inject(bodySlot, () => {
      let selected: Entry | undefined, offEntry: (() => void) | undefined;
      const sync = (): void => {
        // 生产客户端会压缩 registrant 名称，官方公开的 locale 与注入面保持稳定。
        const official = slots.entries(bodySlot).find(entry => entry.locale === 'cotTranslation'
          && entry.registrant !== name && typeof entry.inject === 'function');
        if (official === selected) { return; }
        const previous = offEntry;
        offEntry = undefined; selected = official;
        previous?.();
        if (!official?.inject) { return; }
        offEntry = slots.register({ name: bodySlot, priority: (official.options.priority ?? 0) - 10,
          registrant: name, locale: official.locale, inject: official.inject }, props => <TranslationBody {...props} environment={environment}/>);
      };
      const unsubscribe = slots.subscribe(bodySlot, sync);
      sync();
      return () => { unsubscribe(); offEntry?.(); selected = undefined; };
    });
    return () => { offSlot(); environment.dispose(); };
  });
}
