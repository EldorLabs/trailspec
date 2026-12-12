import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPreToolUseBlock, buildUserPromptContext } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { TRAILSPEC_GUARD_HOOK_COMMAND, ensureClaudeHooks } from '../src/core/claude-hooks.js';
import { evaluateGuard, type GuardContext, type GuardInput } from '../src/core/guard.js';
import { writeTrailspecConfig } from '../src/core/template-installer.js';

function workspace(): { root: string; plan: string; code: string; ctx: GuardContext } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-guard-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  fs.mkdirSync(plan);
  fs.mkdirSync(code);
  return { root, plan, code, ctx: { planRepo: plan, codeRepo: code, home: path.join(root, 'home'), tmp: path.join(root, 'tmp') } };
}

const bash = (command: string, cwd: string): GuardInput => ({ tool_name: 'Bash', tool_input: { command }, cwd });
const q = (p: string): string => `"${p}"`;

test('guard: file edits are allowed in the plan repo and ~/.claude, blocked elsewhere', () => {
  const { plan, code, root, ctx } = workspace();
  const edit = (file: string): GuardInput => ({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: plan });
  assert.equal(evaluateGuard(edit(path.join(plan, 'stories', 'a.md')), ctx).allow, true);
  assert.equal(evaluateGuard(edit(path.join(root, 'home', '.claude', 'memory', 'x.md')), ctx).allow, true);
  const blocked = evaluateGuard(edit(path.join(code, 'lib', 'main.dart')), ctx);
  assert.equal(blocked.allow, false);
  assert.match(blocked.reason ?? '', /sessão de código/);
  assert.equal(evaluateGuard({ tool_name: 'Write', tool_input: { file_path: '../code/a.txt' }, cwd: plan }, ctx).allow, false);
});

test('guard: git reads are allowed anywhere, writes only inside the plan repo', () => {
  const { plan, code, ctx } = workspace();
  assert.equal(evaluateGuard(bash('git status', code), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git log --oneline -5', code), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git branch -a', code), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git worktree list', code), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git commit -m "docs: update"', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('git push origin main', plan), ctx).allow, true);

  assert.equal(evaluateGuard(bash('git commit -m x', code), ctx).allow, false);
  assert.equal(evaluateGuard(bash(`git -C ${q(code)} merge develop`, plan), ctx).allow, false);
  assert.equal(evaluateGuard(bash(`cd ${q(code)} && git push`, plan), ctx).allow, false);
  assert.equal(evaluateGuard(bash('git branch -D old', code), ctx).allow, false);
  assert.equal(evaluateGuard(bash('git worktree prune', code), ctx).allow, false);
  assert.equal(evaluateGuard(bash('git checkout -b fix', code), ctx).allow, false);
});

test('guard: gh pull requests and releases are the code session job; reading is fine', () => {
  const { plan, ctx } = workspace();
  assert.equal(evaluateGuard(bash('gh pr view 85', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('gh pr checks 85', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('gh run view 123', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('gh repo view EldorLabs/taskids-plan', plan), ctx).allow, true);
  for (const cmd of ['gh pr create --fill', 'gh pr merge 85 --squash', 'gh release create v1', 'gh workflow run ci.yml', 'gh run rerun 9']) {
    const decision = evaluateGuard(bash(cmd, plan), ctx);
    assert.equal(decision.allow, false, cmd);
    assert.match(decision.reason ?? '', /sessão de código/);
  }
});

test('guard: build and device tools belong to the code session', () => {
  const { plan, ctx } = workspace();
  for (const cmd of ['flutter test', './gradlew assembleRelease', 'adb install app.apk', 'emulator -avd Pixel', 'cd x && flutter build appbundle']) {
    assert.equal(evaluateGuard(bash(cmd, plan), ctx).allow, false, cmd);
  }
  assert.equal(evaluateGuard(bash('trailspec status', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('npm run build', plan), ctx).allow, true);
});

test('guard: file mutations and redirects into the code repo are blocked', () => {
  const { plan, code, root, ctx } = workspace();
  assert.equal(evaluateGuard(bash(`rm -rf ${q(path.join(code, 'build'))}`, plan), ctx).allow, false);
  assert.equal(evaluateGuard(bash(`echo hi > ${q(path.join(code, 'a.txt'))}`, plan), ctx).allow, false);
  assert.equal(evaluateGuard(bash(`mv ${q(path.join(plan, 'a.aab'))} ${q(path.join(code, 'a.aab'))}`, plan), ctx).allow, false);
  // reading the code repo, and moving things between plan and a third folder, stay allowed
  assert.equal(evaluateGuard(bash(`ls ${q(code)}`, plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash(`grep -rn TODO ${q(code)}`, plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash(`mv ${q(path.join(plan, 'a.aab'))} ${q(path.join(root, 'artifacts', 'a.aab'))}`, plan), ctx).allow, true);
});

test('guard: fails open on unknown tools, empty or broken input', () => {
  const { plan, ctx } = workspace();
  assert.equal(evaluateGuard({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' }, cwd: plan }, ctx).allow, true);
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: {}, cwd: plan }, ctx).allow, true);
  assert.equal(evaluateGuard(bash('git commit -m "unterminated', plan), ctx).allow, true);
  assert.equal(evaluateGuard(bash('cd $SOMEWHERE && git commit -m x', plan), ctx).allow, true);
  assert.equal(evaluateGuard({} as GuardInput, ctx).allow, true);
});

test('hook: only blocks inside a control plane, and can be turned off', () => {
  const { plan, code, root } = workspace();
  const raw = JSON.stringify(bash('git commit -m x', code));
  // no control plane around the cwd: nothing to protect
  assert.equal(buildPreToolUseBlock(raw, root), undefined);

  writeTrailspecConfig(plan, { version: '1.0', role: 'control-plane', code_repo: code });
  const inPlan = JSON.stringify({ ...bash('git commit -m x', code), cwd: plan });
  // the planner cwd is in the plan repo; the command targets the code repo through `git -C`
  const viaDashC = JSON.stringify(bash(`git -C ${q(code)} commit -m x`, plan));
  assert.match(buildPreToolUseBlock(viaDashC, plan) ?? '', /sessão de código/);
  assert.equal(buildPreToolUseBlock(inPlan, plan), undefined, 'git in the plan cwd is the plan repo');

  process.env.TRAILSPEC_GUARD = 'off';
  try {
    assert.equal(buildPreToolUseBlock(viaDashC, plan), undefined);
  } finally {
    delete process.env.TRAILSPEC_GUARD;
  }

  writeTrailspecConfig(plan, { version: '1.0', role: 'control-plane', code_repo: code, guard: false });
  assert.equal(buildPreToolUseBlock(viaDashC, plan), undefined);
  assert.equal(buildPreToolUseBlock('not json', plan), undefined);
});

test('init registers the guard hook once, keeping the user hooks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-guard-settings-'));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(
    path.join(dir, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } })
  );
  ensureClaudeHooks(dir);
  assert.equal(ensureClaudeHooks(dir), 'unchanged');
  const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')) as {
    hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }> };
  };
  const commands = settings.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
  assert.deepEqual(commands, ['echo mine', TRAILSPEC_GUARD_HOOK_COMMAND]);
});

test('hook nudges the navigator skill until a planner skill shows up in the transcript', () => {
  const plan = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-nudge-'));
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  const transcript = path.join(plan, 'session.jsonl');
  const ask = (session: string): string =>
    buildUserPromptContext(JSON.stringify({ prompt: 'o que falta fazer agora?', session_id: session, transcript_path: transcript }), plan);

  fs.writeFileSync(transcript, '{"type":"user"}\n');
  assert.match(ask('a'), /skill `navigator` ainda não foi carregada/);
  assert.match(ask('a'), /skill `navigator` ainda não foi carregada/);
  assert.match(ask('a'), /skill `navigator` ainda não foi carregada/);
  assert.doesNotMatch(ask('a'), /ainda não foi carregada/, 'stops after three nudges');

  fs.writeFileSync(transcript, '{"name":"Skill","input":{"skill":"scout"}}\n');
  assert.doesNotMatch(ask('b'), /ainda não foi carregada/, 'a loaded planner skill silences it');

  assert.doesNotMatch(
    buildUserPromptContext(JSON.stringify({ prompt: 'o que falta fazer agora?', session_id: 'c' }), plan),
    /ainda não foi carregada/,
    'no transcript, no nudge'
  );
});
