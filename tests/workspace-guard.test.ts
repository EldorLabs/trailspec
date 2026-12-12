import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPreToolUseBlock } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { executeDoctor } from '../src/commands/doctor.js';
import { evaluateWorkspaceGuard } from '../src/core/workspace-guard.js';

const ws = path.join(os.tmpdir(), 'ws-guard-demo', 'app');
const ctx = { workspace: ws, home: path.join(os.tmpdir(), 'ws-guard-home'), tmp: path.join(os.tmpdir(), 'ws-guard-tmp') };
const file = (tool: string, p: string) => ({ tool_name: tool, tool_input: { file_path: p }, cwd: ws });
const shell = (command: string, cwd = ws) => ({ tool_name: 'Bash', tool_input: { command }, cwd });

test('file edits: inside the workspace yes, outside (the plan repo, other projects) no', () => {
  assert.equal(evaluateWorkspaceGuard(file('Edit', path.join(ws, 'lib', 'a.dart')), ctx).allow, true);
  assert.equal(evaluateWorkspaceGuard(file('Write', path.join(ws, '..', 'plan', 'STATUS.md')), ctx).allow, false);
  assert.equal(evaluateWorkspaceGuard(file('Write', path.join(os.tmpdir(), 'ws-guard-other', 'x.md')), ctx).allow, false);
  assert.equal(evaluateWorkspaceGuard(file('Write', path.join(ctx.tmp, 'scratch.txt')), ctx).allow, true);
  const denied = evaluateWorkspaceGuard(file('Edit', path.join(ws, '..', 'plan', 'a.md')), ctx);
  assert.match(denied.reason ?? '', /só altera o repositório de código/);
});

test('shell: writes outside the workspace are blocked, reads and inside writes are not', () => {
  assert.equal(evaluateWorkspaceGuard(shell('flutter test && git status && rm -rf build'), ctx).allow, true);
  assert.equal(evaluateWorkspaceGuard(shell('cat ../plan/STATUS.md'), ctx).allow, true, 'reading is fine');
  assert.equal(evaluateWorkspaceGuard(shell('cp ../plan/template.md ./docs/template.md'), ctx).allow, true, 'only the destination counts');
  assert.equal(evaluateWorkspaceGuard(shell('cp ./docs/a.md ../plan/a.md'), ctx).allow, false);
  assert.equal(evaluateWorkspaceGuard(shell('rm -rf ../plan/stories'), ctx).allow, false);
  assert.equal(evaluateWorkspaceGuard(shell('echo x > ../plan/note.md'), ctx).allow, false);
  assert.equal(evaluateWorkspaceGuard(shell('echo x > /dev/null 2>&1'), ctx).allow, true);
  assert.equal(evaluateWorkspaceGuard(shell('cd .. && touch plan.txt'), ctx).allow, false, 'cd is tracked');
  assert.equal(evaluateWorkspaceGuard(shell('echo "$(("'), ctx).allow, true, 'fails open on odd input');
});

test('hook: active only while a story runs, and only in the code repo; the off switches work', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-wsg-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  const edit = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(plan, 'STATUS.md') }, cwd: code });

  // The temp dir is always allowed; point it somewhere else so the plan repo (also in temp) counts as outside.
  const scratch = path.join(root, 'scratch');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch;
  try {
    assert.equal(buildPreToolUseBlock(edit, code), undefined, 'no story running: free');
    fs.writeFileSync(path.join(code, '.trailspec', 'state.json'), '{}');
    assert.match(buildPreToolUseBlock(edit, code) ?? '', /só altera o repositório de código/);
    const inside = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(code, 'a.js') }, cwd: code });
    assert.equal(buildPreToolUseBlock(inside, code), undefined);

    process.env.TRAILSPEC_GUARD = 'off';
    assert.equal(buildPreToolUseBlock(edit, code), undefined);
    delete process.env.TRAILSPEC_GUARD;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('init installs only the guard hook in the code repo, and doctor checks it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-wsg2-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  const settings = JSON.parse(fs.readFileSync(path.join(code, '.claude', 'settings.json'), 'utf8')) as { hooks: Record<string, unknown> };
  assert.deepEqual(Object.keys(settings.hooks), ['PreToolUse']);
  assert.equal(executeDoctor({ dir: code, silent: true }).checks.find((c) => c.id === 'hook')!.level, 'ok');

  fs.rmSync(path.join(code, '.claude', 'settings.json'));
  assert.equal(executeDoctor({ dir: code, silent: true }).checks.find((c) => c.id === 'hook')!.level, 'warn');
  assert.equal(executeDoctor({ dir: code, silent: true, fix: true }).checks.find((c) => c.id === 'hook')!.level, 'ok');
});
