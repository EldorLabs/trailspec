import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { checkPhase, finishStory, phaseStatus, startPhase } from '../src/commands/phase.js';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeInit } from '../src/commands/init.js';
import { executeUpdate } from '../src/commands/update.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
};

interface Fixture {
  plan: string;
  code: string;
  story: string;
}

function fixture(codeReview = false, scope?: 'files' | 'workspace'): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-phase-'));
  const plan = path.join(root, 'demo-plan');
  const code = path.join(root, 'demo-code');
  fs.mkdirSync(path.join(code, 'src'), { recursive: true });
  fs.writeFileSync(path.join(code, 'src', 'a.js'), 'export const a = 0;\n');
  fs.writeFileSync(path.join(code, 'check-a.mjs'), "import { a } from './src/a.js'; if (a !== 1) { console.error('ERR_A: a deve ser 1'); process.exit(1); }\n");
  fs.writeFileSync(path.join(code, 'check-b.mjs'), "import { b } from './src/b.js'; if (b !== 2) process.exit(1);\n");
  git(code, 'init', '-q', '-b', 'main');
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'init');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'trailspec');

  const story = path.join(plan, 'stories', '010-demo');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'business-spec.md'), '---\ntitle: Demo\nstatus: ready\n---\n# Demo\n');
  fs.writeFileSync(
    path.join(story, 'handoff.yaml'),
    yaml.dump({
      version: '1.0',
      ...(scope ? { scope } : {}),
      story_id: '010-demo',
      target_repo: '../demo-code',
      base_branch: 'main',
      feature_branch: 'feat/010-demo',
      context_slice: { summary: 'Demo', architectural_constraints: ['ESM'] },
      phases: [
        { id: 'phase-1', name: 'A', agent_role: 'trailblazer', file_affinity_group: 'a', allowed_files: ['src/a.js'], instructions: 'a = 1', acceptance_commands: ['node check-a.mjs'] },
        { id: 'phase-2', name: 'B', agent_role: 'trailblazer', file_affinity_group: 'b', depends_on: ['phase-1'], allowed_files: ['src/b.js'], instructions: 'b = 2', acceptance_commands: ['node check-b.mjs'] },
      ],
      quality_gates: { code_review: codeReview, max_retries: 3 },
      documentation: { update_files: ['docs/arch-changelog.md'], sync_back_to_plan: true },
    })
  );
  return { plan, code, story };
}

test('interactive flow: start, fail, fix, pass, next phase, finish writes result.yaml', { skip: !hasGit }, async () => {
  const f = fixture();
  const started = startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  assert.equal(started.exitCode, 0);
  assert.match(started.text, /FASE 1\/2: phase-1/);
  assert.match(started.text, /src\/a\.js/);
  assert.ok(fs.existsSync(path.join(f.code, '.trailspec', 'current-task.yaml')));

  // Wrong implementation: gate fails, the log names what failed, a retry is left.
  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 5;\n');
  const failed = await checkPhase({ cwd: f.code });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.text, /ERR_A/);
  assert.match(failed.text, /Tentativa 1\/3/);
  assert.match(fs.readFileSync(path.join(f.code, '.trailspec', 'last-error.log'), 'utf8'), /ERR_A/);

  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 1;\n');
  const passed = await checkPhase({ cwd: f.code });
  assert.equal(passed.exitCode, 0, passed.text);
  assert.match(passed.text, /FASE phase-1 APROVADA/);

  // Next start (no argument) resumes from the ledger and opens phase 2.
  const second = startPhase({ cwd: f.code });
  assert.match(second.text, /FASE 2\/2: phase-2/);
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 1, 'b.js still missing');
  fs.writeFileSync(path.join(f.code, 'src', 'b.js'), 'export const b = 2;\n');
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 0);

  assert.match(phaseStatus({ cwd: f.code }).text, /✓ phase-1/);
  const done = finishStory({ cwd: f.code });
  assert.equal(done.exitCode, 0, done.text);
  const result = yaml.load(fs.readFileSync(path.join(f.story, 'result.yaml'), 'utf8')) as { status: string; phases_completed: unknown[] };
  assert.equal(result.status, 'completed');
  assert.equal(result.phases_completed.length, 2);
  assert.ok(!fs.existsSync(path.join(f.code, '.trailspec', 'state.json')), 'ephemeral state cleaned');
  assert.match(fs.readFileSync(path.join(f.code, 'docs', 'arch-changelog.md'), 'utf8'), /010-demo/);
});

test('strict scope (scope: files) blocks other files, does not spend a retry and names them', { skip: !hasGit }, async () => {
  const f = fixture(false, 'files');
  startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(f.code, 'src', 'outside.js'), 'x\n');
  const out = await checkPhase({ cwd: f.code });
  assert.equal(out.exitCode, 1);
  assert.match(out.text, /ESCOPO VIOLADO/);
  assert.match(out.text, /src\/outside\.js/);
  fs.rmSync(path.join(f.code, 'src', 'outside.js'));
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 0);
});

test('same failure twice stops the agent; --continue resumes without redoing passed phases', { skip: !hasGit }, async () => {
  const f = fixture();
  startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 5;\n');
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 1);
  const stalled = await checkPhase({ cwd: f.code });
  assert.equal(stalled.exitCode, 2);
  assert.match(stalled.text, /PARE/);

  const blocked = startPhase({ cwd: f.code });
  assert.equal(blocked.exitCode, 2, 'does not continue on its own');
  assert.match(blocked.text, /--continue/);

  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 1;\n');
  const resumed = startPhase({ cwd: f.code, continueHalted: true });
  assert.equal(resumed.exitCode, 0);
  assert.match(resumed.text, /FASE 1\/2/);
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 0);
  assert.match(startPhase({ cwd: f.code }).text, /FASE 2\/2/, 'phase 1 stays passed');
});

test('finish refuses while phases are open and requires the review verdict when the handoff asks', { skip: !hasGit }, async () => {
  const f = fixture(true);
  startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  assert.match(finishStory({ cwd: f.code }).text, /phase-1/);

  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 1;\n');
  await checkPhase({ cwd: f.code });
  startPhase({ cwd: f.code });
  fs.writeFileSync(path.join(f.code, 'src', 'b.js'), 'export const b = 2;\n');
  await checkPhase({ cwd: f.code });

  const noReview = finishStory({ cwd: f.code });
  assert.equal(noReview.exitCode, 1);
  assert.match(noReview.text, /--review APPROVED/);
  assert.equal(finishStory({ cwd: f.code, review: 'CHANGES_REQUESTED' }).exitCode, 1);
  assert.equal(finishStory({ cwd: f.code, review: 'APPROVED' }).exitCode, 0);
});

test('start refuses to mix two stories and asks for the story when there is no run in progress', { skip: !hasGit }, () => {
  const f = fixture();
  assert.equal(startPhase({ cwd: f.code }).exitCode, 1);
  startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  const other = path.join(f.plan, 'stories', '011-other');
  fs.mkdirSync(other, { recursive: true });
  fs.copyFileSync(path.join(f.story, 'handoff.yaml'), path.join(other, 'handoff.yaml'));
  fs.writeFileSync(path.join(other, 'handoff.yaml'), fs.readFileSync(path.join(other, 'handoff.yaml'), 'utf8').replace('010-demo', '011-other'));
  const out = startPhase({ storyPath: 'stories/011-other', cwd: f.code });
  assert.equal(out.exitCode, 1);
  assert.match(out.text, /010-demo/);
});

test('the execution plane gets /trailspec-run for every tool, doctor checks it and update repairs it', { skip: !hasGit }, () => {
  const f = fixture();
  const claude = path.join(f.code, '.claude', 'commands', 'trailspec-run.md');
  assert.ok(fs.existsSync(claude));
  assert.match(fs.readFileSync(claude, 'utf8'), /trailspec phase start \$ARGUMENTS/);
  assert.ok(!fs.existsSync(path.join(f.plan, '.claude', 'commands', 'trailspec-run.md')), 'planner does not execute');

  fs.writeFileSync(claude, 'velho\n');
  const doctor = executeDoctor({ dir: f.code, silent: true });
  assert.equal(doctor.checks.find((c) => c.id === 'commands')!.level, 'warn');
  const upd = executeUpdate({ dirs: [f.code], silent: true, cwd: f.code });
  assert.ok(upd.repos[0]!.changes.includes('.claude/commands/trailspec-run.md'));
  assert.equal(executeDoctor({ dir: f.code, silent: true }).checks.find((c) => c.id === 'commands')!.level, 'ok');

  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-phase-all-'));
  executeInit({ role: 'execution-plane', targetDir: other, planRepo: f.plan, targets: ['agent', 'claude', 'opencode'], adapter: 'claude' });
  assert.ok(fs.existsSync(path.join(other, '.agent', 'workflows', 'trailspec-run.md')));
  assert.ok(fs.existsSync(path.join(other, '.opencode', 'command', 'trailspec-run.md')));
});

test('workspace scope (default): the agent may touch any file in the repo, except read-only ones', { skip: !hasGit }, async () => {
  const f = fixture();
  const handoffPath = path.join(f.story, 'handoff.yaml');
  const handoff = yaml.load(fs.readFileSync(handoffPath, 'utf8')) as { phases: Array<{ read_only_files?: string[] }> };
  handoff.phases[1]!.read_only_files = ['check-a.mjs'];
  fs.writeFileSync(handoffPath, yaml.dump(handoff));

  const brief = startPhase({ storyPath: 'stories/010-demo', cwd: f.code });
  assert.match(brief.text, /Escopo: todo o repositório/);
  assert.match(brief.text, /Arquivos esperados/);

  fs.writeFileSync(path.join(f.code, 'src', 'a.js'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(f.code, 'lib', 'novo'), { recursive: true });
  fs.writeFileSync(path.join(f.code, 'lib', 'novo', 'extra.js'), 'x\n'); // outside allowed_files, inside the repo
  assert.equal((await checkPhase({ cwd: f.code })).exitCode, 0, 'free inside the workspace');

  startPhase({ cwd: f.code });
  fs.writeFileSync(path.join(f.code, 'check-a.mjs'), '// mexeu\n');
  const out = await checkPhase({ cwd: f.code });
  assert.equal(out.exitCode, 1);
  assert.match(out.text, /SOMENTE LEITURA/);
  assert.match(out.text, /check-a\.mjs/);
});
