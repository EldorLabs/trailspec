import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeInit } from '../src/commands/init.js';
import { executionPlaneNotice } from '../src/core/setup-notice.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (dir: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
};

function codeRepo(withCommit: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-notice-code-'));
  git(dir, 'init', '-q');
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

function plan(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-notice-plan-'));
  executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
  return dir;
}

const init = (code: string, planDir: string): ReturnType<typeof executeInit> =>
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: planDir, targets: ['claude'], adapter: 'claude' });

test('notice lists what init added to an existing repo and how to commit only that', { skip: !hasGit }, () => {
  const code = codeRepo(true);
  const notice = executionPlaneNotice(init(code, plan()));
  assert.ok(notice, 'expected a notice');
  assert.match(notice!, /CLAUDE\.md/);
  assert.match(notice!, /\.claude/);
  assert.match(notice!, /git switch -c chore\/trailspec-setup/);
  assert.match(notice!, /git add /);
  assert.doesNotMatch(notice!, /pubspec/);
});

test('notice warns about other work in the same folder and avoids add -A / switching branches', { skip: !hasGit }, () => {
  const code = codeRepo(true);
  fs.writeFileSync(path.join(code, 'pubspec.yaml'), 'name: app\nversion: 2\n'); // someone else's change
  const notice = executionPlaneNotice(init(code, plan()));
  assert.ok(notice);
  assert.match(notice!, /pubspec\.yaml/);
  assert.match(notice!, /git add -A/);
  assert.doesNotMatch(notice!, /git switch -c/);
  assert.match(notice!, /git commit -m "chore: install Trailspec" -- /);
});

test('no notice for a brand-new repo, a non-git folder, or when nothing changed', { skip: !hasGit }, () => {
  const planDir = plan();
  assert.equal(executionPlaneNotice(init(codeRepo(false), planDir)), undefined);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-notice-plain-'));
  assert.equal(executionPlaneNotice(init(plain, planDir)), undefined);

  const code = codeRepo(true);
  init(code, planDir);
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'chore: install Trailspec');
  assert.equal(executionPlaneNotice(init(code, planDir)), undefined, 'second init changes nothing');
});
