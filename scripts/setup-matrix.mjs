/** 为每个 DSH 版本分别固定全部宿主 peer，避免预览版互相解析到错误版本。 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
const versions = process.argv.slice(2);
if (!versions.length || versions.some(version => !/^0\.2\.2-(?:alpha|rc)\.\d+$/u.test(version))) { throw new Error('需要明确的 0.2.2 预览版本'); }
const installed = process.env.DSH_TEST_RUNTIME;
const binaryOverrides = {};
if (installed) {
  const runtime = createRequire(resolve(installed));
  const dsh = createRequire(runtime.resolve('@deepseek-ai/dsh/package.json'));
  const office = createRequire(dsh.resolve('@deepseek-ai/dsh-skill-office/package.json'));
  const kit = createRequire(office.resolve('@deepseek-ai/libreoffice-kit/package.json'));
  for (const name of ['@deepseek-ai/libreoffice-kit-win32-x64', '@deepseek-ai/libreoffice-kit-wasm']) {
    binaryOverrides[name] = 'link:' + dirname(kit.resolve(name + '/package.json')).replaceAll('\\', '/');
  }
}
for (const version of versions) {
  const directory = join(root, '.cache/versions', version);
  await mkdir(directory, { recursive: true });
  const pending = ['@deepseek-ai/dsh'], visited = new Set(), dependencies = {};
  while (pending.length) {
    const names = [...new Set(pending.splice(0, 10))].filter(name => !visited.has(name));
    await Promise.all(names.map(async name => {
      visited.add(name);
      const response = await fetch(`https://registry.npmjs.org/${name}/${version}`);
      if (!response.ok) { throw new Error(`${name}@${version}: HTTP ${response.status}`); }
      const pkg = await response.json();
      dependencies[name] = version;
      for (const [dependency, range] of Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies })) {
        if (dependency.startsWith('@deepseek-ai/dsh')) {
          if (!visited.has(dependency)) { pending.push(dependency); }
        } else if (dependency.startsWith('@deepseek-ai/cordis')) { dependencies[dependency] = range; }
      }
    }));
  }
  console.log(`${version}：固定 ${Object.keys(dependencies).length} 个宿主包与 peer`);
  await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, dependencies }, null, 2));
  await writeFile(join(directory, 'pnpm-workspace.yaml'), JSON.stringify({ autoInstallPeers: true, overrides: binaryOverrides }, null, 2));
  const child = spawn('pnpm', ['install', '--ignore-scripts', '--reporter=append-only'], { cwd: directory, shell: process.platform === 'win32', windowsHide: true, stdio: 'inherit' });
  const code = await new Promise(resolve => child.once('exit', resolve));
  if (code !== 0) { throw new Error(`${version} 安装失败：${code}`); }
}
