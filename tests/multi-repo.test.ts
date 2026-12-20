import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { executeRepos } from '../src/commands/repos.js';
import { checkPhase, finishStory, startPhase } from '../src/commands/phase.js';
import { executeInit } from '../src/commands/init.js';
import { executeUpdate } from '../src/commands/update.js';
import { buildPreToolUseBlock } from '../src/commands/hook.js';
import { HandoffValidationError, validateHandoffObject } from '../src/core/handoff-validator.js';
import { codeRepoList } from '../src/core/code-repos.js';
import { pickTarget, sliceHandoff } from '../src/core/targets.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';
import type { HandoffContract } from '../src/core/types.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
};

const phase = (id: string, repo: string | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  name: id,
  agent_role: 'trailblazer',
  file_affinity_group: id,
  allowed_files: ['src/x.js'],
  instructions: `do ${id}`,
  acceptance_commands: ['node -e "process.exit(0)"'],
  ...(repo ? { repo } : {}),
  ...extra,
});

const handoffDoc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: '1.0',
  story_id: '020-multi',
  base_branch: 'main',
  feature_branch: 'feat/020-multi',
  context_slice: { summary: 'Multi', architectural_constraints: ['ESM'] },
  targets: [
    { name: 'api', path: '../api' },
    { name: 'web', path: '../web', feature_branch: 'feat/020-web' },
  ],
  phases: [phase('p-api', 'api'), phase('p-web', 'web', { depends_on: ['p-api'] })],
  quality_gates: { code_review: false, max_retries: 3 },
  documentation: { update_files: [], sync_back_to_plan: true },
  ...over,
});

const issuesOf = (doc: unknown): string => {
  try {
    validateHandoffObject(doc);
    return '';
  } catch (error) {
    assert.ok(error instanceof HandoffValidationError);
    return error.issues.join('\n');
  }
};

test('handoff validator: targets, phase.repo and per-repo file affinity', () => {
  const ok = validateHandoffObject(handoffDoc());
  assert.equal(ok.targets?.length, 2);
  assert.equal(ok.target_repo, '../api', 'first target stands in for target_repo');
  assert.equal(ok.phases[1]!.repo, 'web');

  assert.match(issuesOf(handoffDoc({ phases: [phase('a', undefined), phase('b', 'web')] })), /repo é obrigatório/);
  assert.match(issuesOf(handoffDoc({ phases: [phase('a', 'nope')] })), /não existe em targets/);
  assert.match(issuesOf(handoffDoc({ targets: [{ name: 'x', path: 'a' }, { name: 'x', path: 'b' }], phases: [phase('a', 'x')] })), /duplicado/);
  assert.match(issuesOf(handoffDoc({ targets: [] })), /targets/);
  assert.match(issuesOf(handoffDoc({ targets: undefined, target_repo: '../api', phases: [phase('a', 'api')] })), /só vale quando/);
  assert.match(issuesOf(handoffDoc({ targets: undefined, target_repo: undefined })), /target_repo/);

  // A single target needs no `repo` on the phases.
  const single = validateHandoffObject(handoffDoc({ targets: [{ name: 'api', path: '../api' }], phases: [phase('a', undefined)] }));
  assert.equal(single.phases[0]!.repo, 'api');

  // Strict scope: the same relative file in two repositories is fine, in one repository it is not.
  const strict = { scope: 'files', phases: [phase('p-api', 'api'), phase('p-web', 'web')] };
  assert.equal(issuesOf(handoffDoc(strict)), '');
  assert.match(issuesOf(handoffDoc({ scope: 'files', phases: [phase('p1', 'api'), phase('p2', 'api')] })), /File-Affinity/);

  // Single-repo handoffs are untouched.
  assert.equal(issuesOf(handoffDoc({ targets: undefined, target_repo: '../code', phases: [phase('a', undefined)] })), '');
});

test('slice and pick: one repository at a time, cross-repo ordering left to phase start', () => {
  const handoff = validateHandoffObject(handoffDoc()) as HandoffContract;
  const resolvePath = (raw: string): string => path.resolve(os.tmpdir(), 'multi-pick', 'plan', raw);
  const web = pickTarget(handoff, { repoName: 'web', resolvePath });
  const slice = sliceHandoff(handoff, web);
  assert.deepEqual(slice.phases.map((p) => p.id), ['p-web']);
  assert.equal(slice.phases[0]!.depends_on, undefined, 'the dependency on the api phase is not a local one');
  assert.equal(slice.feature_branch, 'feat/020-web');
  assert.equal(slice.base_branch, 'main');
  assert.equal(slice.target_name, 'web');
  assert.equal(slice.targets, undefined);

  const inApi = path.resolve(os.tmpdir(), 'multi-pick', 'api', 'src');
  assert.equal(pickTarget(handoff, { cwd: inApi, resolvePath }).name, 'api');
  assert.throws(() => pickTarget(handoff, { cwd: os.tmpdir(), resolvePath }), /mais de um repositório/);
  assert.throws(() => pickTarget(handoff, { repoName: 'x', resolvePath }), /não existe nesta história/);
});

interface Fixture {
  root: string;
  plan: string;
  api: string;
  web: string;
}

function makeRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'export const x = 0;\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-multi-'));
  const plan = path.join(root, 'plan');
  const api = path.join(root, 'api');
  const web = path.join(root, 'web');
  makeRepo(api);
  makeRepo(web);
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  // `repos add` links both and sets up their Execution Plane.
  executeRepos({ action: 'add', paths: [api, web], cwd: plan });
  for (const dir of [api, web]) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'trailspec');
  }
  const story = path.join(plan, 'stories', '020-multi');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'business-spec.md'), '---\ntitle: Multi\nstatus: ready\n---\n# Multi\n');
  fs.writeFileSync(path.join(story, 'handoff.yaml'), yaml.dump(handoffDoc()));
  return { root, plan, api, web };
}

test('repos command: add/list/remove keep config, init the code repos and feed update', { skip: !hasGit }, () => {
  const f = fixture();
  const config = readTrailspecConfig(f.plan)!;
  assert.deepEqual(codeRepoList(config).map((p) => path.resolve(f.plan, p)), [path.resolve(f.api), path.resolve(f.web)]);
  assert.ok(codeRepoList(config).every((p) => !path.isAbsolute(p)), 'links are stored relative to the plan');
  assert.equal(path.resolve(f.plan, config.code_repo!), path.resolve(f.api), 'first stays in code_repo for older versions');
  for (const dir of [f.api, f.web]) {
    const code = readTrailspecConfig(dir)!;
    assert.equal(code.role, 'execution-plane');
    assert.equal(path.resolve(dir, code.plan_repo!), path.resolve(f.plan));
  }

  const again = executeRepos({ action: 'add', paths: [f.api], cwd: f.plan });
  assert.deepEqual(again.changed, [], 'idempotent');
  assert.throws(() => executeRepos({ action: 'add', paths: [path.join(f.root, 'missing')], cwd: f.plan }), /não encontrado/);
  assert.throws(() => executeRepos({ action: 'list', cwd: f.root }), /planejamento/);

  // update from the plan reaches every linked repository.
  const updated = executeUpdate({ dirs: [f.plan] });
  const dirs = updated.repos.map((r) => path.resolve(r.dir));
  assert.ok(dirs.includes(path.resolve(f.api)) && dirs.includes(path.resolve(f.web)));

  // The planner guard protects all of them.
  const scratch = path.join(f.root, 'scratch');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch;
  try {
    for (const dir of [f.api, f.web]) {
      const edit = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `echo x > ${path.join(dir, 'src', 'x.js').replace(/\\/g, '/')}` }, cwd: f.plan });
      assert.match(buildPreToolUseBlock(edit, f.plan) ?? '', /não altera o repositório de código/);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const removed = executeRepos({ action: 'remove', paths: [f.web], cwd: f.plan });
  assert.deepEqual(removed.repos.map((p) => path.resolve(p)), [path.resolve(f.api)]);
  assert.equal(readTrailspecConfig(f.plan)!.code_repos, undefined, 'a single repository goes back to code_repo only');
});

test('multi-repo story: each repo has its ledger, the web phase waits for the api phase, results aggregate', { skip: !hasGit }, async () => {
  const f = fixture();
  const story = 'stories/020-multi';

  // From the plan (or anywhere outside the targets) the repository must be named.
  assert.throws(() => startPhase({ storyPath: story, cwd: f.plan }), /mais de um repositório/);

  // The web phase cannot start before the api phase passed.
  const early = startPhase({ storyPath: story, cwd: f.web });
  assert.equal(early.exitCode, 1);
  assert.match(early.text, /espera por: p-api \(api\)/);

  // api: the code session inside the api repo picks it up on its own.
  const apiStart = startPhase({ storyPath: story, cwd: f.api });
  assert.equal(apiStart.exitCode, 0);
  assert.match(apiStart.text, /FASE 1\/1: p-api/);
  assert.ok(fs.existsSync(path.join(f.api, '.trailspec', 'state.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.api, '.trailspec', 'state.json'), 'utf8')).target_name, 'api');
  assert.equal(fs.existsSync(path.join(f.web, '.trailspec', 'state.json')), false, 'waiting left no ledger in web');

  fs.writeFileSync(path.join(f.api, 'src', 'x.js'), 'export const x = 1;\n');
  const checked = await checkPhase({ cwd: f.api });
  assert.equal(checked.exitCode, 0, checked.text);

  // Now the web phase may start, on its own branch name.
  const webStart = startPhase({ storyPath: story, cwd: f.web });
  assert.equal(webStart.exitCode, 0, webStart.text);
  assert.match(webStart.text, /feat\/020-web/);

  const apiDone = finishStory({ cwd: f.api });
  assert.equal(apiDone.exitCode, 0, apiDone.text);
  assert.ok(fs.existsSync(path.join(f.plan, story, 'result.api.yaml')));
  assert.equal(fs.existsSync(path.join(f.plan, story, 'result.yaml')), false, 'not aggregated until every repository finished');

  fs.writeFileSync(path.join(f.web, 'src', 'x.js'), 'export const x = 2;\n');
  assert.equal((await checkPhase({ cwd: f.web })).exitCode, 0);
  const webDone = finishStory({ cwd: f.web });
  assert.equal(webDone.exitCode, 0, webDone.text);
  assert.ok(fs.existsSync(path.join(f.plan, story, 'result.web.yaml')));
  const aggregate = yaml.load(fs.readFileSync(path.join(f.plan, story, 'result.yaml'), 'utf8')) as { status: string; repos: Array<{ name: string }> };
  assert.equal(aggregate.status, 'completed');
  assert.deepEqual(aggregate.repos.map((r) => r.name), ['api', 'web']);

  const archMap = fs.readFileSync(path.join(f.plan, 'architecture-map.md'), 'utf8');
  assert.match(archMap, /Entrega 020-multi \(api\)/);
  assert.match(archMap, /Entrega 020-multi \(web\)/);
});
