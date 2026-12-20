import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeDualInit } from '../src/commands/init.js';
import { executeLaunch, planLaunch } from '../src/commands/launch.js';
import { driverFromYaml } from '../src/core/agent-drivers.js';

function workspace(targets: string[], adapter: string): { root: string; plan: string; code: string; story: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-launch-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeDualInit({ planDir: plan, codeDir: code, targets, adapter: adapter as never });
  const story = path.join(plan, 'stories', '001-x');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'spec-negocio.md'), '# x\n');
  fs.writeFileSync(path.join(story, 'handoff.yaml'), yaml.dump({
    version: '1.0', story_id: '001-x', target_repo: '../../../code', base_branch: 'main', feature_branch: 'feat/001-x',
    context_slice: { summary: 's', architectural_constraints: [] },
    phases: [{ id: 'phase-1', name: 'p', agent_role: 'trailblazer', file_affinity_group: 'g', allowed_files: ['a.txt'], instructions: 'i', acceptance_commands: [] }],
    quality_gates: { code_review: false, secops_check_command: 'node --version', max_retries: 3 },
    documentation: { update_files: [], sync_back_to_plan: false },
  }));
  return { root, plan, code, story };
}

test('slash commands: planning commands live in the plan, /trailspec-run in the code, per driver folder', () => {
  const w = workspace(['claude', 'agent', 'opencode'], 'claude');
  for (const [dir, name] of [['.claude/commands', 'trailspec-bootstrap.md'], ['.claude/commands', 'trailspec-refine.md'], ['.agent/workflows', 'trailspec-bootstrap.md'], ['.opencode/command', 'trailspec-refine.md']] as const) {
    assert.ok(fs.existsSync(path.join(w.plan, dir, name)), `${dir}/${name} in the plan`);
  }
  assert.ok(!fs.existsSync(path.join(w.plan, '.claude/commands/trailspec-run.md')));
  assert.ok(fs.existsSync(path.join(w.code, '.claude/commands/trailspec-run.md')));
  assert.ok(!fs.existsSync(path.join(w.code, '.claude/commands/trailspec-bootstrap.md')));
  assert.ok(executeDoctor({ dir: w.plan, silent: true }).checks.some((c) => c.id === 'commands' && c.level === 'ok'));
});

test('run: opens the code repository with /trailspec-run typed, per agent', () => {
  const w = workspace(['claude', 'agent', 'opencode'], 'claude');
  const claude = planLaunch({ kind: 'run', storyPath: w.story, agent: 'claude', cwd: w.plan });
  assert.equal(claude.command, 'claude');
  assert.equal(path.resolve(claude.cwd), path.resolve(w.code));
  assert.deepEqual(claude.args, [`/trailspec-run ${w.story}`]);

  const agy = planLaunch({ kind: 'run', storyPath: 'stories/001-x', agent: 'agy', cwd: w.plan, model: 'm' });
  assert.equal(agy.command, 'agy');
  assert.deepEqual(agy.args, ['--model', 'm', `--prompt-interactive=/trailspec-run ${w.story}`]);

  const oc = planLaunch({ kind: 'run', storyPath: w.story, agent: 'opencode', cwd: w.code });
  assert.equal(oc.args[0], `--prompt=/trailspec-run ${w.story}`);
});

test('bootstrap and refine open the planning repository; the agent comes from the config when not given', () => {
  const w = workspace(['claude'], 'claude');
  const boot = planLaunch({ kind: 'bootstrap', cwd: w.code });
  assert.equal(path.resolve(boot.cwd), path.resolve(w.plan), 'from the code repository it still opens the plan');
  assert.equal(boot.command, 'claude');
  assert.deepEqual(boot.args, ['/trailspec-bootstrap']);
  const refine = planLaunch({ kind: 'refine', storyPath: 'stories/001-x', cwd: w.plan });
  assert.deepEqual(refine.args, ['/trailspec-refine stories/001-x']);
  assert.throws(() => planLaunch({ kind: 'refine', cwd: w.plan }), /história/);
  assert.throws(() => planLaunch({ kind: 'run', storyPath: 'stories/001-x', agent: 'nao-existe', cwd: w.plan }), /desconhecido/);
});

test('fork driver: YAML launch decides the command, the prompt flag and plain-sentence fallback', () => {
  const driver = driverFromYaml({ id: 'acme', skills: { dir: '.acme/skills' }, launch: { command: 'acme', args: ['chat'], prompt_flag: '-i', model_flag: '--m', slash_commands: false } });
  assert.deepEqual(driver.launch, { command: 'acme', args: ['chat'], promptFlag: '-i', modelFlag: '--m', slashCommands: false });
  const w = workspace(['claude'], 'claude');
  fs.mkdirSync(path.join(w.plan, '.trailspec', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(w.plan, '.trailspec', 'agents', 'acme.yaml'), 'id: acme\nskills: { dir: .acme/skills }\ncommands_dir: .acme/commands\nlaunch: { command: acme, args: [chat], prompt_flag: -i, slash_commands: false }\n');
  const plan = planLaunch({ kind: 'refine', storyPath: 'stories/001-x', agent: 'acme', cwd: w.plan });
  assert.equal(plan.command, 'acme');
  assert.equal(plan.args[0], 'chat');
  assert.match(plan.args[1]!, /^-i=Siga as instruções do comando trailspec-refine \(\.acme\/commands\/trailspec-refine\.md\) stories\/001-x/);
});

test('--dry-run launches nothing; a missing CLI fails with a clear message; the CLI prints the command', async () => {
  const w = workspace(['claude'], 'claude');
  const dry = await executeLaunch({ kind: 'bootstrap', cwd: w.plan, dryRun: true });
  assert.equal(dry.launched, false);
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const out = spawnSync(process.execPath, [cli, 'run', w.story, '--agent', 'claude', '--dry-run'], { encoding: 'utf8', cwd: w.plan });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /claude/);
  assert.match(out.stdout, /trailspec-run/);
  const fake = driverFromYaml({ id: 'ghost', skills: { dir: '.ghost/skills' }, launch: { command: 'definitely-not-installed-cli', args: [] } });
  fs.mkdirSync(path.join(w.plan, '.trailspec', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(w.plan, '.trailspec', 'agents', 'ghost.yaml'), yaml.dump({ id: fake.id, skills: { dir: '.ghost/skills' }, launch: { command: 'definitely-not-installed-cli' } }));
  await assert.rejects(() => executeLaunch({ kind: 'bootstrap', cwd: w.plan, agent: 'ghost' }), /não foi encontrada no PATH/);
});
