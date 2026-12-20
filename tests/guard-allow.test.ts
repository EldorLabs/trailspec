import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeGuard } from '../src/commands/guard.js';
import { buildPreToolUseBlock } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { executeUpdate } from '../src/commands/update.js';
import { evaluateGuard, guardPolicy } from '../src/core/guard.js';
import { matchesAnyPattern } from '../src/core/path-glob.js';
import { readTrailspecConfig, writeTrailspecConfig } from '../src/core/template-installer.js';
import { evaluateWorkspaceGuard } from '../src/core/workspace-guard.js';

const base = path.join(os.tmpdir(), 'guard-allow-demo');
const plan = path.join(base, 'plan');
const code = path.join(base, 'code');
const home = path.join(base, 'home');
const tmp = path.join(base, 'tmp');

test('path globs: * stays in one segment, ** goes deep, a directory covers its contents', () => {
  const root = path.join(base, 'repo');
  const hit = (target: string, ...patterns: string[]) => matchesAnyPattern(target, root, patterns);
  assert.equal(hit(path.join(root, 'docs', 'a.md'), 'docs'), true, 'directory covers its contents');
  assert.equal(hit(path.join(root, 'docs', 'a', 'b.md'), 'docs/*'), true);
  assert.equal(hit(path.join(root, 'docs'), 'docs/*'), false, 'the directory itself is not one of its children');
  assert.equal(hit(path.join(root, 'src', 'a.md'), 'docs/**'), false);
  assert.equal(hit(path.join(base, 'shared', 'x', 'y.ts'), '../shared/**'), true, 'relative to the root');
  assert.equal(hit(path.join(base, 'sharedx', 'y.ts'), '../shared'), false, 'no prefix confusion');
  assert.equal(hit(path.join(root, 'a.md'), ''), false, 'empty pattern ignored');
  assert.equal(hit(path.join(base, 'other', 'a.md'), path.join(base, 'other')), true, 'absolute pattern');
});

test('guardPolicy: boolean and object forms', () => {
  assert.deepEqual(guardPolicy(null), { enabled: true, allow: [] });
  assert.deepEqual(guardPolicy({ guard: false }), { enabled: false, allow: [] });
  assert.deepEqual(guardPolicy({ guard: { allow: ['a', ' ', 'b/**'] } }), { enabled: true, allow: ['a', 'b/**'] });
});

test('plan guard: extra allowed paths unlock edits, shell writes and git, nothing else', () => {
  const ctx = { planRepo: plan, codeRepo: code, home, tmp, allow: ['../shared/**', '../code/docs'] };
  const edit = (p: string) => ({ tool_name: 'Edit', tool_input: { file_path: p }, cwd: plan });
  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: plan });

  assert.equal(evaluateGuard(edit(path.join(base, 'shared', 'api.md')), ctx).allow, true);
  assert.equal(evaluateGuard(edit(path.join(base, 'elsewhere', 'api.md')), ctx).allow, false);
  assert.equal(evaluateGuard(edit(path.join(code, 'src', 'a.ts')), ctx).allow, false, 'code repo stays blocked');
  assert.equal(evaluateGuard(edit(path.join(code, 'docs', 'a.md')), ctx).allow, true, 'but an allowed folder inside it is open');
  assert.equal(evaluateGuard(bash('echo x > ../code/docs/a.md'), ctx).allow, true);
  assert.equal(evaluateGuard(bash('echo x > ../code/src/a.md'), ctx).allow, false);
  assert.equal(evaluateGuard(bash('git -C ../shared commit -m x'), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git -C ../code commit -m x'), ctx).allow, false);
  assert.equal(evaluateGuard(bash('flutter build apk'), ctx).allow, false, 'build tools never get an exception');
  const denied = evaluateGuard(edit(path.join(base, 'elsewhere', 'api.md')), ctx);
  assert.match(denied.reason ?? '', /trailspec guard allow/);
});

test('workspace guard: extra allowed paths outside the code repo', () => {
  const ctx = { workspace: code, home, tmp, allow: ['../plan/stories/**'] };
  const edit = (p: string) => ({ tool_name: 'Edit', tool_input: { file_path: p }, cwd: code });
  assert.equal(evaluateWorkspaceGuard(edit(path.join(plan, 'stories', '001', 'result.yaml')), ctx).allow, true);
  assert.equal(evaluateWorkspaceGuard(edit(path.join(plan, 'STATUS.md')), ctx).allow, false);
  const shell = { tool_name: 'Bash', tool_input: { command: 'echo x > ../plan/stories/001/note.md' }, cwd: code };
  assert.equal(evaluateWorkspaceGuard(shell, ctx).allow, true);
});

test('guard command + hook: allow/remove/list persist in config and reach both planes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-guard-allow-'));
  const planDir = path.join(root, 'plan');
  const codeDir = path.join(root, 'code');
  const sharedDir = path.join(root, 'shared');
  executeInit({ role: 'control-plane', targetDir: planDir, codeRepo: codeDir, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: codeDir, planRepo: planDir, targets: ['claude'], adapter: 'claude' });

  const scratch = path.join(root, 'scratch');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch;
  try {
    const planEdit = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(sharedDir, 'api.md') }, cwd: planDir });
    assert.match(buildPreToolUseBlock(planEdit, planDir) ?? '', /só edita o repositório de planejamento/);

    const added = executeGuard({ action: 'allow', paths: ['../shared/**'], cwd: planDir });
    assert.deepEqual(added.changed, ['../shared/**']);
    assert.deepEqual(readTrailspecConfig(planDir)?.guard, { allow: ['../shared/**'] });
    assert.equal(buildPreToolUseBlock(planEdit, planDir), undefined, 'allowed now');
    assert.deepEqual(executeGuard({ action: 'allow', paths: ['../shared/**'], cwd: planDir }).changed, [], 'idempotent');

    // `update` keeps the list on the control plane; a re-run of init does so on the execution plane.
    executeUpdate({ dirs: [planDir] });
    assert.deepEqual(readTrailspecConfig(planDir)?.guard, { allow: ['../shared/**'] });

    executeGuard({ action: 'allow', paths: ['../plan/stories/**'], cwd: codeDir });
    executeInit({ role: 'execution-plane', targetDir: codeDir, planRepo: planDir, targets: ['claude'], adapter: 'claude' });
    assert.deepEqual(readTrailspecConfig(codeDir)?.guard, { allow: ['../plan/stories/**'] }, 'init keeps guard.allow');

    fs.writeFileSync(path.join(codeDir, '.trailspec', 'state.json'), '{}');
    const codeEdit = (p: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: p }, cwd: codeDir });
    assert.equal(buildPreToolUseBlock(codeEdit(path.join(planDir, 'stories', '1', 'r.yaml')), codeDir), undefined);
    assert.match(buildPreToolUseBlock(codeEdit(path.join(planDir, 'STATUS.md')), codeDir) ?? '', /só altera o repositório de código/);

    const doctor = executeDoctor({ dir: planDir });
    assert.ok(doctor.checks.some((c) => /\.\.\/shared\/\*\*/.test(c.message)), 'doctor shows the extra paths');

    const removed = executeGuard({ action: 'remove', paths: ['../shared/**'], cwd: planDir });
    assert.deepEqual(removed.allow, []);
    assert.equal(readTrailspecConfig(planDir)?.guard, undefined, 'empty list drops the key');
    assert.match(buildPreToolUseBlock(planEdit, planDir) ?? '', /só edita o repositório de planejamento/);

    // guard: false stays off and the allow list never turns it back on.
    const config = readTrailspecConfig(planDir)!;
    writeTrailspecConfig(planDir, { ...config, guard: false });
    executeGuard({ action: 'allow', paths: ['x'], cwd: planDir });
    assert.equal(readTrailspecConfig(planDir)?.guard, false);
    assert.throws(() => executeGuard({ action: 'allow', paths: [], cwd: planDir }));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
