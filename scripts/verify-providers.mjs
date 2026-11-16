/** 只向公开翻译服务发送固定示例，验证真实响应中的格式恢复。 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { TranslationFlow } from '../lib/translation.js';
import { structuralShape } from '../lib/markdown.js';

const source = 'Call `foo(day)` only when `bar != null`. Keep **the value** and [the docs](https://example.com) available.\n\n| Name | Value |\n| --- | --- |\n| Example | `foo` |';
const results = [];
for (const provider of ['bing', 'google']) {
  let state, calls = 0;
  const instance = new TranslationFlow({ provider, targetLanguage: 'zh', routeKey: 'provider-verification', maxTextChars: 4000, autoRetry: true,
    publish(value) { state = value; },
    async translate(request, signal) {
      calls++;
      const combined = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      if (provider === 'bing') {
        const response = await fetch('https://edge.microsoft.com/translate/translatetext?from=en&to=zh-Hans&isEnterpriseClient=false', {
          method: 'POST', signal: combined, headers: { 'content-type': 'application/json' }, body: JSON.stringify([request.text])
        });
        assert(response.ok, `Bing HTTP ${response.status}`);
        return (await response.json())[0].translations[0].text;
      }
      const response = await fetch('https://translate.googleapis.com/translate_a/single', {
        method: 'POST', signal: combined, body: new URLSearchParams({ client: 'gtx', sl: 'en', tl: 'zh-CN', dt: 't', q: request.text })
      });
      assert(response.ok, `Google HTTP ${response.status}`);
      return (await response.json())[0].map(item => item[0]).join('');
    }
  });
  try {
    instance.update(source, false);
    for (let attempt = 0; attempt < 700 && state.pending; attempt++) { await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.equal(state.pending, false); assert.equal(state.failed, 0);
    assert.equal(structuralShape(state.text), structuralShape(source));
    assert.match(state.text, /[\u4e00-\u9fff]/u);
    results.push({ provider, calls, source, translated: state.text, checkedAt: new Date().toISOString() });
    console.log(`PASS ${provider}: ${calls} 次请求，中文译文及 Markdown 结构通过`);
  } finally { instance.dispose(); }
}
await mkdir('.cache', { recursive: true });
await writeFile('.cache/providers.json', JSON.stringify(results, null, 2));
