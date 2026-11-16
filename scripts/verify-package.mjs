/** 通过真实 DSH 安装命令把构建包加入新 profile，并验证其入口。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
assert(process.argv[2], '用法：node scripts/verify-package.mjs <已安装 DSH 的 package.json> [安装包路径]');
const ownPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const requireRuntime = createRequire(resolve(process.argv[2]));
const dshRoot = dirname(requireRuntime.resolve('@deepseek-ai/dsh/package.json'));
const tarball = resolve(process.argv[3] ?? join(root, `dsh-plugin-dsh-markdown-translation-${ownPackage.version}.tgz`));
const home = join(root, '.cache', `package-install-${Date.now()}`);
await mkdir(home, { recursive: true });
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_UPDATE_NOTIFIER: '1' };
for (const spec of [`@dsh-plugin/dsh-loader@${ownPackage.devDependencies['@dsh-plugin/dsh-loader']}`, tarball]) {
  const child = spawn(process.execPath, [join(dshRoot, 'lib/bin.js'), 'plugin', '--profile', 'web', 'add', spec], { cwd: root, env, windowsHide: true });
  let log = '';
  child.stdout.on('data', value => { log += value; });
  child.stderr.on('data', value => { log += value; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  await writeFile(join(home, spec === tarball ? 'plugin-install.log' : 'loader-install.log'), log);
  assert.equal(code, 0, log.slice(-3000));
  console.log('已安装', spec === tarball ? '本地安装包' : spec);
}
const profile = join(home, 'profiles/web');
const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
assert(manifest.dsh.profile.bundles.includes('@dsh-plugin/dsh-markdown-translation'));
const installed = join(profile, 'node_modules/@dsh-plugin/dsh-markdown-translation');
const entry = await import(pathToFileURL(join(installed, 'lib/index.js')).href);
assert.equal(typeof entry.apply, 'function');
const client = await readFile(join(installed, 'lib/client.js'), 'utf8');
assert.match(client, /window\.__ModuleLoader__\.load/u);
const report = { home, installed, tarball, checks: ['DSH CLI 安装 loader', 'DSH CLI 安装 tgz', 'Bundle 自动登记', '宿主入口加载', '客户端闭包产物'] };
await writeFile(join(root, '.cache/package-verification.json'), JSON.stringify(report, null, 2));
console.log('PASS 安装包', installed);
