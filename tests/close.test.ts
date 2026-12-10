import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { executeClose } from '../src/commands/close.js';
import { executeInit } from '../src/commands/init.js';
import { detectStoryStatus } from '../src/core/story-stage.js';

function planWithStory(specName = 'business-spec.md', status = 'ready'): { plan: string; story: string } {
  const plan = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-close-'));
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['claude'], adapter: 'claude' });
  const story = path.join(plan, 'stories', '039-launch');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, specName), `---\ntitle: Launch\nstatus: ${status}\n---\n\n# Launch\n`);
  return { plan, story };
}

const read = (file: string): Record<string, unknown> => yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

test('close writes a manual result.yaml, marks the spec done and the story completed', () => {
  const { plan, story } = planWithStory();
  const result = executeClose({
    storyPath: 'stories/039-launch',
    planRepo: plan,
    note: 'Shipped build 1095; installed from the store and checked end to end.',
    pullRequests: ['https://github.com/EldorLabs/taskids/pull/85'],
    commits: ['560a248'],
    branch: 'release',
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.specStatusSet, 'done');
  assert.equal(result.replaced, false);

  const data = read(path.join(story, 'result.yaml')) as {
    status: string;
    execution: string;
    summary: string;
    feature_branch: string;
    evidence: { pull_requests: string[]; commits: string[] };
    completed_at: string;
  };
  assert.equal(data.status, 'completed');
  assert.equal(data.execution, 'manual');
  assert.match(data.summary, /build 1095/);
  assert.equal(data.feature_branch, 'release');
  assert.deepEqual(data.evidence.commits, ['560a248']);
  assert.equal(data.evidence.pull_requests.length, 1);
  assert.ok(data.completed_at);

  assert.match(fs.readFileSync(path.join(story, 'business-spec.md'), 'utf8'), /status: done/);
  assert.equal(detectStoryStatus(story).stage, 'completed');
});

test('close refuses to overwrite a result.yaml unless forced', () => {
  const { plan } = planWithStory();
  const base = { storyPath: 'stories/039-launch', planRepo: plan, note: 'first' };
  executeClose(base);
  assert.throws(() => executeClose({ ...base, note: 'second' }), /--force/);
  const forced = executeClose({ ...base, note: 'second', force: true });
  assert.equal(forced.replaced, true);
});

test('close partial/blocked keeps the story open for attention and leaves the spec alone', () => {
  const { plan, story } = planWithStory();
  const result = executeClose({ storyPath: 'stories/039-launch', planRepo: plan, note: 'Waiting on the store review.', status: 'partial' });
  assert.equal(result.specStatusSet, undefined);
  assert.match(fs.readFileSync(path.join(story, 'business-spec.md'), 'utf8'), /status: ready/);
  assert.equal(detectStoryStatus(story).stage, 'attention');
});

test('close works with legacy Portuguese spec names and CRLF frontmatter', () => {
  const { plan, story } = planWithStory('spec-negocio.md');
  fs.writeFileSync(path.join(story, 'spec-negocio.md'), '---\r\ntitle: Lançamento\r\nstatus: ready\r\n---\r\n\r\n# Lançamento\r\n');
  executeClose({ storyPath: '039-launch', planRepo: plan, note: 'Entregue.' });
  const spec = fs.readFileSync(path.join(story, 'spec-negocio.md'), 'utf8');
  assert.match(spec, /status: done\r\n---/);
});

test('close validates its input and warns when the story had a handoff', () => {
  const { plan, story } = planWithStory();
  assert.throws(() => executeClose({ storyPath: 'stories/039-launch', planRepo: plan, note: '   ' }), /--note/);
  assert.throws(
    () => executeClose({ storyPath: 'stories/039-launch', planRepo: plan, note: 'x', status: 'done' as 'completed' }),
    /Status inválido/
  );
  assert.throws(() => executeClose({ storyPath: 'stories/999-missing', planRepo: plan, note: 'x' }), /não encontrada/);

  fs.writeFileSync(path.join(story, 'handoff.yaml'), 'version: "1.0"\n');
  assert.equal(executeClose({ storyPath: 'stories/039-launch', planRepo: plan, note: 'x' }).hadHandoff, true);
});
