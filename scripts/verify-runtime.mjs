/** 在独立 DSH_HOME 中运行真实宿主与无头浏览器，所有模型请求使用本机适配器。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile, realpath, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = process.argv[2];
assert(runtime, '用法：node scripts/verify-runtime.mjs <已安装 DSH 的 package.json>');
const requireRuntime = createRequire(resolve(runtime));
const inputPackage = JSON.parse(await readFile(resolve(runtime), 'utf8'));
const dshRoot = dirname(inputPackage.name === '@deepseek-ai/dsh' ? await realpath(resolve(runtime)) : requireRuntime.resolve('@deepseek-ai/dsh/package.json'));
const dshRequire = createRequire(join(dshRoot, 'package.json'));
const version = dshRequire('./package.json').version;
const baseline = process.argv.includes('--baseline');
const officialOnly = process.argv.includes('--official-only');
const home = join(resolve(process.env.DSH_TEST_ROOT ?? join(root, '.cache')), `runtime-${version}-${Date.now()}`);
const profile = join(home, 'profiles/web');
const workspace = join(home, 'workspace');
await mkdir(profile, { recursive: true });
await mkdir(workspace, { recursive: true });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const requests = [];
const example = 'Call `canSettle(day)` when `completed != null`. Keep **the value** and [the docs](https://example.com).\n\n- First item.\n- Second item.\n';
const upstream = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) { body += chunk; }
  const data = JSON.parse(body || '{}');
  const content = data.messages?.filter(item => item.role === 'user').at(-1)?.content;
  const text = typeof content === 'string' ? content : content?.map(item => item.text ?? '').join('') ?? '';
  const translating = text.includes('⟦D1_');
  requests.push({ path: req.url, model: data.model, translating, text, time: Date.now() });
  const translated = text.replaceAll('Call', '调用').replaceAll('when', '当').replaceAll('Keep', '保留').replaceAll('the value', '数值').replaceAll('the docs', '文档').replaceAll('First item', '第一项').replaceAll('Second item', '第二项');
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (req.url.includes('chat/completions')) {
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'example', object: 'chat.completion.chunk', model: data.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ role: 'assistant', content: '' });
    for (const piece of translated.match(/.{1,7}/gs) ?? []) { send({ content: piece }); }
    send({}, 'stop'); res.end('data: [DONE]\n\n');
    return;
  }
  const send = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  send('message_start', { message: { id: 'example', type: 'message', role: 'assistant', content: [], model: data.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  let index = 0;
  if (!translating) {
    send('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } });
    let sent = 0, waited = false;
    for (const piece of example.match(/.{1,12}/gs) ?? []) {
      send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: piece } });
      sent += piece.length;
      // 用完整短句后的停顿检验增量提交，避免宿主启动负载让固定时长的流式样例提前结束。
      if (!officialOnly && !waited && sent > example.indexOf('.') + 1) {
        waited = true;
        for (let attempt = 0; attempt < 400 && !requests.some(item => item.translating); attempt++) { await delay(50); }
      }
      await delay(500);
    }
    send('content_block_stop', { index }); index++;
  }
  send('content_block_start', { index, content_block: { type: 'text', text: '' } });
  for (const piece of (translating ? translated : '示例回答完成。').match(/.{1,7}/gs) ?? []) {
    send('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
  }
  send('content_block_stop', { index });
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
  send('message_stop', {}); res.end();
  if (!translating) { report.generationEnded = Date.now(); }
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const modelUrl = `http://127.0.0.1:${upstream.address().port}`;
async function link(target, path) {
  await mkdir(dirname(path), { recursive: true });
  await symlink(await realpath(target), path, process.platform === 'win32' ? 'junction' : 'dir');
}
const own = '@dsh-plugin/dsh-markdown-translation';
const official = '@deepseek-ai/dsh-experimental-cot-translation-bundle';
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', official,
  ...(baseline ? [] : ['@dsh-plugin/dsh-loader', ...(officialOnly ? [] : [own])])];
await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'markdown-translation-verification', private: true, dsh: { profile: { bundles, patchReload: 'startup' } } }, null, 2));
await link(dshRoot, join(profile, 'node_modules/@deepseek-ai/dsh'));
for (const name of bundles.filter(name => name.startsWith('@deepseek-ai/'))) { await link(dirname(dshRequire.resolve(name + '/package.json')), join(profile, 'node_modules', name)); }
await link(process.env.DSH_TEST_LOADER ?? join(root, 'node_modules/@dsh-plugin/dsh-loader'), join(profile, 'node_modules/@dsh-plugin/dsh-loader'));
await link(process.env.DSH_TEST_PLUGIN ?? root, join(profile, 'node_modules', own));
await link(resolve(root, '../dsh-auxiliary'), join(profile, 'node_modules/@dsh-plugin/dsh-auxiliary'));
await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
  { id: 'llm-deepseek', config: { baseURL: modelUrl, apiKeyEnv: 'DSH_MARKDOWN_TEST_KEY' } },
  { id: 'llm-pi-ai', config: { providers: { example: { api: 'openai-completions', baseURL: modelUrl + '/v1', apiKeyEnv: 'DSH_MARKDOWN_TEST_KEY', models: [{ id: 'example-a' }, { id: 'example-b' }] } } } },
  { id: 'cot-translation', config: { provider: 'deepseek-official', targetLanguage: 'zh' } },
  { id: 'session-title-llm', disabled: true }
], null, 2));
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_UPDATE_NOTIFIER: '1', DSH_MARKDOWN_TEST_KEY: 'example-test-key' };
const child = spawn(process.execPath, [join(dshRoot, 'lib/bin.js'), '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: root, env, windowsHide: true });
let logs = '', url, browser, page;
const errors = [];
child.stdout.on('data', chunk => { logs += chunk; url ??= /dsh web: (http:\/\/[^\s]+)/u.exec(logs)?.[1]; });
child.stderr.on('data', chunk => { logs += chunk; });
const report = { version, home, baseline, officialOnly, checks: [], bundleChanges: [] };
try {
  for (let i = 0; i < 1200 && !url && child.exitCode === null; i++) { await delay(100); }
  assert(url, 'DSH 未启动，参见 host.log');
  console.log('宿主已启动', version, home);
  const executablePath = process.env.DSH_TEST_BROWSER ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  browser = await chromium.launch({ executablePath, headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', error => { errors.push(error.message); });
  page.on('console', message => { if (message.type() === 'error') { errors.push(message.text()); } });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  await page.evaluate(() => {
    window.__dshMarkdownVerification__ = [];
    let previous = '';
    const observer = new MutationObserver(() => {
      const element = document.querySelector('[data-markdown-translation]');
      if (!element || element.textContent === previous) { return; }
      previous = element.textContent;
      window.__dshMarkdownVerification__.push({ time: Date.now(), text: previous, state: element.getAttribute('data-translation-state') });
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const introduction = page.getByRole('button', { name: '继续', exact: true });
  if (await introduction.count()) { await introduction.click(); }
  const rpc = async (method, args) => await page.evaluate(async ({ method, args }) => {
    // 宿主插件管理器允许等待 profile 写锁 120 秒，另留出热重载时间。
    const timeout = method.startsWith('pluginManager/') ? 180000 : 30000;
    const response = await fetch('/api/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }), signal: AbortSignal.timeout(timeout) });
    const body = await response.json();
    if (!body.result?.ok) { throw new Error(method + ': ' + JSON.stringify(body)); }
    return body.result.value;
  }, { method, args });
  const setBundle = async (name, enabled) => {
    console.log(enabled ? '启用' : '停用', name);
    const result = await rpc('pluginManager/setBundleEnabled', { name, enabled });
    report.bundleChanges.push({ name, enabled, result });
    assert.notEqual(result.application, 'failed', JSON.stringify(result));
  };
  const { workspace: created } = await rpc('workspace/create', { request: { path: workspace } });
  const session = await rpc('session/create', { request: { workspaceId: created.workspaceId } });
  report.sessionId = session.sessionId;
  if (baseline) {
    report.checks.push('原生环境创建会话');
    console.log('PASS baseline', version, home);
  } else {
    await rpc('session/selectModel', { request: { sessionId: session.sessionId, provider: 'deepseek-official', model: 'deepseek-flash' } });
    await page.evaluate(id => window.__dshLoader__.services.get('uiWorkspace').openSession(id), session.sessionId);
    await Promise.all([
      rpc('session/prompt', { request: { sessionId: session.sessionId, requestId: crypto.randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'example' }] } }),
      (async () => {
        const title = page.getByText('思考', { exact: true }).first();
        await title.waitFor({ state: 'visible', timeout: 20000 });
        await title.click({ force: true });
        report.openedAt = Date.now();
      })()
    ]);
    if (officialOnly) {
      await page.waitForSelector('[data-cot-translation="true"]', { timeout: 15000 });
      report.checks.push('原生官方思考翻译组件出现');
      await setBundle(official, false);
      await page.waitForFunction(() => !document.querySelector('[data-cot-translation]'));
      await setBundle(official, true);
      await page.waitForSelector('[data-cot-translation="true"]', { timeout: 20000 });
      report.checks.push('未加载增强插件时官方组件撤销与恢复');
      console.log('PASS official-only', version, home);
    } else {
      await page.waitForSelector('[data-markdown-translation="true"]', { timeout: 15000 });
      const ready = async () => {
        await page.waitForFunction(() => {
          const element = document.querySelector('[data-markdown-translation="true"]');
          return element?.getAttribute('data-translation-state') === 'ready' && element.textContent.includes('第二项');
        }, null, { timeout: 20000 });
      };
      await ready();
      const enhanced = page.locator('[data-markdown-translation="true"]');
      assert.deepEqual(await enhanced.locator('code').allTextContents(), ['canSettle(day)', 'completed != null']);
      assert.equal(await enhanced.locator('strong').innerText(), '数值');
      assert.equal(await enhanced.locator('a').getAttribute('href'), 'https://example.com');
      assert.equal(await enhanced.locator('li').count(), 2);
      for (let attempt = 0; attempt < 100 && !report.generationEnded; attempt++) { await delay(50); }
      assert(requests.find(item => item.translating).time < report.generationEnded, '译文应在思考生成结束前增量出现');
      const frames = await page.evaluate(() => window.__dshMarkdownVerification__);
      assert(frames.some(frame => frame.text.includes('调用') && frame.time < report.generationEnded), '译文 DOM 应在思考生成结束前更新');
      const initialRequests = requests.filter(item => item.translating);
      assert.equal(new Set(initialRequests.map(item => item.text)).size, initialRequests.length);
      report.checks.push('官方模型路径、代码/加粗/链接/列表、生成期间增量显示且没有重复请求');
      await mkdir(join(root, 'docs'), { recursive: true });
      if (version === '0.2.2-rc.3') { await enhanced.screenshot({ path: join(root, 'docs/translation.png') }); }
      const count = requests.length;
      await page.getByText('思考', { exact: true }).first().click();
      await page.getByText('思考', { exact: true }).first().click();
      await ready(); assert.equal(requests.length, count);
      report.checks.push('折叠重开复用已校验译文');
      await setBundle('@dsh-plugin/dsh-auxiliary', true);
      const updateAuxiliary = async model => await page.evaluate(async model => {
        const list = await (await fetch('/api/dshloader/config')).json();
        const view = list.value.find(item => item.template.id === 'dsh-auxiliary');
        if (!view) { throw new Error('辅助模型配置未加载'); }
        const response = await fetch('/api/dshloader/config/dsh-auxiliary', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: view.revision, value: { ...view.value, translation: { enabled: true, selection: { provider: 'example', model } } } }) });
        if (!response.ok) { throw new Error('辅助模型配置写入失败：' + response.status); }
      }, model);
      for (const model of ['example-a', 'example-b']) {
        await updateAuxiliary(model);
        for (let attempt = 0; attempt < 200 && !requests.some(item => item.model === model && item.translating); attempt++) { await delay(50); }
        await ready();
        assert(requests.some(item => item.model === model && item.translating), '辅助路由没有调用 ' + model);
      }
      report.checks.push('dsh-auxiliary 模型选择与实时切换');
      await setBundle(own, false);
      await page.waitForFunction(() => !document.querySelector('[data-markdown-translation]') && document.querySelector('[data-cot-translation]'));
      await setBundle(own, true); await ready();
      report.checks.push('插件关闭恢复官方组件、重新启用热加载');
      await setBundle(official, false);
      await page.waitForFunction(() => !document.querySelector('[data-cot-translation]'));
      await setBundle(official, true); await ready();
      report.checks.push('官方翻译撤销与重新注册');
      await page.reload();
      await page.waitForFunction(() => window.__dshLoader__?.services.get('uiWorkspace'));
      await page.getByText('example', { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 });
      await page.evaluate(id => window.__dshLoader__.services.get('uiWorkspace').openSession(id), session.sessionId);
      const reasoning = page.getByText('思考', { exact: true }).first();
      if (!await reasoning.isVisible()) {
        const analysis = page.getByText('已完成分析', { exact: true }).first();
        if (!await analysis.isVisible()) { await page.getByText(/^已完成，用时/u).first().click(); }
        await analysis.click();
      }
      if (!await enhanced.isVisible()) { await reasoning.click(); }
      await ready(); report.checks.push('页面刷新');
      assert.equal(errors.length, 0, errors.join('\n'));
      await writeFile(join(home, 'browser.json'), JSON.stringify({ url: page.url(), text: await page.locator('body').innerText(), links: await page.locator('a').evaluateAll(elements => elements.map(element => ({ text: element.textContent, href: element.getAttribute('href') }))), errors }, null, 2));
      report.checks.push('真实宿主启动、会话创建和测试模型请求');
      console.log('PASS', version, report.checks, home);
    }
  }
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  if (page) {
    await writeFile(join(home, 'browser.json'), JSON.stringify({ url: page.url(), text: await page.locator('body').innerText(), errors, frames: await page.evaluate(() => window.__dshMarkdownVerification__),
      slots: await page.evaluate(() => window.__dshLoader__?.services.get('slots')?.entries('conversation.chat.reasoning.body').map(entry => ({ ...entry, component: typeof entry.component, inject: typeof entry.inject }))) }, null, 2));
  }
  await browser?.close(); child.kill(); upstream.closeAllConnections(); upstream.close();
  await writeFile(join(home, 'host.log'), logs.replace(/([?&]token=)[^\s&]+/gu, '$1[redacted]'));
  await writeFile(join(home, 'requests.json'), JSON.stringify(requests, null, 2));
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2));
}
