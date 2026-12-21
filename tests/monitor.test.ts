import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { executeEvent, snapshotMonitor } from '../src/commands/monitor.js';
import { planLaunch } from '../src/commands/launch.js';
import { executeInit } from '../src/commands/init.js';
import { checkPhase, finishStory, startPhase } from '../src/commands/phase.js';
import { appendEvent, eventsFile, readEvents } from '../src/core/events.js';
import { buildStoryFlow, demoFlow } from '../src/core/monitor.js';
import { describeNode, hitTest, layoutDashboard, layoutOverview, nodeIds, renderDashboard, renderFlow, renderOverview } from '../src/core/monitor-render.js';
import { parseTerminalInput } from '../src/commands/monitor.js';
import { resolveStoryDir } from '../src/core/story-stage.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
};
const strip = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');

function workspace(): { plan: string; code: string; story: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-monitor-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  fs.mkdirSync(path.join(code, 'src'), { recursive: true });
  fs.writeFileSync(path.join(code, 'src', 'a.js'), 'export const a = 0;\n');
  fs.writeFileSync(path.join(code, 'check-a.mjs'), "import { a } from './src/a.js'; if (a !== 1) { console.error('ERR_A'); process.exit(1); }\n");
  git(code, 'init', '-q', '-b', 'main');
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'init');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'trailspec');
  const story = path.join(plan, 'stories', '007-cupom');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'spec-negocio.md'), '---\ntitle: Cupom\nstatus: ready-for-tech\n---\n# Cupom\n');
  fs.writeFileSync(
    path.join(story, 'handoff.yaml'),
    yaml.dump({
      version: '1.0',
      story_id: '007-cupom',
      target_repo: '../code',
      base_branch: 'main',
      feature_branch: 'feat/007-cupom',
      context_slice: { summary: 's', architectural_constraints: [] },
      phases: [{ id: 'phase-1', name: 'A', agent_role: 'trailblazer', file_affinity_group: 'a', allowed_files: ['src/a.js'], instructions: 'a = 1', acceptance_commands: ['node check-a.mjs'] }],
      quality_gates: { code_review: false, max_retries: 3 },
      documentation: { update_files: ['docs/arch-changelog.md'], sync_back_to_plan: true },
    })
  );
  return { plan, code, story };
}

test('event log: append, read back in order, skip broken lines, filter by story', () => {
  const plan = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-events-'));
  appendEvent(plan, { story: '001-a', target: 'phase-1', status: 'running' });
  fs.appendFileSync(eventsFile(plan), 'not json\n{"story":1}\n');
  appendEvent(plan, { story: '002-b', target: 'pr', status: 'failed', note: 'Sonar', source: 'external' });
  assert.deepEqual(readEvents(plan).map((e) => `${e.story}:${e.target}:${e.status}`), ['001-a:phase-1:running', '002-b:pr:failed']);
  assert.equal(readEvents(plan, '002-b')[0]!.note, 'Sonar');
  assert.deepEqual(readEvents(path.join(plan, 'nope')), []);
});

test('short story ids: 1 and 001 find stories/001-name, in resolveStoryDir and in the launch shortcuts', () => {
  const w = workspace();
  const dir = resolveStoryDir('7', w.plan);
  assert.equal(path.basename(dir), '007-cupom');
  assert.equal(path.basename(resolveStoryDir('007', w.plan)), '007-cupom');
  assert.throws(() => resolveStoryDir('8', w.plan));
  assert.deepEqual(planLaunch({ kind: 'refine', storyPath: '007', agent: 'claude', cwd: w.plan }).args, ['/trailspec-refine stories/007-cupom']);
  assert.deepEqual(planLaunch({ kind: 'refine', storyPath: '7', agent: 'claude', cwd: w.code }).args, ['/trailspec-refine stories/007-cupom']);
});

test('the phase cycle writes events: running, failed (attempt), running, done, docs', { skip: !hasGit }, async () => {
  const w = workspace();
  assert.equal(startPhase({ storyPath: '7', cwd: w.code }).exitCode, 0);
  assert.equal((await checkPhase({ cwd: w.code })).exitCode, 1);
  fs.writeFileSync(path.join(w.code, 'src', 'a.js'), 'export const a = 1;\n');
  assert.equal((await checkPhase({ cwd: w.code })).exitCode, 0);
  assert.equal(finishStory({ cwd: w.code }).exitCode, 0);

  const events = readEvents(w.plan, '007-cupom');
  assert.deepEqual(events.map((e) => `${e.target}:${e.status}`), ['phase-1:running', 'phase-1:failed', 'phase-1:done', 'docs:done']);
  assert.equal(events[1]!.attempt, 1);
  assert.ok(events.every((e) => e.repo === 'code' && e.source === 'trailspec'));

  const flow = buildStoryFlow(w.plan, w.story);
  assert.equal(flow.end, 'done');
  assert.equal(flow.phases[0]!.state, 'done');
});

test('flow model: states from the artifacts and the events, parallel count, badge, correction from a failed PR', () => {
  const w = workspace();
  let flow = buildStoryFlow(w.plan, w.story);
  assert.deepEqual([flow.business, flow.technical, flow.implementation, flow.phases[0]!.state], ['done', 'done', 'waiting', 'waiting']);

  executeEvent({ story: '7', target: 'phase-1', status: 'running', agents: 3, repo: 'api', cwd: w.plan });
  flow = buildStoryFlow(w.plan, w.story);
  assert.equal(flow.implementation, 'running');
  assert.equal(flow.parallel, 1);
  assert.equal(flow.phases[0]!.agents, 3);
  assert.equal(flow.phases[0]!.repo, 'api');

  executeEvent({ story: '007', target: 'phase-1', status: 'done', cwd: w.plan });
  executeEvent({ story: '007-cupom', target: 'pr', status: 'running', cwd: w.plan });
  executeEvent({ story: '007', target: 'ci', status: 'failed', note: 'Sonar', cwd: w.plan });
  flow = buildStoryFlow(w.plan, w.story);
  assert.equal(flow.implementation, 'done');
  assert.equal(flow.pr.state, 'running');
  assert.equal(flow.correction.state, 'failed', 'a failed pipeline is a correction cycle');
  assert.equal(flow.correction.note, 'Sonar');
  assert.equal(flow.end, 'waiting');

  assert.throws(() => executeEvent({ story: '7', target: 'pr', status: 'nope', cwd: w.plan }), /Invalid state|Estado inválido/);
});

test('flow without a handoff shows only the refinement stages', () => {
  const w = workspace();
  fs.rmSync(path.join(w.story, 'handoff.yaml'));
  const flow = buildStoryFlow(w.plan, w.story);
  assert.equal(flow.phases.length, 0);
  assert.equal(flow.technical, 'waiting');
  assert.ok(renderFlow(flow, { width: 160, level: 0 })!.lines.join('\n').includes('Implementa'));
});

test('renderer: outlines per state (color AND line style), badges, compact labels and the list fallback', () => {
  const text = renderDashboard(demoFlow(5), { width: 160, level: 0 }).join('\n');
  for (const needle of ['✔ ', '● ', '◌ ', '✖ ', '×3', 'phase-2 · api', 'Ref. Negocial', 'Documentação', 'FIM', '2/4', '●──●──◆']) assert.ok(text.includes(needle), needle);
  assert.ok(!text.includes('\u001b['), 'no color codes when color is off');
  // the state is readable without color: running is heavy, waiting dashed, done thin, failed heavy dotted
  for (const line of ['┏━', '╭╌', '╭─', '┏┅']) assert.ok(text.includes(line), line);

  const compact = renderFlow(demoFlow(5), { width: 125, level: 0 })!.lines.join('\n');
  assert.ok(compact.includes('Negócio') && !compact.includes('Ref. Negocial'));
  assert.equal(renderFlow(demoFlow(5), { width: 60, level: 0 }), undefined);
  const narrow = renderDashboard(demoFlow(5), { width: 60, level: 0 }).join('\n');
  assert.ok(narrow.includes('◌ Documentação') && !narrow.includes('╭'), 'vertical list on a narrow terminal');
});

test('renderer: truecolor palette, no filled backgrounds (only the tiny count badge), brand red only in the chrome', () => {
  const colored = renderDashboard(demoFlow(5), { width: 160, level: 2 }).join('\n');
  for (const rgb of ['38;2;245;185;66', '38;2;76;201;240', '38;2;46;194;126', '38;2;255;107;129']) assert.ok(colored.includes(rgb), `state color ${rgb}`);
  const backgrounds = colored.match(/48;2;[0-9;]+/g) ?? [];
  assert.ok(backgrounds.length <= 1, 'one background at most: the ×3 badge');
  assert.ok(colored.includes('38;2;212;44;73'), 'brand light red for the title');
  const flow = renderFlow(demoFlow(5), { width: 160, level: 2 })!.lines.join('\n');
  assert.ok(!flow.includes('38;2;212;44;73') && !flow.includes('38;2;184;33;61'), 'states never use the brand red');
  assert.ok(renderDashboard(demoFlow(5), { width: 160, level: 1 }).join('\n').includes('38;5;'), '256-color fallback');
  assert.equal(strip(colored).includes('\u001b'), false);
});

test('hover: every block has a clickable area, hitTest finds it, focus is drawn double and the panel describes it', () => {
  const flow = demoFlow(5);
  const laid = layoutDashboard(flow, { width: 160, level: 0 });
  for (const id of nodeIds(flow)) assert.ok(laid.hits.some((h) => h.id === id), `hit area for ${id}`);
  const p2 = laid.hits.find((h) => h.id === 'phase-2')!;
  assert.equal(hitTest(laid.hits, p2.x0 + 3, p2.y0 + 1), 'phase-2');
  assert.equal(hitTest(laid.hits, 0, 0), undefined);

  const focused = layoutDashboard(flow, { width: 160, level: 0, focus: 'phase-2' });
  assert.ok(focused.lines.join('\n').includes('╔═'), 'focused block gets the double outline');
  assert.ok(!laid.lines.join('\n').includes('╔═'));
  assert.equal(focused.lines.length, laid.lines.length, 'the screen does not jump on hover');
  assert.match(focused.lines.join('\n'), /phase-2 · Endpoints\n.*api.*tentativa 2\/4.*3 subagentes\n.*depende de phase-1/);

  assert.match(describeNode(flow, 'pr')[1]!, /ainda não informado|not reported|waiting|aguardando/i);
  assert.match(describeNode(flow, 'correction').join(' '), /falhou|failed/);
  assert.match(describeNode(flow, undefined)[0]!, /mouse/);
});

test('mouse input: SGR move and press are parsed, keys are left alone', () => {
  const parsed = parseTerminalInput('\u001b[<35;12;7M\u001b[<0;3;4Mq\u001b[<0;3;4m');
  assert.deepEqual(parsed.mouse.map((m) => [m.x, m.y, m.move, m.press]), [[11, 6, true, false], [2, 3, false, true], [2, 3, false, false]]);
  assert.equal(parsed.keys, 'q');
  assert.deepEqual(parseTerminalInput('\u001b[B').mouse, []);
});

test('renderer: every step of the demo draws, with a stable height', () => {
  const heights = new Set<number>();
  for (let step = 0; step < 10; step++) {
    const lines = renderFlow(demoFlow(step), { width: 160, level: 0 })!.lines;
    heights.add(lines.length);
    assert.ok(lines.every((l) => [...l].length <= 160));
  }
  assert.equal(heights.size, 1, 'the diagram does not jump while it runs');
  assert.match(renderDashboard(demoFlow(9), { width: 160, level: 0 }).join('\n'), /✔ concluída|✔ done/);
});

test('overview: one line per story with a progress bar and a clickable row; none in progress says so', () => {
  const laid = layoutOverview([demoFlow(5)], { width: 120, level: 0 });
  assert.match(laid.lines.join('\n'), /001 {2}Cupom de desconto/);
  assert.match(laid.lines.join('\n'), /█+░+/);
  assert.equal(hitTest(laid.hits, 5, laid.hits[0]!.y0), '001-cupom-de-desconto');
  assert.match(renderOverview([], { width: 120, level: 0 }).join('\n'), /Nenhuma história|No story/);
});

test('snapshot: a story id shows its dashboard, no id lists the stories in progress, completed ones drop out', () => {
  const w = workspace();
  const one = snapshotMonitor({ story: '7', cwd: w.plan, level: 0, width: 160 });
  assert.equal(one.flows.length, 1);
  assert.ok(one.lines.join('\n').includes('007 · Cupom'));
  assert.match(snapshotMonitor({ cwd: w.code, level: 0, width: 160 }).lines.join('\n'), /007/, 'from the code repository, through the plan link');
  fs.writeFileSync(path.join(w.story, 'result.yaml'), 'status: completed\n');
  assert.equal(snapshotMonitor({ cwd: w.plan, level: 0 }).flows.length, 0);
  assert.equal(snapshotMonitor({ story: '7', cwd: w.plan, level: 0 }).flows.length, 1, 'but still reachable by id');
  assert.throws(() => snapshotMonitor({ cwd: os.tmpdir() }));
});

test('CLI: trailspec event + monitor --once/--json/--demo work end to end', { skip: !hasGit }, () => {
  const w = workspace();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const ev = run(w.code, 'event', '7', 'pr', 'running', '--note', 'pipeline');
  assert.equal(ev.status, 0, ev.stderr);
  assert.match(ev.stdout, /007-cupom/);
  const once = run(w.plan, 'monitor', '7', '--once');
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /007 · Cupom/);
  assert.match(once.stdout, /pipeline/);
  const json = JSON.parse(run(w.plan, 'monitor', '--json').stdout) as Array<{ id: string; pr: { state: string } }>;
  assert.equal(json[0]!.id, '007-cupom');
  assert.equal(json[0]!.pr.state, 'running');
  const demo = run(os.tmpdir(), 'monitor', '--demo', '--once');
  assert.equal(demo.status, 0, demo.stderr);
  assert.match(demo.stdout, /Cupom de desconto/);
  assert.equal(run(w.plan, 'event', '7', 'pr', 'quebrado').status, 1);
});

test('the events log is ignored by Git in the plan', () => {
  const w = workspace();
  assert.match(fs.readFileSync(path.join(w.plan, '.gitignore'), 'utf8'), /\.trailspec\/events\.jsonl/);
});
