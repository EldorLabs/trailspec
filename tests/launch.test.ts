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
  assert.deepEqual(planLaunch({ kind: 'refine', cwd: w.plan }).args, ['/trailspec-refine']);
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

test('links between the planes are stored relative, so the same config works on any clone', () => {
  const w = workspace(['claude'], 'claude');
  const codeConfig = yaml.load(fs.readFileSync(path.join(w.code, '.trailspec', 'config.yaml'), 'utf8')) as { plan_repo?: string };
  const planConfig = yaml.load(fs.readFileSync(path.join(w.plan, '.trailspec', 'config.yaml'), 'utf8')) as { code_repo?: string };
  assert.equal(codeConfig.plan_repo, '../plan');
  assert.equal(planConfig.code_repo, '../code');
  // The whole workspace moves: nothing inside the configs points to the old location.
  const moved = path.join(path.dirname(w.root), `${path.basename(w.root)}-moved`);
  fs.renameSync(w.root, moved);
  const code = path.join(moved, 'code');
  const plan = path.join(moved, 'plan');
  // From the code repository, a short story id finds the story in the plan.
  const run = planLaunch({ kind: 'run', storyPath: '001-x', agent: 'claude', cwd: code });
  assert.equal(path.resolve(run.cwd), path.resolve(code));
  assert.deepEqual(run.args, [`/trailspec-run ${path.join(plan, 'stories', '001-x')}`]);
  assert.equal(path.resolve(planLaunch({ kind: 'bootstrap', cwd: code }).cwd), path.resolve(plan));
  assert.ok(executeDoctor({ dir: code, silent: true }).checks.some((c) => c.id === 'plan-repo' && c.level === 'ok'));
  // Absolute links written by older versions still work.
  const file = path.join(code, '.trailspec', 'config.yaml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('plan_repo: ../plan', `plan_repo: ${JSON.stringify(plan)}`));
  assert.equal(path.resolve(planLaunch({ kind: 'refine', storyPath: 'stories/001-x', cwd: code }).cwd), path.resolve(plan));
});

test('docs: links to the GitHub documentation in the interface language, opens only when asked', async () => {
  const { executeDocs, docsUrl } = await import('../src/commands/docs.js');
  const { setLocale } = await import('../src/core/i18n.js');
  setLocale('pt-BR');
  assert.equal(docsUrl('guide'), 'https://github.com/EldorLabs/trailspec/blob/main/docs/USER-GUIDE.pt-BR.md');
  setLocale('en');
  assert.equal(docsUrl('forks'), 'https://github.com/EldorLabs/trailspec/blob/main/docs/FORKS.md');
  assert.equal(docsUrl('drivers'), 'https://github.com/EldorLabs/trailspec/blob/main/docs/agent-drivers.md');
  const opened: string[] = [];
  const result = executeDocs({ topic: 'guide', open: (url) => opened.push(url) });
  assert.deepEqual(opened, [result.url]);
  assert.equal(executeDocs({ noOpen: true, open: (url) => opened.push(url) }).opened, false);
  assert.equal(opened.length, 1);
  assert.throws(() => executeDocs({ topic: 'nada' }), /Unknown documentation topic/);
  setLocale();
});

test('intake: numbers the story, keeps the PO document under fonte/ and opens /trailspec-intake in the plan', async () => {
  const { createStoryFromSource, slugify } = await import('../src/core/story-intake.js');
  const plan = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-intake-'));
  fs.mkdirSync(path.join(plan, 'stories', '002-existente'), { recursive: true });
  const doc = path.join(plan, 'po.md');
  fs.writeFileSync(doc, '# Login Social: Ação\n\nRegras do PO.\n');
  const created = createStoryFromSource({ planRepo: plan, source: doc });
  assert.equal(created.storyRel, 'stories/003-login-social-acao');
  assert.equal(fs.readFileSync(path.join(created.storyDir, 'fonte', 'po.md'), 'utf8'), fs.readFileSync(doc, 'utf8'));
  assert.equal(slugify('  !!! '), 'historia');
  assert.throws(() => createStoryFromSource({ planRepo: plan }), /--title|título|title/i);
  assert.throws(() => createStoryFromSource({ planRepo: plan, source: path.join(plan, 'nope.md') }));
  fs.rmSync(plan, { recursive: true, force: true });
});

test('fork of OpenCode (acme-code): `extends: opencode` inherits folders, launch and the guard; the repository opens the fork, not the stock CLI', () => {
  const driver = driverFromYaml({ id: 'acme-code', extends: 'opencode', launch: { command: 'acme-code' } });
  assert.equal(driver.skills.dir, '.opencode/skills');
  assert.equal(driver.skills.layout, 'folder');
  assert.equal(driver.commandsDir, '.opencode/command');
  assert.deepEqual(driver.launch, { command: 'acme-code', args: [], promptFlag: '--prompt', modelFlag: '--model' });
  assert.ok(driver.hooks, 'hooks are inherited');
  assert.deepEqual(driver.adapters, [], 'the stock adapter name stays with the stock driver');
  const overridden = driverFromYaml({ id: 'acme2', extends: 'opencode', skills: { dir: '.acme/skills' }, launch: { command: 'acme2', prompt_flag: '-i' } });
  assert.equal(overridden.skills.dir, '.acme/skills');
  assert.equal(overridden.launch?.promptFlag, '-i');
  assert.throws(() => driverFromYaml({ id: 'x', extends: 'nope' }), /"extends"/);
  assert.throws(() => driverFromYaml({ id: 'opencode', extends: 'opencode' }), /"extends"/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-home-'));
  fs.mkdirSync(path.join(home, 'agents'));
  fs.writeFileSync(path.join(home, 'agents', 'acme-code.yaml'), 'id: acme-code\nlabel: Acme Code\nextends: opencode\nlaunch: { command: acme-code }\n');
  const saved = process.env.TRAILSPEC_HOME;
  process.env.TRAILSPEC_HOME = home;
  try {
    const w = workspace(['acme-code'], 'opencode');
    assert.ok(fs.existsSync(path.join(w.code, '.opencode', 'plugins', 'trailspec-guard.js')), 'guard installed for the fork');
    assert.ok(fs.existsSync(path.join(w.code, '.opencode', 'command', 'trailspec-run.md')));
    const run = planLaunch({ kind: 'run', storyPath: 'stories/001-x', cwd: w.code });
    assert.equal(run.command, 'acme-code', 'default_adapter is opencode, but only acme-code is a target here');
    assert.match(run.args.join(' '), /--prompt=\/trailspec-run/);
    assert.equal(executeDoctor({ dir: w.code, silent: true }).failures, 0);
  } finally {
    if (saved === undefined) delete process.env.TRAILSPEC_HOME;
    else process.env.TRAILSPEC_HOME = saved;
  }
});
