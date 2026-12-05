import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeAnswer } from '../src/commands/answer.js';
import { executeCheckpoint } from '../src/commands/checkpoint.js';
import { runChecks } from '../src/commands/doctor.js';
import { buildUserPromptContext } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { resolveContentLang } from '../src/core/content-lang.js';
import { detectStoryStatus } from '../src/core/story-stage.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';

/** Creates a control plane while the user's locale is `locale`. */
function plan(locale: 'en' | 'pt-BR'): string {
  const previous = process.env.TRAILSPEC_LANG;
  process.env.TRAILSPEC_LANG = locale;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-lang-${locale}-`));
    executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
    return dir;
  } finally {
    process.env.TRAILSPEC_LANG = previous;
  }
}

test('init writes content_language from the user locale and installs matching skills', () => {
  const en = plan('en');
  const pt = plan('pt-BR');
  assert.equal(readTrailspecConfig(en)?.content_language, 'en');
  assert.equal(readTrailspecConfig(pt)?.content_language, 'pt-BR');
  const enSkill = fs.readFileSync(path.join(en, '.claude', 'skills', 'scout', 'SKILL.md'), 'utf8');
  const ptSkill = fs.readFileSync(path.join(pt, '.claude', 'skills', 'scout', 'SKILL.md'), 'utf8');
  assert.match(enSkill, /Business Refiner/);
  assert.match(ptSkill, /Refinador Negocial/);
  assert.match(fs.readFileSync(path.join(en, 'CLAUDE.md'), 'utf8'), /Automatic State-Based Routing/);
  assert.match(fs.readFileSync(path.join(pt, 'CLAUDE.md'), 'utf8'), /Roteamento Automático por Estado/);
  assert.match(fs.readFileSync(path.join(en, 'memory-bank', 'decisions', '_template.md'), 'utf8'), /Discarded Alternatives/);
  assert.match(fs.readFileSync(path.join(en, 'constitution.md'), 'utf8'), /Product Purpose/);
  // freshly installed skills are not reported as out of date, in either language
  for (const dir of [en, pt]) {
    const skills = runChecks(dir).find((c) => c.id === 'skills');
    assert.equal(skills?.level, 'ok', skills?.message);
    const instr = runChecks(dir).find((c) => c.id === 'instructions');
    assert.equal(instr?.level, 'ok', instr?.message);
  }
});

test('legacy config without content_language is Portuguese', () => {
  const dir = plan('en');
  const cfgPath = path.join(dir, '.trailspec', 'config.yaml');
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace(/content_language:.*\n/, ''), 'utf8');
  assert.equal(resolveContentLang(dir), 'pt-BR');
});

test('English story: business-spec.md + English headings are read, answered and checkpointed', () => {
  const dir = plan('en');
  const story = path.join(dir, 'stories', '001-launch');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(
    path.join(story, 'business-spec.md'),
    [
      '---', 'id: 001-launch', 'title: Launch', 'status: blocked', 'summary: Launch the app', '---', '',
      '# Launch', '', '## Confirmed Facts', '', '- The app is ready.', '',
      '## Blocking Questions', '', '- Which date?', '- Which store first?', '',
    ].join('\n'),
    'utf8'
  );
  const status = detectStoryStatus(story);
  assert.equal(status.blockingQuestions, 2);

  const r1 = executeAnswer({ storyPath: 'stories/001-launch', planRepo: dir, answers: { 1: 'Dec 15' } });
  assert.equal(r1.answered, 1);
  const r2 = executeAnswer({ storyPath: '001-launch', planRepo: dir, answers: { 1: 'Play Store' } });
  assert.equal(r2.statusChanged, true);
  const spec = fs.readFileSync(path.join(story, 'business-spec.md'), 'utf8');
  assert.match(spec, /PO decision: Which date\? → Dec 15/);
  assert.match(spec, /none recorded/);
  assert.equal(detectStoryStatus(story).blockingQuestions, 0);

  const cp = executeCheckpoint({
    planRepo: dir,
    story: '001-launch',
    note: 'Date and store decided.',
    decisions: [{ title: 'Store order', decision: 'Play Store first', context: 'Smaller review queue' }],
    noIndex: true,
  });
  const adr = fs.readFileSync(path.join(dir, cp.adrs[0]!), 'utf8');
  assert.match(adr, /\*\*Source:\*\* conversation checkpoint/);
  assert.match(adr, /## Decision/);
  assert.match(fs.readFileSync(cp.progressPath!, 'utf8'), /# Progress — 001-launch/);
});

test('hook context follows the project content language', () => {
  const en = plan('en');
  const out = buildUserPromptContext(JSON.stringify({ prompt: 'what is left to do?', session_id: 's1' }), en);
  assert.match(out, /deterministic context injected automatically/);
  const pt = plan('pt-BR');
  const outPt = buildUserPromptContext(JSON.stringify({ prompt: 'o que falta fazer?', session_id: 's2' }), pt);
  assert.match(outPt, /contexto determinístico injetado automaticamente/);
});
