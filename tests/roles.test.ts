import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeDualInit, executeInit } from '../src/commands/init.js';
import { executeRepos } from '../src/commands/repos.js';
import { executeRoles } from '../src/commands/roles.js';
import { executeUpdate } from '../src/commands/update.js';
import { ROUTE_MARKER, bridgeSkill, detectWorkspaceAgents } from '../src/core/roles.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';


function fixture(): { root: string; plan: string; code: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-roles-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  fs.mkdirSync(code, { recursive: true });
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude', 'opencode'], adapter: 'claude' });
  executeRepos({ action: 'add', paths: [code], cwd: plan });
  // The user's own, already approved agents.
  fs.mkdirSync(path.join(plan, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(plan, '.claude', 'agents', 'refinador-negocial.md'), '---\nname: refinador-negocial\ndescription: Refina demandas de negócio do jeito da empresa\n---\nCorpo.\n');
  fs.mkdirSync(path.join(plan, '.claude', 'skills', 'revisao-de-codigo'), { recursive: true });
  fs.writeFileSync(path.join(plan, '.claude', 'skills', 'revisao-de-codigo', 'SKILL.md'), '---\nname: revisao-de-codigo\ndescription: Code review homologado\n---\nCorpo.\n');
  return { root, plan, code };
}

test('detect: finds the user agents and skills, never Trailspec own skills', () => {
  const f = fixture();
  const home = path.join(f.root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'agents', 'pessoal.md'), '---\nname: pessoal\ndescription: do usuario\n---\n');
  const found = detectWorkspaceAgents(f.plan, { home });
  const names = found.map((a) => `${a.kind}:${a.name}`).sort();
  assert.deepEqual(names, ['skill:revisao-de-codigo', 'subagent:pessoal', 'subagent:refinador-negocial']);
  assert.equal(found.find((a) => a.name === 'refinador-negocial')?.description, 'Refina demandas de negócio do jeito da empresa');
  assert.ok(!found.some((a) => a.name === 'scout' || a.name === 'navigator'), 'built-in skills are not offered as "your agents"');
});

test('bridge skill keeps the name and trigger description and states the contract', () => {
  const original = '---\nname: scout\ndescription: Use quando o usuário pedir para refinar.\nplane: control-plane\nmode: read-write-plan\n---\n\n# corpo longo\n';
  const bridge = bridgeSkill('scout', { agent: 'refinador-negocial', kind: 'subagent' }, original, 'pt-BR');
  assert.match(bridge, /^---\nname: scout\ndescription: Use quando o usuário pedir para refinar\.\nplane: control-plane\nmode: read-write-plan\n---/);
  assert.ok(bridge.includes(ROUTE_MARKER));
  assert.match(bridge, /refinador-negocial/);
  assert.match(bridge, /spec-negocio\.md/);
  assert.match(bridge, /trailspec memory query/);
  assert.doesNotMatch(bridge, /corpo longo/, 'the built-in method is replaced');
  const en = bridgeSkill('warden', { agent: 'code-review', kind: 'skill' }, original, 'en');
  assert.match(en, /handed to your agent/);
  assert.match(en, /trailspec phase finish --review APPROVED/);
});

test('roles use/reset: skills become bridges in every plane the role lives in, update and doctor agree', () => {
  const f = fixture();
  const scoutPath = path.join(f.plan, '.claude', 'skills', 'scout', 'SKILL.md');
  const builtIn = fs.readFileSync(scoutPath, 'utf8');
  assert.ok(!builtIn.includes(ROUTE_MARKER));

  const used = executeRoles({ action: 'use', role: 'scout', agent: 'refinador-negocial', cwd: f.plan });
  assert.equal(used.unknownAgent, false);
  assert.deepEqual(used.applied.map((p) => path.resolve(p)), [path.resolve(f.plan)], 'scout only lives in the plan');
  assert.deepEqual(readTrailspecConfig(f.plan)!.roles, { scout: { agent: 'refinador-negocial', kind: 'subagent' } });
  for (const file of [scoutPath, path.join(f.plan, '.opencode', 'skills', 'scout', 'SKILL.md')]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(ROUTE_MARKER), file);
    assert.match(text, /^---\nname: scout\n/);
  }
  // Other skills stay as they were.
  assert.ok(!fs.readFileSync(path.join(f.plan, '.claude', 'skills', 'surveyor', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));

  // The warden is an execution-plane role: asked from the plan, it lands in the linked code repository.
  const warden = executeRoles({ action: 'use', role: 'warden', agent: 'revisao-de-codigo', cwd: f.plan });
  assert.deepEqual(warden.applied.map((p) => path.resolve(p)), [path.resolve(f.code)]);
  assert.equal(readTrailspecConfig(f.code)!.roles?.warden?.kind, 'skill');
  assert.ok(fs.readFileSync(path.join(f.code, '.claude', 'skills', 'warden', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));

  // Unknown agent: allowed (it may be a plain command) but flagged.
  assert.equal(executeRoles({ action: 'use', role: 'sentinel', agent: 'nao-existe', kind: 'command', cwd: f.plan }).unknownAgent, true);
  assert.throws(() => executeRoles({ action: 'use', role: 'navigator', agent: 'x', cwd: f.plan }), /Papel inválido/);
  assert.throws(() => executeRoles({ action: 'use', role: 'scout', agent: ' ', cwd: f.plan }), /Informe o agente/);

  // doctor: routed skills count as up to date; a routed subagent that vanished is a warning.
  const checks = executeDoctor({ dir: f.plan }).checks;
  assert.ok(!checks.some((c) => c.id === 'skills' && c.level !== 'ok'), JSON.stringify(checks.filter((c) => c.id === 'skills')));
  assert.ok(checks.some((c) => c.id === 'roles' && c.level === 'ok' && /scout/.test(c.message)));
  fs.rmSync(path.join(f.plan, '.claude', 'agents', 'refinador-negocial.md'));
  assert.ok(executeDoctor({ dir: f.plan }).checks.some((c) => c.id === 'roles' && c.level === 'warn' && /refinador-negocial/.test(c.message)));

  // update keeps the routes (and the code repo too).
  executeUpdate({ dirs: [f.plan] });
  assert.ok(fs.readFileSync(scoutPath, 'utf8').includes(ROUTE_MARKER));
  assert.ok(fs.readFileSync(path.join(f.code, '.claude', 'skills', 'warden', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));
  assert.ok(readTrailspecConfig(f.code)!.roles?.warden, 'update keeps the code repo routes');
  // Re-running init on the code repo keeps them as well.
  executeInit({ role: 'execution-plane', targetDir: f.code, planRepo: f.plan, targets: ['claude', 'opencode'], adapter: 'claude' });
  assert.ok(readTrailspecConfig(f.code)!.roles?.warden);
  assert.ok(fs.readFileSync(path.join(f.code, '.claude', 'skills', 'warden', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));

  const reset = executeRoles({ action: 'reset', role: 'scout', cwd: f.plan });
  assert.equal(reset.applied.length, 1);
  assert.equal(fs.readFileSync(scoutPath, 'utf8'), builtIn, 'built-in skill restored byte for byte');
  assert.equal(readTrailspecConfig(f.plan)!.roles, undefined);
  assert.equal(executeRoles({ action: 'reset', role: 'scout', cwd: f.plan }).applied.length, 0, 'idempotent');
});

test('first configuration: executeDualInit and the --role-agent flag route roles right away', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-roles-init-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  const result = executeDualInit({ planDir: plan, codeDir: code, targets: ['claude'], adapter: 'claude', roles: { scout: { agent: 'refinador' }, warden: { agent: 'revisor', kind: 'subagent' } } });
  assert.ok(result.planResult.targetDir);
  assert.equal(readTrailspecConfig(plan)!.roles?.scout?.agent, 'refinador');
  assert.equal(readTrailspecConfig(code)!.roles?.warden?.agent, 'revisor');
  assert.ok(fs.readFileSync(path.join(plan, '.claude', 'skills', 'scout', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));
  assert.ok(fs.readFileSync(path.join(code, '.claude', 'skills', 'warden', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER));
  assert.ok(!fs.readFileSync(path.join(code, '.claude', 'skills', 'trailblazer', 'SKILL.md'), 'utf8').includes(ROUTE_MARKER), 'the other roles keep the default');

  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const plan2 = path.join(root, 'plan2');
  const code2 = path.join(root, 'code2');
  const ok = spawnSync(process.execPath, [cli, 'init', '--plan-dir', plan2, '--code-dir', code2, '--targets', 'claude', '--adapter', 'claude', '--role-agent', 'surveyor=tecnico-da-empresa', '--role-agent', 'sentinel=corretor'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readTrailspecConfig(plan2)!.roles?.surveyor?.agent, 'tecnico-da-empresa');
  assert.equal(readTrailspecConfig(code2)!.roles?.sentinel?.agent, 'corretor');

  const bad = spawnSync(process.execPath, [cli, 'init', '--plan-dir', path.join(root, 'p3'), '--code-dir', path.join(root, 'c3'), '--targets', 'claude', '--role-agent', 'navigator=x'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--role-agent inválido/);

  // The roles command works from the CLI too.
  const listed = spawnSync(process.execPath, [cli, 'roles', 'list'], { cwd: plan2, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /surveyor\s+→ tecnico-da-empresa/);
  assert.match(listed.stdout, /scout\s+(embutido|built-in)/);
});
