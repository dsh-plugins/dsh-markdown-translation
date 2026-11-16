/** 将浏览器内打包的生产依赖许可证随安装包分发。 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const pending = Object.keys(manifest.dependencies);
const visited = new Set();
const notices = ['客户端打包依赖的版权与许可证。以下第三方许可证保持原文。'];
while (pending.length) {
  const name = pending.shift();
  if (visited.has(name)) { continue; }
  visited.add(name);
  const directory = resolve('node_modules', name);
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  pending.push(...Object.keys(pkg.dependencies ?? {}));
  const files = (await readdir(directory)).filter(file => /^(?:license|copying)(?:\.|$)/iu.test(file));
  if (!files.length) { throw new Error('依赖缺少许可证文件：' + name); }
  notices.push(`\n${name}@${pkg.version}\n${'='.repeat(72)}\n` + (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('\n'));
}
await writeFile('THIRD_PARTY_NOTICES.txt', notices.join('\n').trimEnd() + '\n');
console.log(`已收录 ${visited.size} 个依赖的许可证`);
