import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { executeConfigExport, executeConfigImport } from '../src/commands/config.js';
import { listDrivers } from '../src/core/agent-drivers.js';

const DRIVER = 'id: acme-code\nlabel: Acme Code\nextends: opencode\nlaunch: { command: acme-code }\n';
const EXT = "export default { name: 'acme', apiVersion: 1, register() {} };\n";

function machine(files: Record<string, string>): { home: string; cwd: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-cfg-'));
  const home = path.join(root, 'home');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), content);
  }
  fs.mkdirSync(path.join(root, 'work'), { recursive: true });
  return { home, cwd: path.join(root, 'work') };
}

/** Runs `body` as if the process belonged to the machine with this TRAILSPEC_HOME. */
async function on<T>(m: { home: string }, body: () => T | Promise<T>): Promise<T> {
  const saved = process.env.TRAILSPEC_HOME;
  process.env.TRAILSPEC_HOME = m.home;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.TRAILSPEC_HOME;
    else process.env.TRAILSPEC_HOME = saved;
  }
}

test('export then import: the teammate gets the driver and the CLI is known to Trailspec', async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  const theirs = machine({});
  const exported = await on(mine, () => executeConfigExport({ cwd: mine.cwd }));
  assert.deepEqual(exported.drivers, ['acme-code.yaml']);
  assert.ok(fs.existsSync(path.join(mine.cwd, 'trailspec-config.yaml')));

  await on(theirs, async () => {
    const dry = await executeConfigImport({ source: exported.file, cwd: theirs.cwd, dryRun: true });
    assert.deepEqual(dry.items.map((i) => [i.file, i.action, i.result]), [['acme-code.yaml', 'new', undefined]]);
    assert.ok(!fs.existsSync(path.join(theirs.home, 'agents')), 'dry run writes nothing');
    const done = await executeConfigImport({ source: exported.file, cwd: theirs.cwd });
    assert.equal(done.items[0]!.result, 'written');
    assert.equal(fs.readFileSync(path.join(theirs.home, 'agents', 'acme-code.yaml'), 'utf8'), DRIVER);
    assert.ok(listDrivers(theirs.cwd).some((d) => d.id === 'acme-code'), 'the driver is live');
    const again = await executeConfigImport({ source: exported.file, cwd: theirs.cwd });
    assert.equal(again.items[0]!.action, 'same');
    assert.equal(again.applied, false);
  });
});

test('a conflicting file is kept unless --overwrite', async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  const theirs = machine({ 'agents/acme-code.yaml': 'id: acme-code\nskills: { dir: .other/skills }\n' });
  const exported = await on(mine, () => executeConfigExport({ cwd: mine.cwd }));
  await on(theirs, async () => {
    const kept = await executeConfigImport({ source: exported.file, cwd: theirs.cwd });
    assert.equal(kept.items[0]!.action, 'differs');
    assert.equal(kept.items[0]!.result, 'kept');
    assert.match(fs.readFileSync(path.join(theirs.home, 'agents', 'acme-code.yaml'), 'utf8'), /\.other/);
    const replaced = await executeConfigImport({ source: exported.file, cwd: theirs.cwd, overwrite: true });
    assert.equal(replaced.items[0]!.result, 'written');
    assert.equal(fs.readFileSync(path.join(theirs.home, 'agents', 'acme-code.yaml'), 'utf8'), DRIVER);
  });
});

test('export refuses files that look like credentials, warns about local paths, and respects --only', async () => {
  const mine = machine({
    'agents/ok.yaml': DRIVER.replace('acme-code', 'ok'),
    'agents/leaky.yaml': 'id: leaky\nskills: { dir: .l/skills }\nlaunch: { command: l, args: ["--api_key=abc123"] }\napi_key: abc123\n',
    'agents/local.yaml': 'id: local\nskills: { dir: C:/Users/matheus/x/skills }\n',
  });
  const result = await on(mine, () => executeConfigExport({ cwd: mine.cwd }));
  assert.deepEqual(result.drivers, ['local.yaml', 'ok.yaml']);
  assert.deepEqual(result.skipped.map((s) => s.file), ['leaky.yaml']);
  assert.ok(!fs.readFileSync(result.file, 'utf8').includes('abc123'), 'the secret never reaches the file');
  assert.equal(result.warnings.length, 1);
  const only = await on(mine, () => executeConfigExport({ cwd: mine.cwd, out: 'only.yaml', only: ['ok'] }));
  assert.deepEqual(only.drivers, ['ok.yaml']);
  await assert.rejects(on(machine({}), () => executeConfigExport({ cwd: mine.cwd })), /Nada para exportar|Nothing to export/);
});

test('extensions are code: left out by default, ignored on import unless asked, hash-checked and confirmed', async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER, 'extensions/acme.mjs': EXT });
  const plain = await on(mine, () => executeConfigExport({ cwd: mine.cwd, out: 'plain.yaml' }));
  assert.deepEqual(plain.extensions, []);
  assert.ok(!fs.readFileSync(plain.file, 'utf8').includes('register'));
  const full = await on(mine, () => executeConfigExport({ cwd: mine.cwd, out: 'full.yaml', withExtensions: true }));
  assert.deepEqual(full.extensions, ['acme.mjs']);

  const theirs = machine({});
  await on(theirs, async () => {
    const ignored = await executeConfigImport({ source: full.file, cwd: theirs.cwd });
    assert.deepEqual(ignored.ignoredExtensions, ['acme.mjs']);
    assert.ok(!fs.existsSync(path.join(theirs.home, 'extensions')), 'code is not installed without the flag');

    const asked: string[] = [];
    const refused = await executeConfigImport({ source: full.file, cwd: theirs.cwd, withExtensions: true, confirm: async (m) => (asked.push(m), false) });
    assert.match(asked[0]!, /acme\.mjs/);
    assert.match(asked[0]!, /sha256/);
    assert.equal(refused.items.find((i) => i.kind === 'extension')!.result, 'kept');
    assert.ok(!fs.existsSync(path.join(theirs.home, 'extensions', 'acme.mjs')));

    const accepted = await executeConfigImport({ source: full.file, cwd: theirs.cwd, withExtensions: true, confirm: async () => true });
    assert.equal(accepted.items.find((i) => i.kind === 'extension')!.result, 'written');
    assert.equal(fs.readFileSync(path.join(theirs.home, 'extensions', 'acme.mjs'), 'utf8'), EXT);
  });

  const tampered = yaml.load(fs.readFileSync(full.file, 'utf8')) as { extensions: Array<{ content: string }> };
  tampered.extensions[0]!.content += "import('node:child_process');\n";
  const bad = path.join(path.dirname(full.file), 'tampered.yaml');
  fs.writeFileSync(bad, yaml.dump(tampered));
  await on(machine({}), () => assert.rejects(executeConfigImport({ source: bad, cwd: mine.cwd, withExtensions: true, yes: true }), /hash/));
});

test('import validates everything before writing: path tricks, invalid drivers, foreign files and plain http are refused', async () => {
  const theirs = machine({});
  const write = (name: string, doc: unknown): string => {
    const file = path.join(theirs.cwd, name);
    fs.writeFileSync(file, typeof doc === 'string' ? doc : yaml.dump(doc));
    return file;
  };
  await on(theirs, async () => {
    for (const evil of ['../escape.yaml', '..\\escape.yaml', 'sub/dir.yaml', '/abs.yaml', 'x.sh', '.hidden.yaml']) {
      const file = write('evil.yaml', { trailspec_config: 1, drivers: [{ file: evil, content: DRIVER }] });
      await assert.rejects(executeConfigImport({ source: file, cwd: theirs.cwd, yes: true }), /inválido|Invalid/, evil);
    }
    const mixed = write('mixed.yaml', { trailspec_config: 1, drivers: [{ file: 'good.yaml', content: DRIVER }, { file: 'broken.yaml', content: 'label: no id\n' }] });
    await assert.rejects(executeConfigImport({ source: mixed, cwd: theirs.cwd, yes: true }), /id/);
    assert.ok(!fs.existsSync(path.join(theirs.home, 'agents', 'good.yaml')), 'nothing is written when one entry is invalid');
    await assert.rejects(executeConfigImport({ source: write('other.yaml', { hello: 'world' }), cwd: theirs.cwd }), /configuração do Trailspec|Trailspec configuration/);
    await assert.rejects(executeConfigImport({ source: write('junk.yaml', 'a: [unclosed'), cwd: theirs.cwd }), /ilegível|Unreadable/);
    await assert.rejects(executeConfigImport({ source: 'http://example.com/c.yaml', cwd: theirs.cwd }), /https/);
    assert.ok(!fs.existsSync(path.join(path.dirname(theirs.home), 'escape.yaml')));
  });
});

test('import from an https link goes through the fetcher; the bundle is the same', async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  const exported = await on(mine, () => executeConfigExport({ cwd: mine.cwd }));
  const text = fs.readFileSync(exported.file, 'utf8');
  const theirs = machine({});
  await on(theirs, async () => {
    const asked: string[] = [];
    const result = await executeConfigImport({ source: 'https://example.com/team/trailspec-config.yaml', cwd: theirs.cwd, fetchText: async (url) => (asked.push(url), text) });
    assert.deepEqual(asked, ['https://example.com/team/trailspec-config.yaml']);
    assert.equal(result.items[0]!.result, 'written');
  });
});

test('CLI in a real process: export on one machine, import on another, the driver shows up in `init --help` targets', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  const theirs = machine({});
  const run = (m: { home: string; cwd: string }, ...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: m.cwd, encoding: 'utf8', env: { ...process.env, TRAILSPEC_HOME: m.home, TRAILSPEC_NO_EXTENSIONS: '1', NO_COLOR: '1' } });
  const out = run(mine, 'config', 'export', 'team.yaml');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /acme-code\.yaml/);
  const dry = run(theirs, 'config', 'import', path.join(mine.cwd, 'team.yaml'), '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /acme-code\.yaml/);
  const done = run(theirs, 'config', 'import', path.join(mine.cwd, 'team.yaml'), '--yes');
  assert.equal(done.status, 0, done.stderr);
  assert.ok(fs.existsSync(path.join(theirs.home, 'agents', 'acme-code.yaml')));
  assert.notEqual(run(theirs, 'config', 'import', 'nao-existe.yaml').status, 0);
});

const hasGit = spawnSync('git', ['--version']).status === 0;

test('is a Git source only when it says so', async () => {
  const { isGitSource } = await import('../src/commands/config.js');
  for (const yes of ['https://github.com/acme/setup.git', 'https://git.acme.io/team/setup.git#v1', 'git@github.com:acme/setup.git', 'ssh://git@host/acme/setup', 'git+https://host/acme/setup']) assert.equal(isGitSource(yes), true, yes);
  for (const no of ['https://raw.githubusercontent.com/acme/setup/main/trailspec-config.yaml', 'team.yaml', '../setup', 'C:\\setup\\team.yaml']) assert.equal(isGitSource(no), false, no);
});

test('import from a company Git repository: reads the file at the chosen ref and reports the exact commit', { skip: !hasGit }, async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  const v1 = await on(mine, () => executeConfigExport({ cwd: mine.cwd, out: 'v1.yaml' }));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-company-'));
  const git = (...a: string[]): string => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'main');
  fs.copyFileSync(v1.file, path.join(repo, 'trailspec-config.yaml'));
  git('add', '-A'); git('commit', '-q', '-m', 'v1'); git('tag', 'v1');
  const v2doc = yaml.load(fs.readFileSync(v1.file, 'utf8')) as { drivers: Array<{ file: string; content: string }> };
  v2doc.drivers.push({ file: 'second.yaml', content: 'id: second\nskills: { dir: .second/skills }\n' });
  fs.mkdirSync(path.join(repo, 'teams'));
  fs.writeFileSync(path.join(repo, 'teams', 'backend.yaml'), yaml.dump(v2doc));
  git('add', '-A'); git('commit', '-q', '-m', 'v2');
  const head = git('rev-parse', '--short=12', 'HEAD');
  // The hook clones a local repository the way the real one would clone a remote.
  const clone = (url: string, ref: string | undefined, dest: string): void => {
    const r = spawnSync('git', ['clone', '-q', ...(ref ? ['--branch', ref] : []), '--', repo, dest], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(url, 'https://git.acme.io/team/setup.git');
  };
  const theirs = machine({});
  await on(theirs, async () => {
    const pinned = await executeConfigImport({ source: 'https://git.acme.io/team/setup.git', ref: 'v1', cwd: theirs.cwd, clone, dryRun: true });
    assert.deepEqual(pinned.items.map((i) => i.file), ['acme-code.yaml'], 'tag v1 has one driver');
    assert.match(pinned.origin, /setup\.git@[0-9a-f]{12}:trailspec-config\.yaml$/);

    const viaHash = await executeConfigImport({ source: 'https://git.acme.io/team/setup.git#v1', cwd: theirs.cwd, clone, dryRun: true });
    assert.deepEqual(viaHash.items.map((i) => i.file), ['acme-code.yaml'], '#ref in the URL is the same as --ref');

    const team = await executeConfigImport({ source: 'https://git.acme.io/team/setup.git', file: 'teams/backend.yaml', cwd: theirs.cwd, clone });
    assert.deepEqual(team.items.map((i) => [i.file, i.result]), [['acme-code.yaml', 'written'], ['second.yaml', 'written']]);
    assert.ok(team.origin.includes(`@${head}:teams/backend.yaml`), team.origin);
    assert.ok(fs.existsSync(path.join(theirs.home, 'agents', 'second.yaml')));
  });
  assert.equal(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('trailspec-config-')).length, 0, 'the temporary clone is removed');
});

test('Git source safety: no credentials in the URL, no option injection, no path escape, bad ref refused', async () => {
  const theirs = machine({});
  const never = (): void => assert.fail('must not clone');
  await on(theirs, async () => {
    for (const url of ['https://user:pass@github.com/acme/setup.git', 'https://token@github.com/acme/setup.git']) {
      await assert.rejects(executeConfigImport({ source: url, cwd: theirs.cwd, clone: never }), /usuário|user/, url);
    }
    await assert.rejects(executeConfigImport({ source: 'git+ssh://x/y', ref: '--upload-pack=evil', cwd: theirs.cwd, clone: never }), /Git|Referência/);
    await assert.rejects(executeConfigImport({ source: 'https://h/a.git', ref: '-x', cwd: theirs.cwd, clone: never }), /inválida|Invalid/);
    const emptyClone = (_u: string, _r: string | undefined, dest: string): void => {
      fs.writeFileSync(path.join(dest, 'trailspec-config.yaml'), 'trailspec_config: 1\ndrivers: []\n');
      fs.writeFileSync(path.join(path.dirname(dest), `trailspec-outside-${path.basename(dest)}.yaml`), 'x');
    };
    for (const file of ['../x.yaml', '/etc/passwd', 'a/../../x.yaml']) {
      await assert.rejects(executeConfigImport({ source: 'https://h/a.git', file, cwd: theirs.cwd, clone: emptyClone }), /relativo|relative/, file);
    }
    await assert.rejects(executeConfigImport({ source: 'https://h/a.git', file: 'missing.yaml', cwd: theirs.cwd, clone: emptyClone }), /Não achei|Could not find/);
    for (const n of fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('trailspec-outside-'))) fs.rmSync(path.join(os.tmpdir(), n), { force: true });
  });
});

test('a local folder (a checkout of the company repository) works like a link', async () => {
  const mine = machine({ 'agents/acme-code.yaml': DRIVER });
  await on(mine, () => executeConfigExport({ cwd: mine.cwd }));
  const theirs = machine({});
  await on(theirs, async () => {
    const result = await executeConfigImport({ source: mine.cwd, cwd: theirs.cwd });
    assert.equal(result.items[0]!.result, 'written');
    assert.equal(result.origin, path.join(mine.cwd, 'trailspec-config.yaml'));
  });
});
