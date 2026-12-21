import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/core/version.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  version: string;
  bin: Record<string, string>;
  exports: Record<string, unknown>;
  files: string[];
  license: string;
};

test('the version the CLI prints is the version in package.json', () => {
  assert.equal(VERSION, pkg.version);
});

test('the changelog has an entry for the current version once it is released', () => {
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## [Não lançado]') || changelog.includes(`## [${pkg.version}]`), 'CHANGELOG must have "Não lançado" or the current version');
});

test('npm pack ships the CLI, templates, docs and license, and nothing that is only for contributors', () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(out.status, 0, out.stderr);
  const files = (JSON.parse(out.stdout) as Array<{ files: Array<{ path: string }> }>)[0]!.files.map((f) => f.path);
  for (const must of ['dist/bin.js', 'dist/cli.js', 'dist/extensions.js', 'dist/extensions.d.ts', 'dist/core/attribution.js', 'templates/skills/en/scout.md', 'templates/commands/pt-BR/trailspec-run.md', 'docs/FORKS.md', 'docs/examples/acme-extension.mjs', 'LICENSE', 'README.md', 'package.json']) {
    assert.ok(files.includes(must), `missing from the package: ${must}`);
  }
  const forbidden = (f: string): boolean => f.startsWith('tests/') || f.startsWith('src/') || f.startsWith('dist-test/') || f.startsWith('.') || f.endsWith('.map') || f.includes('trailspec-fork') || f.startsWith('.agent') || f.startsWith('.claude') || f.startsWith('.opencode');
  assert.deepEqual(files.filter(forbidden), []);
  assert.ok(files.length < 400, `unexpectedly many files: ${files.length}`);
});

test('the bin points at a built file with a node shebang, and `exports` keeps the public API and deep paths', () => {
  assert.equal(pkg.bin.trailspec, 'dist/bin.js');
  assert.match(fs.readFileSync(path.join(root, 'dist', 'bin.js'), 'utf8'), /^#!\/usr\/bin\/env node/);
  assert.ok('./extensions' in pkg.exports);
  assert.ok('./dist/*' in pkg.exports);
  assert.ok('./package.json' in pkg.exports);
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.ok(fs.existsSync(path.join(root, 'LICENSE')));
});

test('an old Node gets a clear message instead of a module error; the check has no heavy imports', async () => {
  const { nodeTooOld, nodeTooOldMessage, MIN_NODE } = await import('../src/core/node-version.js');
  for (const old of ['18.19.0', '20.11.1', '22.12.9', '22.0.0']) assert.equal(nodeTooOld(old), true, old);
  for (const ok of ['22.13.0', '22.22.3', '23.0.0', '24.1.0']) assert.equal(nodeTooOld(ok), false, ok);
  assert.match(nodeTooOldMessage('20.11.1'), /22\.13.*20\.11\.1/);
  assert.equal(`${MIN_NODE.major}.${MIN_NODE.minor}.0`, (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node.replace('>=', ''));
  const guard = fs.readFileSync(path.join(root, 'src', 'core', 'node-version.ts'), 'utf8');
  assert.ok(!/^import /m.test(guard), 'node-version.ts must not import anything');
});

test('the installed command (dist/bin.js) runs and prints the version', () => {
  const out = spawnSync(process.execPath, [path.join(root, 'dist', 'bin.js'), '--version'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), pkg.version);
});
