import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeInit } from '../src/commands/init.js';
import { executeUpdate, scanForTrailspecRepos } from '../src/commands/update.js';
import { listRegisteredRepos } from '../src/core/registry.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';

const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-upd-${name}-`));

function pair(): { plan: string; code: string } {
  const plan = tmp('plan');
  const code = tmp('code');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  return { plan, code };
}

test('update refreshes stale skills, instructions and hooks in the plan and its linked code repo', () => {
  const { plan, code } = pair();
  fs.writeFileSync(path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md'), 'velha\n');
  fs.writeFileSync(path.join(code, '.claude', 'skills', 'trailblazer', 'SKILL.md'), 'velha\n');
  fs.writeFileSync(path.join(plan, '.claude', 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(plan, 'CLAUDE.md'), '# meu projeto\n');

  const result = executeUpdate({ dirs: [plan], silent: true, cwd: plan });
  assert.equal(result.repos.length, 2, 'plan + linked code repo');
  const planRes = result.repos.find((r) => r.dir === path.resolve(plan))!;
  assert.equal(planRes.outcome, 'updated');
  assert.ok(planRes.changes.includes('.claude/skills/navigator/SKILL.md'));
  assert.ok(planRes.changes.includes('.claude/settings.json'));
  assert.ok(planRes.changes.includes('CLAUDE.md'));
  const codeRes = result.repos.find((r) => r.dir === path.resolve(code))!;
  assert.ok(codeRes.changes.includes('.claude/skills/trailblazer/SKILL.md'));

  assert.match(fs.readFileSync(path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md'), 'utf8'), /Navigator/);
  assert.match(fs.readFileSync(path.join(plan, 'CLAUDE.md'), 'utf8'), /# meu projeto/, 'user content kept');
  assert.match(fs.readFileSync(path.join(plan, '.claude', 'settings.json'), 'utf8'), /PreToolUse/);
});

test('update is idempotent and keeps the config of the execution plane', () => {
  const { plan, code } = pair();
  const configPath = path.join(code, '.trailspec', 'config.yaml');
  fs.appendFileSync(configPath, 'custom_note: keep-me\n');
  const first = executeUpdate({ dirs: [plan], silent: true, cwd: plan });
  assert.ok(first.repos.every((r) => r.outcome === 'current' || r.outcome === 'updated'));
  const second = executeUpdate({ dirs: [plan], silent: true, cwd: plan });
  assert.ok(second.repos.every((r) => r.outcome === 'current'), JSON.stringify(second.repos));
  assert.match(fs.readFileSync(configPath, 'utf8'), /custom_note: keep-me/);
  assert.equal(readTrailspecConfig(code)?.role, 'execution-plane');
});

test('update --dry-run reports without touching anything', () => {
  const { plan } = pair();
  const skill = path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md');
  fs.writeFileSync(skill, 'velha\n');
  const result = executeUpdate({ dirs: [plan], dryRun: true, silent: true, cwd: plan });
  assert.equal(result.repos.find((r) => r.dir === path.resolve(plan))!.outcome, 'updated');
  assert.equal(fs.readFileSync(skill, 'utf8'), 'velha\n');
});

test('update --all uses the registry written by init; --scan finds and registers repos', () => {
  const { plan, code } = pair();
  const registered = listRegisteredRepos();
  assert.ok(registered.includes(path.resolve(plan)) && registered.includes(path.resolve(code)));
  fs.writeFileSync(path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md'), 'velha\n');
  const all = executeUpdate({ all: true, silent: true });
  assert.ok(all.repos.some((r) => r.dir === path.resolve(plan) && r.outcome === 'updated'));

  const root = tmp('scan');
  const nested = path.join(root, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  executeInit({ role: 'control-plane', targetDir: nested, targets: ['claude'], adapter: 'claude' });
  assert.deepEqual(scanForTrailspecRepos(root), [nested]);
  const scanned = executeUpdate({ scan: root, silent: true });
  assert.equal(scanned.repos.length, 1);
});

test('update skips folders that are not Trailspec repos and forgets deleted ones', () => {
  const plain = tmp('plain');
  const result = executeUpdate({ dirs: [plain], silent: true, cwd: plain });
  assert.equal(result.repos[0]!.outcome, 'skipped');

  const gone = tmp('gone');
  executeInit({ role: 'control-plane', targetDir: gone, targets: ['claude'], adapter: 'claude' });
  fs.rmSync(gone, { recursive: true, force: true });
  const all = executeUpdate({ all: true, silent: true });
  assert.ok(all.repos.some((r) => r.dir === path.resolve(gone) && r.outcome === 'missing'));
  assert.ok(!listRegisteredRepos().includes(path.resolve(gone)));
});

test('update works from the code repo and from a subfolder, always reaching the linked plan', () => {
  const { plan, code } = pair();
  fs.writeFileSync(path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md'), 'velha\n');
  const sub = path.join(code, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const result = executeUpdate({ silent: true, cwd: sub });
  assert.deepEqual(result.repos.map((r) => r.dir).sort(), [path.resolve(code), path.resolve(plan)].sort());
  assert.match(fs.readFileSync(path.join(plan, '.claude', 'skills', 'navigator', 'SKILL.md'), 'utf8'), /Navigator/);
});
