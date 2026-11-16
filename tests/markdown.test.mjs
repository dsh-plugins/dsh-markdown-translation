import assert from 'node:assert/strict';
import test from 'node:test';
import { MarkdownDocument } from '../lib/markdown.js';
import { prepareTranslation, restoreTranslation, FormatError } from '../lib/protocol.js';

async function roundTrip(source, limit = 4000) {
  const document = new MarkdownDocument();
  const segments = document.update(source, false, limit);
  let result = '', cursor = 0;
  for (const segment of segments) {
    const request = await prepareTranslation(segment, 'example', 0);
    assert.ok(request.text.length <= limit);
    result += source.slice(cursor, segment.start) + restoreTranslation(request, request.text);
    cursor = segment.end;
  }
  return result + source.slice(cursor);
}

test('代码、列表、引用、链接、公式、HTML、表格和换行原样往返', async () => {
  for (const source of [
    'Call `canSettle(day)` when `completed != null`.\n',
    '# Heading\n\n- **Bold and *nested*** with [a link](https://example.com/a?q=1 "title").\n  - child\n',
    '> First line\r\n> Second **line**.\r\n',
    '| Name | Value |\n| :--- | ---: |\n| Foo | `bar` |\n',
    'Before.\n\n```js\nconst foo = 1;\n\nconsole.log(foo);\n```\n\nAfter.',
    'Keep $x + y$ and \\(foo + bar\\).\n\n$$\nx^2\n$$\n',
    'Keep \\(🙂+x\\) and **bold** with `foo`.\n',
    '<div>Keep this block.</div>\n\nRead [a reference][foo].\n\n[foo]: https://example.com\n',
    'An ![image](foo.png) and escaped \\*stars\\* &amp; entities.\n',
    'Literal ⟦D1_example_0_B⟧ must survive. 中文🙂e\u0301。\n',
    'Text  \nwith a hard break.\n'
  ]) {
    assert.equal(await roundTrip(source), source);
  }
});

test('长句按请求大小切分，跨片段强调和 Unicode 保持完整', async () => {
  const source = '**' + 'A🙂e\u0301 word '.repeat(300) + '** done.';
  assert.equal(await roundTrip(source, 650), source);
});

test('流式输入保留未闭合的行内语法，稳定短句提前进入队列', () => {
  const document = new MarkdownDocument();
  const first = document.update('First sentence. Next `unfinished.', true, 4000);
  assert.ok(first.some(segment => segment.source.includes('First sentence.')));
  assert.ok(first.every(segment => !segment.source.includes('unfinished')));
  const next = document.update('First sentence. Next `unfinished.code` is ready. ', true, 4000);
  assert.ok(next.some(segment => segment.source.includes('unfinished.code')));
  for (const tail of ['', '`f', '`foo`', '[doc', '[docs](https://', '$x', '**bold']) {
    assert.equal(document.update('First. ' + tail, true, 4000)[0]?.source, 'First.');
  }
});

test('追加代码块、表格分隔行及引用定义后采用新的语法结构', async () => {
  const document = new MarkdownDocument();
  document.update('Name | Value\n', true, 4000);
  const source = 'Name | Value\n--- | ---\nFoo | `bar`\n';
  assert.ok(document.update(source, false, 4000).every(s => !s.source.includes('--- | ---')));
  const fenced = '```js\nCall foo.\n\nStill code.\n';
  assert.equal(new MarkdownDocument().update(fenced, true, 4000).length, 0);
  assert.equal(await roundTrip('[foo][id]\n\n[id]: https://example.com'), '[foo][id]\n\n[id]: https://example.com');
});

test('行首公式不影响正文块识别，末尾新增引用定义会更新前文', () => {
  for (const source of ['\\(🙂x\\) is important.', '> \\(x\\) is important.', '- \\(x\\) is important.']) {
    const segments = new MarkdownDocument().update(source, false, 4000);
    assert.ok(segments.some(segment => segment.pieces.some(piece => piece.kind === 'text' && piece.raw.includes('important'))));
  }
  const document = new MarkdownDocument();
  const source = '[Read docs][doc].\n\nSecond paragraph.\n\nThird paragraph.\n\n';
  document.update(source, true, 4000);
  const updated = document.update(source + '[doc]: https://example.com\n', true, 4000);
  assert.ok(updated[0].pieces.some(piece => piece.kind === 'mark' && piece.role === 'open'));
  for (const prefix of ['> ', '- ']) {
    const nested = new MarkdownDocument();
    const source = prefix + '[id]: https://example.com\n\nOne.\n\nTwo.\n\n';
    nested.update(source, true, 4000);
    const segments = nested.update(source + 'Read [link][id]. ', true, 4000);
    assert.ok(segments.at(-1).pieces.some(piece => piece.kind === 'mark' && piece.role === 'open'));
  }
});

test('缺失、重复、未知、错配和改变嵌套关系的标记都拒绝', async () => {
  const [segment] = new MarkdownDocument().update('Check **the value** with `foo` and [the docs](https://example.com).', false, 4000);
  const request = await prepareTranslation(segment, 'example', 0);
  const tokens = request.text.match(/⟦[^⟧]+⟧/gu);
  assert.throws(() => restoreTranslation(request, request.text.replace(tokens[1], '')), FormatError);
  assert.throws(() => restoreTranslation(request, request.text + tokens[1]), FormatError);
  assert.throws(() => restoreTranslation(request, request.text.replace(tokens[1], '⟦D1_unknown⟧')), FormatError);
  const swapped = request.text.replace(tokens[1], 'SWAP').replace(tokens[2], tokens[1]).replace('SWAP', tokens[2]);
  assert.throws(() => restoreTranslation(request, swapped), FormatError);
  const nested = request.text.replace(tokens[4], '').replace(tokens[1], tokens[4] + tokens[1]);
  assert.throws(() => restoreTranslation(request, nested), FormatError);
});

test('允许同级代码单元调整次序，但保持原始代码内容', async () => {
  const [segment] = new MarkdownDocument().update('Call `foo` before `bar`.', false, 4000);
  const request = await prepareTranslation(segment, 'example', 0);
  const tokens = request.text.match(/⟦[^⟧]+⟧/gu);
  const output = `${tokens[0]}先调用${tokens[2]}，再调用${tokens[1]}。${tokens[3]}`;
  assert.equal(restoreTranslation(request, output), '先调用`bar`，再调用`foo`。');
});

test('实际译文保留引用与列表硬换行之间的源码前缀', async () => {
  for (const source of ['> First  \n> Second.', '- First  \n  Second.', '> **First  \n> Second**.']) {
    const segments = new MarkdownDocument().update(source, false, 4000);
    let result = '', cursor = 0;
    for (const segment of segments) {
      const request = await prepareTranslation(segment, 'example', 0);
      result += source.slice(cursor, segment.start) + restoreTranslation(request, request.text.replaceAll('First', '首句').replaceAll('Second', '次句'));
      cursor = segment.end;
    }
    result += source.slice(cursor);
    assert.equal(result, source.replaceAll('First', '首句').replaceAll('Second', '次句').replaceAll('.', '\\.'));
  }
});

test('HTML 成对标签及内部代码整体保护', async () => {
  const source = 'Read <em>`foo`</em> and `bar`.';
  const [segment] = new MarkdownDocument().update(source, false, 4000);
  const request = await prepareTranslation(segment, 'example', 0);
  assert.equal(segment.pieces.filter(piece => piece.kind === 'mark' && piece.raw.includes('foo'))[0].raw, '<em>`foo`</em>');
  assert.equal(restoreTranslation(request, request.text.replace('Read', '阅读')), '阅读 <em>`foo`</em> and `bar`\\.');
});
