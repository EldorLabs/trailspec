import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeInit } from '../src/commands/init.js';

const hasGit = spawnSync('git', ['--version']).status === 0;

function tmp(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-${name}-`));
}

function gitInit(dir: string): void {
  spawnSync('git', ['init', '-q'], { cwd: dir });
}

/** True when git would ignore `file` (relative to `dir`). */
function ignored(dir: string, file: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', file], { cwd: dir }).status === 0;
}

const gitignore = (dir: string): string => fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');

test('control plane: only temporary .trailspec files are ignored, config travels with git', { skip: !hasGit }, () => {
  const plan = tmp('plan');
  gitInit(plan);
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });

  assert.ok(!/^\.trailspec\/?$/m.test(gitignore(plan)), 'whole folder must not be ignored');
  assert.equal(ignored(plan, '.trailspec/config.yaml'), false);
  assert.equal(ignored(plan, '.trailspec/migration-plan.yaml'), false);
  assert.equal(ignored(plan, '.trailspec/migration-state.json'), false);
  for (const temp of ['.trailspec/index.db', '.trailspec/index.db-wal', '.trailspec/hook-state.json', '.trailspec/backup.zip', '.trailspec/logs/run.txt', '.trailspec/agent.log']) {
    assert.equal(ignored(plan, temp), true, temp);
  }
});

test('control plane gitignore is idempotent and keeps the user lines and line endings', () => {
  const plan = tmp('plan-keep');
  fs.writeFileSync(path.join(plan, '.gitignore'), 'node_modules/\r\n.env\r\n');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  const first = gitignore(plan);
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  assert.equal(gitignore(plan), first, 'a second init changes nothing');
  assert.ok(first.startsWith('node_modules/\r\n.env\r\n'));
  assert.ok(first.includes('.trailspec/index.db\r\n'));
  assert.equal(first.split('.trailspec/index.db\r\n').length, 2, 'no duplicates');
});

test('doctor warns about a legacy whole-folder ignore and --fix migrates it', { skip: !hasGit }, () => {
  const plan = tmp('plan-legacy');
  gitInit(plan);
  fs.writeFileSync(path.join(plan, '.gitignore'), 'node_modules/\n.trailspec/\nsecrets.txt\n');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  // a plain re-init respects the existing line
  assert.match(gitignore(plan), /^\.trailspec\/$/m);

  const before = executeDoctor({ dir: plan, silent: true });
  const check = before.checks.find((c) => c.id === 'gitignore')!;
  assert.equal(check.level, 'warn');
  assert.equal(check.fixable, true);

  const after = executeDoctor({ dir: plan, silent: true, fix: true });
  assert.equal(after.checks.find((c) => c.id === 'gitignore')!.level, 'ok');
  const text = gitignore(plan);
  assert.ok(!/^\.trailspec\/?$/m.test(text));
  assert.ok(text.includes('node_modules/') && text.includes('secrets.txt'), 'user lines kept');
  assert.equal(ignored(plan, '.trailspec/config.yaml'), false);
  assert.equal(ignored(plan, '.trailspec/index.db'), true);
});

test('execution plane keeps ignoring the whole .trailspec folder', () => {
  const plan = tmp('plan-x');
  const code = tmp('code-x');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  assert.match(gitignore(code), /^\.trailspec\/$/m);
  const gi = executeDoctor({ dir: code, silent: true }).checks.find((c) => c.id === 'gitignore')!;
  assert.equal(gi.level, 'ok');
});

test('doctor warns about loose .md files in .claude/skills that Claude Code ignores', () => {
  const plan = tmp('plan-loose');
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  assert.equal(executeDoctor({ dir: plan, silent: true }).checks.some((c) => c.id === 'loose-skills'), false);
  fs.writeFileSync(path.join(plan, '.claude', 'skills', 'po.md'), '# Papel: PO\n');
  const check = executeDoctor({ dir: plan, silent: true }).checks.find((c) => c.id === 'loose-skills')!;
  assert.equal(check.level, 'warn');
  assert.match(check.message, /po\.md/);
  assert.equal(check.fixable, false);
});
