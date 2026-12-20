import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeDualInit } from '../src/commands/init.js';
import { executeUpdate } from '../src/commands/update.js';
import { BUILTIN_DRIVERS, driverForHookFlag, driverFromYaml, getDriver, listDrivers, registerAgentDriver } from '../src/core/agent-drivers.js';
import { codeRepoList } from '../src/core/code-repos.js';
import { detectWorkspaceAgents } from '../src/core/roles.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';

const ACME = [
  'id: acme',
  'label: Acme CLI',
  'skills: { dir: .acme/skills, layout: folder }',
  'commands_dir: .acme/commands',
  'instruction_files: [ACME.md]',
  'home_dirs: [.acme]',
  'discovery: { agents: [.acme/agents] }',
  '',
].join('\n');

function scratch(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-${name}-`));
}

test('built-in drivers keep the layouts the three CLIs expect', () => {
  const byId = Object.fromEntries(BUILTIN_DRIVERS.map((d) => [d.id, d]));
  assert.deepEqual(BUILTIN_DRIVERS.map((d) => d.id), ['agent', 'claude', 'opencode']);
  assert.equal(byId.claude!.skills.layout, 'folder');
  assert.equal(byId.agent!.skills.dir, '.agent/skills');
  assert.deepEqual(byId.agent!.instructionFiles, ['AGENTS.md']);
  assert.equal(byId.agent!.skills.layout, 'folder', 'Antigravity ignores flat skill files');
  assert.equal(byId.opencode!.skills.layout, 'folder', 'OpenCode only discovers SKILL.md');
  assert.equal(driverForHookFlag('agy')?.id, 'agent');
  assert.equal(driverForHookFlag('opencode')?.id, 'opencode');
  assert.ok(driverForHookFlag('claude')?.hooks?.ensure);
});

test('YAML driver: defaults, validation and per-repository discovery', () => {
  const d = driverFromYaml({ id: 'acme', skills: { dir: '.acme/skills/' } });
  assert.equal(d.skills.layout, 'flat');
  assert.equal(d.skills.dir, '.acme/skills');
  assert.equal(d.commandsDir, '.acme/commands');
  assert.deepEqual(d.instructionFiles, ['AGENTS.md']);
  assert.deepEqual(d.homeDirs, ['.acme']);
  assert.throws(() => driverFromYaml({ skills: { dir: 'x' } }), /"id"/);
  assert.throws(() => driverFromYaml({ id: 'a' }), /skills\.dir/);

  const repo = scratch('drv');
  fs.mkdirSync(path.join(repo, '.trailspec', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.trailspec', 'agents', 'acme.yaml'), ACME);
  assert.equal(getDriver('acme', repo)?.label, 'Acme CLI');
  assert.equal(getDriver('acme'), undefined, 'a repository driver does not leak elsewhere');
});

test('a fork driver (YAML only) gets skills, commands, instructions, doctor and update — no Claude special cases', () => {
  const root = scratch('fork');
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  for (const dir of [plan, code]) {
    fs.mkdirSync(path.join(dir, '.trailspec', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.trailspec', 'agents', 'acme.yaml'), ACME);
  }
  executeDualInit({ planDir: plan, codeDir: code, targets: ['acme'] });
  assert.ok(fs.existsSync(path.join(plan, '.acme', 'skills', 'scout', 'SKILL.md')), 'folder layout from the driver');
  assert.ok(fs.existsSync(path.join(code, '.acme', 'skills', 'trailblazer', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(code, '.acme', 'commands', 'trailspec-run.md')));
  assert.ok(fs.readFileSync(path.join(plan, 'ACME.md'), 'utf8').includes('trailspec'));
  assert.ok(!fs.existsSync(path.join(plan, '.claude')), 'no Claude files for a fork that does not target Claude');
  assert.ok(!fs.existsSync(path.join(plan, 'CLAUDE.md')));

  fs.writeFileSync(path.join(plan, '.acme', 'skills', 'scout', 'SKILL.md'), 'edited');
  const broken = executeDoctor({ dir: plan, silent: true });
  assert.ok(broken.checks.some((c) => /desatualizada/.test(c.message) && /\.acme/.test(c.message)), 'doctor sees the fork skills');
  executeUpdate({ dirs: [plan], silent: true });
  assert.notEqual(fs.readFileSync(path.join(plan, '.acme', 'skills', 'scout', 'SKILL.md'), 'utf8'), 'edited');

  const agents = path.join(plan, '.acme', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'meu.md'), '---\nname: meu\ndescription: do fork\n---\n');
  assert.ok(detectWorkspaceAgents(plan, { home: path.join(root, 'home') }).some((a) => a.name === 'meu'), 'discovery comes from the driver');
});

test('registerAgentDriver: a fork with hooks controls the guard protocol of `trailspec hook`', () => {
  registerAgentDriver({
    ...driverFromYaml({ id: 'acme-hooks', skills: { dir: '.acme-h/skills' } }),
    hooks: {
      flag: 'acme-h',
      ensure: () => ({}),
      inspect: () => [{ level: 'warn', message: 'x', fixable: false }],
      normalizeInput: (_event, raw) => raw,
      denyOutput: (reason) => JSON.stringify({ blocked: reason }),
    },
  });
  const driver = driverForHookFlag('acme-h');
  assert.equal(driver?.id, 'acme-hooks');
  assert.equal(driver?.hooks?.denyOutput?.('nope'), '{"blocked":"nope"}');
  assert.ok(listDrivers().some((d) => d.id === 'acme-hooks'));
});

test('init is the main path for 1:N: several repositories, a wildcard and guard.allow in one call', () => {
  const root = scratch('init1n');
  const plan = path.join(root, 'plan');
  const api = path.join(root, 'api');
  const services = path.join(root, 'services');
  fs.mkdirSync(path.join(services, 'billing'), { recursive: true });
  fs.mkdirSync(path.join(services, 'users'), { recursive: true });
  fs.mkdirSync(api, { recursive: true });
  executeDualInit({ planDir: plan, codeDir: api, codeDirs: [api, path.join(services, '*')], guardAllow: ['../shared/**'], targets: ['claude'], adapter: 'claude' });
  const config = readTrailspecConfig(plan)!;
  assert.equal(codeRepoList(config).length, 2);
  assert.ok(config.code_repos?.some((r) => r.includes('*')));
  assert.deepEqual((config.guard as { allow: string[] }).allow, ['../shared/**']);
  assert.ok(fs.existsSync(path.join(api, '.trailspec', 'config.yaml')));
  assert.ok(fs.existsSync(path.join(services, '.trailspec', 'config.yaml')), 'the wildcard root owns .trailspec');

  // Wildcard first: the root is primary and is replaced by the wildcard link.
  const plan2 = path.join(root, 'plan2');
  executeDualInit({ planDir: plan2, codeDir: services, codeDirs: [path.join(services, '*')], targets: ['claude'] });
  const config2 = readTrailspecConfig(plan2)!;
  assert.deepEqual(codeRepoList(config2).map((r) => r.includes('*')), [true]);
});

test('init flags: --code-dir is repeatable and takes wildcards, --guard-allow too; unknown targets list the drivers', () => {
  const root = scratch('initcli');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const plan = path.join(root, 'plan');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const ok = spawnSync(process.execPath, [cli, 'init', '--plan-dir', plan, '--code-dir', a, '--code-dir', b, '--guard-allow', '../shared', '--targets', 'claude'], { encoding: 'utf8', env: { ...process.env, TRAILSPEC_HOME: path.join(root, 'home') } });
  assert.equal(ok.status, 0, ok.stderr);
  const config = readTrailspecConfig(plan)!;
  assert.equal(codeRepoList(config).length, 2);
  assert.deepEqual((config.guard as { allow: string[] }).allow, ['../shared']);

  const bad = spawnSync(process.execPath, [cli, 'init', '--plan-dir', path.join(root, 'p2'), '--code-dir', path.join(root, 'c2'), '--targets', 'nope'], { encoding: 'utf8', env: { ...process.env, TRAILSPEC_HOME: path.join(root, 'home') } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /agent, claude, opencode/);
});

test('agy executor: adapter is accepted, command takes the prompt as an argument, driver offers it without gemini', async () => {
  const { buildAdapterCommand, resolveAdapterName } = await import('../src/core/agent-adapter.js');
  assert.equal(resolveAdapterName('agy'), 'agy');
  assert.equal(resolveAdapterName('gemini'), 'agy', 'legacy name of the Antigravity adapter');
  const built = buildAdapterCommand({ adapter: 'agy', model: 'm' } as never);
  assert.equal(built.command, 'agy');
  assert.deepEqual(built.args, ['--dangerously-skip-permissions', '--model', 'm']);
  const agent = getDriver('agent')!;
  assert.equal(agent.executor?.((bin) => bin === 'agy')?.adapter, 'agy');
  assert.equal(agent.executor?.(() => false)?.adapter, 'ide-manual');
});
