import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { executeDoctor } from '../src/commands/doctor.js';
import { buildPreToolUseBlock } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { checkPhase, finishStory, startPhase } from '../src/commands/phase.js';
import { executeRepos } from '../src/commands/repos.js';
import { executeUpdate } from '../src/commands/update.js';
import { codeRepoEntries, codeRepoPaths, expandWildcardEntry, wildcardRoot } from '../src/core/code-repos.js';
import { HandoffValidationError, validateHandoffObject } from '../src/core/handoff-validator.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
};

function withScratchTmp<T>(root: string, fn: () => T): T {
  // The temp dir is always allowed by the guards; point it elsewhere so the repos (also in temp) count as outside.
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(root, 'scratch');
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('wildcard entries: the folder before the wildcard is the root, matches skip dot folders and node_modules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-wild-'));
  for (const dir of ['programas/api', 'programas/web', 'programas/.hidden', 'programas/node_modules', 'servicos/a/app', 'servicos/b/app', 'servicos/c']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'programas', 'README.md'), 'x');

  const pattern = path.join(root, 'programas', '*');
  assert.equal(wildcardRoot(pattern), path.join(root, 'programas'));
  assert.equal(wildcardRoot(path.join(root, 'plain')), path.join(root, 'plain'), 'no wildcard: the path itself');
  assert.deepEqual(expandWildcardEntry(pattern).map((p) => path.basename(p)), ['api', 'web']);
  assert.deepEqual(
    expandWildcardEntry(path.join(root, 'servicos', '*', 'app')).map((p) => path.relative(root, p).replace(/\\/g, '/')),
    ['servicos/a/app', 'servicos/b/app'],
    'wildcard in the middle'
  );
  assert.deepEqual(expandWildcardEntry(path.join(root, 'programas', 'a?i')).map((p) => path.basename(p)), ['api']);

  const entries = codeRepoEntries(root, { code_repos: [pattern, path.join(root, 'servicos', 'c')] });
  assert.equal(entries[0]!.wildcard, true);
  assert.equal(entries[0]!.matches.length, 2);
  assert.equal(entries[1]!.wildcard, false);
  assert.deepEqual(codeRepoPaths(root, { code_repos: [pattern, path.join(root, 'servicos', 'c')] }), [path.join(root, 'programas'), path.join(root, 'servicos', 'c')]);
});

test('handoff targets reject wildcards (they belong to code_repos)', () => {
  const doc = {
    version: '1.0',
    story_id: '1-x',
    base_branch: 'main',
    feature_branch: 'f',
    context_slice: { summary: 's', architectural_constraints: [] },
    targets: [{ name: 'all', path: '../programas/*' }],
    phases: [{ id: 'p', name: 'p', agent_role: 'trailblazer', file_affinity_group: 'g', allowed_files: [], instructions: 'x', acceptance_commands: [] }],
    quality_gates: { code_review: false, max_retries: 3 },
    documentation: { update_files: [], sync_back_to_plan: false },
  };
  assert.throws(() => validateHandoffObject(doc), (error: unknown) => error instanceof HandoffValidationError && /não aceita curingas/.test(error.issues.join('\n')));
});

interface Fixture {
  root: string;
  plan: string;
  programs: string;
}

/** plan + one code root (`programas/`, a git repo) holding two project folders. */
function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-wild-flow-'));
  const plan = path.join(root, 'plan');
  const programs = path.join(root, 'programas');
  for (const project of ['api', 'web']) {
    fs.mkdirSync(path.join(programs, project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(programs, project, 'src', 'x.js'), 'export const x = 0;\n');
  }
  git(programs, 'init', '-q', '-b', 'main');
  git(programs, 'add', '-A');
  git(programs, 'commit', '-q', '-m', 'init');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  return { root, plan, programs };
}

test('repos add "programas/*": the root becomes the Execution Plane, projects get no .trailspec of their own', { skip: !hasGit }, () => {
  const f = fixture();
  const pattern = path.join(f.programs, '*');
  const added = executeRepos({ action: 'add', paths: [pattern], cwd: f.plan });
  assert.deepEqual(added.initialized, [path.resolve(pattern)]);
  assert.equal(readTrailspecConfig(f.programs)?.role, 'execution-plane', 'the root owns .trailspec');
  assert.equal(readTrailspecConfig(path.join(f.programs, 'api')), null, 'projects inside do not');
  assert.equal(added.wildcards[0]!.matches.length, 2);
  assert.equal(path.resolve(f.plan, readTrailspecConfig(f.plan)!.code_repo!), path.resolve(pattern));

  // A project created later is picked up by the same pattern.
  fs.mkdirSync(path.join(f.programs, 'jobs'));
  assert.equal(executeRepos({ action: 'list', cwd: f.plan }).wildcards[0]!.matches.length, 3);

  // doctor and update treat the root as the repository.
  const doctor = executeDoctor({ dir: f.plan });
  assert.ok(doctor.checks.some((c) => c.id === 'code-repo' && c.level === 'ok' && /3 pasta/.test(c.message)), JSON.stringify(doctor.checks.filter((c) => c.id === 'code-repo')));
  const updated = executeUpdate({ dirs: [f.plan] });
  assert.ok(updated.repos.map((r) => path.resolve(r.dir)).includes(path.resolve(f.programs)));
  assert.equal(readTrailspecConfig(path.join(f.programs, 'api')), null, 'update does not touch the projects');

  assert.throws(() => executeRepos({ action: 'add', paths: [path.join(f.root, 'nada', '*')], cwd: f.plan }), /não encontrado/);
});

test('wildcard root: the planner is kept out of everything inside, the code agent may edit every project', { skip: !hasGit }, () => {
  const f = fixture();
  executeRepos({ action: 'add', paths: [path.join(f.programs, '*')], cwd: f.plan });
  const api = path.join(f.programs, 'api');
  const web = path.join(f.programs, 'web');

  withScratchTmp(f.root, () => {
    const planner = (p: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: p }, cwd: f.plan });
    assert.match(buildPreToolUseBlock(planner(path.join(api, 'src', 'x.js')), f.plan) ?? '', /só edita o repositório de planejamento/);
    const shell = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `echo x > ${path.join(web, 'src', 'x.js').replace(/\\/g, '/')}` }, cwd: f.plan });
    assert.match(buildPreToolUseBlock(shell, f.plan) ?? '', /não altera o repositório de código/);

    const code = (p: string, cwd: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: p }, cwd });
    assert.equal(buildPreToolUseBlock(code(path.join(web, 'src', 'x.js'), api), api), undefined, 'no story running: free');

    // A story running in one project turns the workspace guard on for the whole root.
    fs.mkdirSync(path.join(api, '.trailspec'), { recursive: true });
    fs.writeFileSync(path.join(api, '.trailspec', 'state.json'), '{}');
    for (const cwd of [api, web, f.programs]) {
      assert.equal(buildPreToolUseBlock(code(path.join(web, 'src', 'x.js'), cwd), cwd), undefined, `inside the root is fine from ${path.basename(cwd)}`);
      assert.match(buildPreToolUseBlock(code(path.join(f.plan, 'STATUS.md'), cwd), cwd) ?? '', /só altera o repositório de código/, `outside is blocked from ${path.basename(cwd)}`);
    }
  });
});

test('story over project folders of one wildcard root: scope is tracked inside each folder', { skip: !hasGit }, async () => {
  const f = fixture();
  executeRepos({ action: 'add', paths: [path.join(f.programs, '*')], cwd: f.plan });
  git(f.programs, 'add', '-A');
  git(f.programs, 'commit', '-q', '-m', 'trailspec');

  const story = path.join(f.plan, 'stories', '030-wild');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'business-spec.md'), '---\ntitle: W\nstatus: ready\n---\n# W\n');
  const phase = (id: string, repo: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    agent_role: 'trailblazer',
    file_affinity_group: id,
    allowed_files: ['src/x.js'],
    instructions: `do ${id}`,
    acceptance_commands: ['node -e "process.exit(0)"'],
    repo,
    ...extra,
  });
  fs.writeFileSync(
    path.join(story, 'handoff.yaml'),
    yaml.dump({
      version: '1.0',
      scope: 'files',
      story_id: '030-wild',
      base_branch: 'main',
      feature_branch: 'feat/030-wild',
      context_slice: { summary: 'W', architectural_constraints: ['ESM'] },
      targets: [
        { name: 'api', path: '../programas/api' },
        { name: 'web', path: '../programas/web' },
      ],
      phases: [phase('p-api', 'api'), phase('p-web', 'web')],
      quality_gates: { code_review: false, max_retries: 3 },
      documentation: { update_files: [], sync_back_to_plan: true },
    })
  );

  const api = path.join(f.programs, 'api');
  const web = path.join(f.programs, 'web');
  const started = startPhase({ storyPath: 'stories/030-wild', cwd: api });
  assert.equal(started.exitCode, 0, started.text);
  assert.ok(fs.existsSync(path.join(api, '.trailspec', 'state.json')), 'the ledger lives in the project folder');

  // A file outside allowed_files, inside the same project, is a scope violation.
  fs.writeFileSync(path.join(api, 'src', 'x.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(api, 'src', 'other.js'), 'x');
  const violated = await checkPhase({ cwd: api });
  assert.equal(violated.exitCode, 1);
  assert.match(violated.text, /ESCOPO VIOLADO/);
  assert.match(violated.text, /src\/other\.js/);
  fs.rmSync(path.join(api, 'src', 'other.js'));

  // Another project of the same git repository changing does not count against api.
  fs.writeFileSync(path.join(web, 'src', 'x.js'), 'export const x = 99;\n');
  const checked = await checkPhase({ cwd: api });
  assert.equal(checked.exitCode, 0, checked.text);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(api, '.trailspec', 'state.json'), 'utf8')).phases[0].files_changed, ['src/x.js']);

  const done = finishStory({ cwd: api });
  assert.equal(done.exitCode, 0, done.text);
  assert.ok(fs.existsSync(path.join(story, 'result.api.yaml')));
});
