import assert from 'node:assert/strict';
import test from 'node:test';
import { TranslationFlow } from '../lib/translation.js';
import { structuralShape } from '../lib/markdown.js';

const settle = async (done) => {
  for (let i = 0; i < 300; i++) {
    if (done()) { return; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('翻译状态机未结束');
};
function flow(translate, extra = {}) {
  const states = [];
  const instance = new TranslationFlow({ provider: 'bing', targetLanguage: 'zh', routeKey: 'foo', maxTextChars: 4000, autoRetry: true,
    translate, publish: state => states.push(state), ...extra });
  return { instance, states, ready: () => states.at(-1)?.pending === false };
}

test('流式追加只翻译新片段，同一展开区串行并合并可发送短句', async () => {
  const calls = []; let active = 0;
  const { instance, ready, states } = flow(async request => {
    assert.equal(active++, 0); calls.push(request.text);
    await new Promise(resolve => setTimeout(resolve, 2)); active--; return request.text;
  });
  instance.update('First sentence. ', true); await settle(ready);
  instance.update('First sentence. Second sentence. Third sentence. ', true); await settle(ready);
  assert.equal(calls.length, 2);
  assert.equal(calls.filter(text => text.includes('First sentence')).length, 1);
  assert.equal(states.at(-1).text, 'First sentence. Second sentence. Third sentence. ');
  instance.dispose();
});

test('格式错误只自动重试一次，失败原文保留，手动重试避开旧缓存', async () => {
  const calls = [];
  const { instance, ready, states } = flow(async request => { calls.push(request.text); return calls.length <= 2 ? 'broken' : request.text; });
  instance.update('Call `foo` now.', false); await settle(ready);
  assert.equal(calls.length, 2); assert.notEqual(calls[0], calls[1]);
  assert.equal(states.at(-1).failed, 1); assert.equal(states.at(-1).text, 'Call `foo` now.');
  instance.retry(); await settle(ready);
  assert.equal(calls.length, 3); assert.notEqual(calls[1], calls[2]); assert.equal(states.at(-1).failed, 0);
  instance.dispose();
});

test('网络失败不触发格式重试', async () => {
  let count = 0;
  const { instance, ready, states } = flow(async () => { count++; throw new Error('offline'); });
  instance.update('Example.', false); await settle(ready);
  assert.equal(count, 1); assert.equal(states.at(-1).failed, 1); instance.dispose();
});

test('重复短句共用一次翻译，批量标记不重复', async () => {
  const calls = [];
  const { instance, ready, states } = flow(async request => { calls.push(request.text); return request.text.replaceAll('Example', '示例'); });
  instance.update('Example.\n\nExample.\n\nExample.', false); await settle(ready);
  assert.equal(calls.length, 1);
  assert.equal(states.at(-1).failed, 0);
  assert.equal(states.at(-1).text, '示例\\.\n\n示例\\.\n\n示例\\.');
  instance.dispose();
});

test('重复片段格式失败也只自动重试一次，关闭自动重试后只请求一次', async () => {
  for (const autoRetry of [true, false]) {
    let calls = 0;
    const { instance, ready, states } = flow(async () => { calls++; return 'broken'; }, { autoRetry });
    instance.update('Example.\n\nExample.\n\nExample.', false); await settle(ready);
    assert.equal(calls, autoRetry ? 2 : 1); assert.equal(states.at(-1).failed, 3);
    instance.dispose();
  }
});

test('超出共享缓存容量的当前文档不会重复调度或丢失译文', async () => {
  const cache = new Map(); let count = 0;
  const { instance, ready, states } = flow(async request => { count++; return request.text.replaceAll('Example', '示例'); }, { cache, maxTextChars: 650 });
  const source = Array.from({ length: 270 }, (_, index) => `Example ${index}.`).join('\n\n');
  instance.update(source, false); await settle(ready);
  assert.equal(states.at(-1).failed, 0); assert.equal(states.at(-1).text.match(/示例/gu).length, 270);
  assert.equal(cache.size, 256); assert.ok(count < 100); instance.dispose();
});

test('原文改写取消旧任务，忽略晚到的响应', async () => {
  let release;
  const calls = [];
  const { instance, ready, states } = flow(async (request, signal) => {
    calls.push({ request, signal });
    if (calls.length === 1) { return await new Promise(resolve => { release = () => resolve(request.text.replace('First', 'Old')); }); }
    return request.text;
  });
  instance.update('First sentence.', false); await settle(() => Boolean(release));
  instance.update('Replacement sentence.', false);
  assert.equal(calls[0].signal.aborted, true); await settle(ready);
  assert.equal(calls.length, 2); release(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(states.at(-1).text, 'Replacement sentence.'); instance.dispose();
});

test('不同模型路由不能复用本地译文，关闭后不再发布结果', async () => {
  const cache = new Map(); let calls = 0;
  for (const routeKey of ['foo', 'foo', 'bar']) {
    const { instance, ready } = flow(async request => { calls++; return request.text; }, { cache, routeKey });
    instance.update('Example.', false); await settle(ready); instance.dispose();
  }
  assert.equal(calls, 2);
  let release;
  const { instance, states } = flow(async request => await new Promise(resolve => { release = () => resolve(request.text); }));
  instance.update('Example.', false); await settle(() => Boolean(release));
  instance.dispose(); const count = states.length; release(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(states.length, count);
});

test('单片段合法但拼接会合并代码时，重试后保留相关原文', async () => {
  const source = 'A'.repeat(100) + '`foo`' + 'B'.repeat(40) + '`bar`' + 'C'.repeat(100);
  let calls = 0;
  const { instance, ready, states } = flow(async request => {
    calls++;
    return request.text.split(/(⟦[^⟧]*⟧)/gu).map(part => part.startsWith('⟦') ? part : part.replace(/A+|C+/gu, '译文').replace(/B+/gu, '')).join('');
  }, { maxTextChars: 350 });
  instance.update(source, false); await settle(ready);
  assert.ok(calls >= 3); assert.ok(states.at(-1).failed > 0);
  assert.equal(structuralShape(states.at(-1).text), structuralShape(source));
  instance.dispose();
});

test('改写删除片段间空格时重新校验缓存组合', async () => {
  const left = 'A'.repeat(100) + '`foo`' + 'B'.repeat(40), right = '`bar`' + 'C'.repeat(100);
  const { instance, ready, states } = flow(async request => request.text.split(/(⟦[^⟧]*⟧)/gu)
    .map(part => part.startsWith('⟦') ? part : part.replace(/A+|C+/gu, '译文').replace(/B+/gu, '')).join(''), { maxTextChars: 350 });
  instance.update(left + ' ' + right, false); await settle(ready);
  assert.equal(states.at(-1).failed, 0);
  instance.update(left + right, false); await settle(ready);
  for (const state of states) { assert.equal(structuralShape(state.text), structuralShape(state.source)); }
  assert.ok(states.at(-1).failed > 0); instance.dispose();
});

test('逐字符及任意输入分片保持结构，生成结束后完成全文复核', async () => {
  const source = 'First sentence. Keep **nested *words*** with `foo🙂` and [docs](https://example.com).\n\n> First  \n> Next.\n\n| Name | Value |\n| --- | --- |\n| First | `bar` |\n\nRead [docs][id].\n\n[id]: https://example.com\n';
  for (const step of [1, 7, 19]) {
    const { instance, ready, states } = flow(async request => request.text.replaceAll('First', '第一'));
    for (let end = 1; end <= source.length; end += step) {
      instance.update(source.slice(0, end), true);
      await new Promise(resolve => setImmediate(resolve));
    }
    instance.update(source, false); await settle(ready);
    for (const state of states) { assert.equal(structuralShape(state.text), structuralShape(state.source)); }
    assert.equal(states.at(-1).failed, 0); assert.match(states.at(-1).text, /第一/u);
    instance.dispose();
  }
});
