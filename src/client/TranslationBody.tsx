import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { TranslationFlow, type TranslationOptions, type TranslationState } from '../translation.js';
import type { Environment } from './environment.js';

type SelectorHook<T> = <S>(selector: (value: T) => S) => S;
/** 官方条目的注入参数保持原样，宿主提供会话身份、语言和渲染工厂。 */
export interface TranslationBodyProps {
  text: string; running: boolean; sessionId: string;
  usePreferences: SelectorHook<{ provider: string; targetLanguage: string }>;
  useTranslationLocale: SelectorHook<{ active: string }>;
  useTranslationLimit: SelectorHook<number>;
  translate: TranslationOptions['translate'];
  t(key: string): string;
  renderFactorySlot(name: string, props: Record<string, unknown>): ReactNode;
  environment: Environment;
}

function GhostButton({ onClick, children }: { onClick(): void; children: ReactNode }): ReactNode {
  return <button
    type="button"
    onClick={onClick}
    style={{
      background: 'transparent',
      border: '1px solid var(--dsh-border-subtle, var(--color-border-2, currentColor))',
      borderRadius: 6,
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 12,
      lineHeight: '20px',
      padding: '1px 8px',
      opacity: 0.85,
    }}
  >{children}</button>;
}

/** 译文与原文使用同一官方 Markdown 工厂，失败只影响对应的片段。 */
export function TranslationBody(props: TranslationBodyProps): ReactNode {
  const { text, running, sessionId, translate, t, environment } = props;
  const selected = props.usePreferences(value => value);
  const locale = props.useTranslationLocale(value => value.active);
  const maxTextChars = props.useTranslationLimit(value => value);
  const settings = useSyncExternalStore(environment.subscribe, environment.getSnapshot, environment.getSnapshot);
  const language = selected.targetLanguage === 'auto' ? locale : selected.targetLanguage;
  const routeKey = JSON.stringify([sessionId, selected.provider, language, selected.provider === 'deepseek-official' ? settings.routeKey : null]);
  const scope = JSON.stringify([routeKey, maxTextChars, settings.autoRetry, settings.ready]);
  const [state, setState] = useState<TranslationState & { scope: string }>({ source: text, text, pending: false, failed: 0, scope });
  const [original, setOriginal] = useState(false);
  const flow = useRef<TranslationFlow | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef({ text, running });
  latest.current = { text, running };
  useEffect(() => {
    if (!settings.ready) { return; }
    const instance = new TranslationFlow({ provider: selected.provider, targetLanguage: language, routeKey, maxTextChars,
      autoRetry: settings.autoRetry, translate, cache: environment.cache,
      publish: value => { setState({ ...value, scope }); }
    });
    flow.current = instance;
    instance.update(latest.current.text, latest.current.running);
    return () => {
      if (timer.current !== undefined) { clearTimeout(timer.current); timer.current = undefined; }
      instance.dispose();
      if (flow.current === instance) { flow.current = undefined; }
    };
  }, [scope, translate, environment, selected.provider, language, routeKey, maxTextChars, settings.autoRetry, settings.ready]);
  useEffect(() => {
    if (!flow.current) { return; }
    const flush = (): void => { timer.current = undefined; flow.current?.update(latest.current.text, latest.current.running); };
    if (!running) {
      if (timer.current !== undefined) { clearTimeout(timer.current); }
      flush();
    } else if (timer.current === undefined) { timer.current = setTimeout(flush, 80); }
  }, [text, running, scope]);
  const labels = useMemo(() => ({ code: { copyLabel: t('copy'), copiedLabel: t('copied'),
    toolbarLabels: { codeLabel: t('codeTitle'), wrapLabel: t('wrap'), unwrapLabel: t('unwrap') } }, footnotes: t('footnotes') }), [t]);
  const current = state.scope === scope && text.startsWith(state.source);
  const displayed = current ? state.text + text.slice(state.source.length) : text;
  const failed = current ? state.failed : 0;
  const pending = current && state.pending;
  const chinese = locale.startsWith('zh');
  const status = settings.error ? (chinese ? '翻译配置读取失败' : 'Unable to read translation preferences')
    : failed ? (chinese ? `${failed} 个片段保留原文` : `${failed} fragments kept in their original language`) : '';
  return <div data-cot-translation="true" data-markdown-translation="true"
    data-translation-state={settings.error || failed ? 'failed' : pending ? 'pending' : 'ready'}
    data-translation-view={original ? 'original' : 'translated'}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
      <GhostButton onClick={() => { setOriginal(value => !value); }}>{t(original ? 'translation' : 'original')}</GhostButton>
      {pending && <span role="status" style={{ opacity: 0.65, fontSize: 12 }}>{t('translating')}</span>}
      {status && <><span role="status" style={{ opacity: 0.7, fontSize: 12 }}>{status}</span>
        <GhostButton onClick={() => { if (settings.error) { environment.refresh(); } else { flow.current?.retry(); } }}>{t('retry')}</GhostButton></>}
    </div>
    {props.renderFactorySlot('conversation.chat.reasoning.content', { text: original ? text : displayed, running, labels })}
  </div>;
}
