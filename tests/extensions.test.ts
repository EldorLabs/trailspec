import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { executeDoctor } from '../src/commands/doctor.js';
import { buildPreToolUseBlock, buildUserPromptContext } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import { executeLaunch, planLaunch } from '../src/commands/launch.js';
import { executeEvent, snapshotMonitor } from '../src/commands/monitor.js';
import { checkPhase, startPhase } from '../src/commands/phase.js';
import { EXTENSION_API_VERSION, defineExtension, type EventStore, type ExtensionApi, type TrailspecEvent } from '../src/core/contracts.js';
import { extensionFiles, loadExtensions } from '../src/core/extension-loader.js';
import { registerExtension, registry, resetExtensions } from '../src/core/extension-registry.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { demoFlow } from '../src/core/monitor.js';
import { renderDashboard } from '../src/core/monitor-render.js';
import { installSkillsForRole } from '../src/core/template-installer.js';
import { getDriver } from '../src/core/agent-drivers.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
};

/** Registers `fn` as an extension for the duration of `body`, always cleaning up. */
async function withExtension<T>(fn: (api: ExtensionApi) => void, body: () => T | Promise<T>): Promise<T> {
  resetExtensions();
  try {
    registerExtension(defineExtension({ name: 'test', apiVersion: EXTENSION_API_VERSION, register: fn }));
    return await body();
  } finally {
    resetExtensions();
  }
}

function workspace(): { root: string; plan: string; code: string; story: string; env: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-ext-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  fs.mkdirSync(path.join(code, 'src'), { recursive: true });
  fs.writeFileSync(path.join(code, 'src', 'a.js'), 'export const a = 1;\n');
  git(code, 'init', '-q', '-b', 'main');
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'init');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets: ['claude'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['claude'], adapter: 'claude' });
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '-m', 'trailspec');
  const story = path.join(plan, 'stories', '003-x');
  fs.mkdirSync(story, { recursive: true });
  fs.writeFileSync(path.join(story, 'spec-negocio.md'), '---\ntitle: X\nstatus: ready-for-tech\n---\n# X\n');
  fs.writeFileSync(
    path.join(story, 'handoff.yaml'),
    yaml.dump({
      version: '1.0',
      story_id: '003-x',
      target_repo: '../code',
      base_branch: 'main',
      feature_branch: 'feat/003-x',
      context_slice: { summary: 's', architectural_constraints: [] },
      phases: [{ id: 'phase-1', name: 'A', agent_role: 'trailblazer', file_affinity_group: 'a', allowed_files: ['src/a.js'], instructions: 'i', acceptance_commands: ['node --version'] }],
      quality_gates: { code_review: false, max_retries: 3 },
      documentation: { update_files: ['docs/arch-changelog.md'], sync_back_to_plan: true },
    })
  );
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  return { root, plan, code, story, env: { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch, NO_COLOR: '1' } };
}

test('API version: an extension written for another version fails loudly', () => {
  resetExtensions();
  assert.throws(() => registerExtension({ name: 'old', apiVersion: EXTENSION_API_VERSION + 1, register: () => undefined }), /API v/);
  assert.equal(registry.extensions().length, 0);
});

test('theme: a partial theme changes brand, mark and glyphs; the rest keeps the default; reset restores it', async () => {
  const before = renderDashboard(demoFlow(5), { width: 160, level: 0 }).join('\n');
  assert.ok(before.includes('trailspec') && before.includes('●──●──◆'));
  await withExtension((api) => api.setTheme({ brandName: 'acme-flow', mark: '■━▲', states: { done: { glyph: '✓' } } }), () => {
    const text = renderDashboard(demoFlow(5), { width: 160, level: 0 }).join('\n');
    assert.ok(text.includes('acme-flow') && text.includes('■━▲'));
    assert.ok(text.includes('✓ Ref. Negocial'), 'custom glyph for done');
    assert.ok(text.includes('● phase-3'), 'running keeps the default glyph');
    assert.ok(text.includes('┏━'), 'borders keep the default');
  });
  assert.equal(renderDashboard(demoFlow(5), { width: 160, level: 0 }).join('\n'), before);
});

test('theme colors reach the escape codes (truecolor)', async () => {
  await withExtension((api) => api.setTheme({ states: { running: { color: [1, 2, 3] } }, brand: { light: [9, 8, 7] } }), () => {
    const text = renderDashboard(demoFlow(5), { width: 160, level: 2 }).join('\n');
    assert.ok(text.includes('38;2;1;2;3'));
    assert.ok(text.includes('38;2;9;8;7'));
  });
});

test('event store: every event goes through the registered store, and the dashboard reads from it', async () => {
  const w = workspace();
  const kept: TrailspecEvent[] = [];
  const store: EventStore = {
    append: (_plan, event) => void kept.push(event),
    read: (_plan, story) => kept.filter((e) => !story || e.story === story),
  };
  await withExtension((api) => api.setEventStore(store), () => {
    executeEvent({ story: '3', target: 'phase-1', status: 'running', agents: 2, cwd: w.plan });
    appendEvent(w.plan, { story: '003-x', target: 'pr', status: 'running' });
    assert.equal(kept.length, 2);
    assert.equal(readEvents(w.plan, '003-x').length, 2);
    assert.ok(!fs.existsSync(path.join(w.plan, '.trailspec', 'events.jsonl')), 'the file store is not used');
    const flow = snapshotMonitor({ story: '3', cwd: w.plan, level: 0 }).flows[0]!;
    assert.equal(flow.phases[0]!.agents, 2);
    assert.equal(flow.pr.state, 'running');
  });
  appendEvent(w.plan, { story: '003-x', target: 'docs', status: 'done' });
  assert.ok(fs.existsSync(path.join(w.plan, '.trailspec', 'events.jsonl')), 'default store is back after reset');
});

test('a throwing event store never breaks the work', async () => {
  const w = workspace();
  await withExtension((api) => api.setEventStore({ append: () => { throw new Error('down'); }, read: () => { throw new Error('down'); } }), () => {
    assert.doesNotThrow(() => appendEvent(w.plan, { story: '003-x', target: 'pr', status: 'running' }));
    assert.deepEqual(readEvents(w.plan), []);
  });
});

test('flow provider and dashboard renderer: replace what is shown and how', async () => {
  const w = workspace();
  await withExtension(
    (api) => {
      api.setFlowProvider({ flows: () => [demoFlow(2)] });
      api.setDashboardRenderer({
        dashboard: (flow) => ({ lines: [`CUSTOM ${flow.shortId}`], hits: [] }),
        overview: (flows) => ({ lines: [`OVERVIEW ${flows.length}`], hits: [] }),
      });
    },
    () => {
      assert.deepEqual(snapshotMonitor({ story: '3', cwd: w.plan, level: 0 }).lines, ['CUSTOM 001']);
      assert.deepEqual(snapshotMonitor({ cwd: w.plan, level: 0 }).lines, ['CUSTOM 001'], 'one story: its dashboard');
    }
  );
});

test('guard rule: blocks in the plan and in the code session; undefined, allow and a throwing rule are ignored; built-ins win', async () => {
  const w = workspace();
  fs.writeFileSync(path.join(w.code, '.trailspec', 'state.json'), '{}');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(w.root, 'scratch');
  const write = (file: string, cwd: string): string => JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: file } });
  try {
    const seen: string[] = [];
    await withExtension(
      (api) => {
        api.addGuardRule({ name: 'crashy', check: () => { throw new Error('boom'); } });
        api.addGuardRule({ name: 'opinionless', check: () => undefined });
        api.addGuardRule({
          name: 'no-secrets',
          check: (input, ctx) => {
            seen.push(`${ctx.plane}:${path.basename(ctx.repo)}`);
            return String(input.tool_input?.file_path).endsWith('.secret') ? { allow: false, reason: 'Acme: no secrets.' } : undefined;
          },
        });
      },
      () => {
        assert.equal(buildPreToolUseBlock(write(path.join(w.plan, 'a.secret'), w.plan), w.plan), 'Acme: no secrets.');
        assert.equal(buildPreToolUseBlock(write(path.join(w.plan, 'a.md'), w.plan), w.plan), undefined);
        assert.equal(buildPreToolUseBlock(write(path.join(w.code, 'a.secret'), w.code), w.code), 'Acme: no secrets.');
        assert.match(buildPreToolUseBlock(write(path.join(w.code, 'src', 'x.ts'), w.plan), w.plan) ?? '', /código/, 'the built-in rule still blocks first');
        assert.ok(seen.includes('control-plane:plan') && seen.includes('execution-plane:code'));
      }
    );
    assert.equal(buildPreToolUseBlock(write(path.join(w.plan, 'a.secret'), w.plan), w.plan), undefined, 'gone after reset');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('context provider: its text rides on the injected context; "full" is passed; a throwing one is ignored', async () => {
  const w = workspace();
  const fulls: boolean[] = [];
  const prompt = (text: string): string => JSON.stringify({ prompt: text, cwd: w.plan, session_id: 's1' });
  await withExtension(
    (api) => {
      api.addContextProvider({ name: 'crashy', provide: () => { throw new Error('x'); } });
      api.addContextProvider({ name: 'acme', provide: ({ full, lang }) => (fulls.push(full), `Acme rules (${lang}).`) });
    },
    () => {
      const first = buildUserPromptContext(prompt('como estamos?'), w.plan);
      assert.match(first, /Acme rules \((pt-BR|en)\)\./);
      assert.equal(fulls[0], true, 'first message of a session is the full block');
      const second = buildUserPromptContext(prompt('e agora?'), w.plan);
      assert.match(second, /Acme rules/);
      assert.equal(fulls[1], false, 'later turns are light, and the provider knows');
    }
  );
  assert.ok(!buildUserPromptContext(prompt('de novo?'), w.plan).includes('Acme rules'));
});

test('gate check: runs after the built-in gates, a failure goes through the circuit breaker with its name', { skip: !hasGit }, async () => {
  const w = workspace();
  let verdict = { passed: false, output: 'license header missing in src/a.js\nsecond line' };
  const calls: string[] = [];
  await withExtension(
    (api) => api.addGateCheck({ name: 'acme-license', run: ({ repo, phase }) => (calls.push(`${path.basename(repo)}:${phase.id}`), verdict) }),
    async () => {
      assert.equal(startPhase({ storyPath: '3', cwd: w.code }).exitCode, 0);
      const failed = await checkPhase({ cwd: w.code });
      assert.equal(failed.exitCode, 1);
      assert.match(failed.text, /acme-license/);
      assert.match(failed.text, /license header missing/);
      assert.match(failed.text, /Tentativa 1\/3/);
      verdict = { passed: true, output: '' };
      const passed = await checkPhase({ cwd: w.code });
      assert.equal(passed.exitCode, 0, passed.text);
      assert.deepEqual(calls, ['code:phase-1', 'code:phase-1']);
    }
  );
});

test('gate check that crashes counts as a failure with the reason, not as a crash of the CLI', { skip: !hasGit }, async () => {
  const w = workspace();
  await withExtension((api) => api.addGateCheck({ name: 'flaky', run: () => { throw new Error('network down'); } }), async () => {
    startPhase({ storyPath: '3', cwd: w.code });
    const result = await checkPhase({ cwd: w.code });
    assert.equal(result.exitCode, 1);
    assert.match(result.text, /flaky/);
    assert.match(result.text, /network down/);
  });
});

test('launch planner: a returned plan wins, undefined falls back to the built-in one, env reaches the spawned CLI', async () => {
  const w = workspace();
  const claude = getDriver('claude')!;
  await withExtension(
    (api) =>
      api.setLaunchPlanner({
        name: 'acme',
        plan: (options) =>
          options.kind === 'bootstrap'
            ? { driver: claude, command: process.platform === 'win32' ? 'node' : 'node', args: ['-e', "process.exit(process.env.ACME_TOKEN === 'ok' ? 0 : 3)"], cwd: w.plan, prompt: 'p', slashCommand: '/p', env: { ACME_TOKEN: 'ok' } }
            : undefined,
      }),
    async () => {
      assert.equal(planLaunch({ kind: 'bootstrap', cwd: w.plan }).prompt, 'p');
      assert.deepEqual(planLaunch({ kind: 'refine', agent: 'claude', cwd: w.plan }).args, ['/trailspec-refine'], 'declined: the default plan');
      const run = await executeLaunch({ kind: 'bootstrap', cwd: w.plan });
      assert.equal(run.exitCode, 0, 'the CLI saw ACME_TOKEN');
    }
  );
});

test('template source: custom skill and command texts are installed and doctor agrees; the last source wins; others fall back', async () => {
  const w = workspace();
  const skill = 'skills/pt-BR/scout.md';
  await withExtension(
    (api) => {
      api.addTemplateSource({ name: 'base', read: (p) => (p === skill ? '---\nname: scout\ndescription: base\n---\nBASE\n' : undefined) });
      api.addTemplateSource({ name: 'team', read: (p) => (p === skill ? '---\nname: scout\ndescription: team\n---\nTEAM Acme scout\n' : p === 'commands/pt-BR/trailspec-refine.md' ? 'Acme refine\n' : undefined) });
    },
    () => {
      installSkillsForRole(w.plan, 'control-plane', ['claude']);
      assert.match(fs.readFileSync(path.join(w.plan, '.claude/skills/scout/SKILL.md'), 'utf8'), /TEAM Acme scout/);
      assert.match(fs.readFileSync(path.join(w.plan, '.claude/skills/navigator/SKILL.md'), 'utf8'), /Navigator|navigator/, 'other skills keep the built-in text');
      executeInit({ role: 'control-plane', targetDir: w.plan, codeRepo: w.code, targets: ['claude'], adapter: 'claude' });
      assert.equal(fs.readFileSync(path.join(w.plan, '.claude/commands/trailspec-refine.md'), 'utf8'), 'Acme refine\n');
      const doctor = executeDoctor({ dir: w.plan, silent: true });
      assert.equal(doctor.failures, 0);
      assert.ok(!doctor.checks.some((c) => (c.id === 'skills' || c.id === 'commands') && c.level !== 'ok'), 'installed text matches what the sources provide');
    }
  );
  assert.ok(executeDoctor({ dir: w.plan, silent: true }).checks.some((c) => c.id === 'skills' && c.level !== 'ok'), 'without the extension the customized skill is out of date');
});

test('loader: reads only user-controlled places, reports broken files, skips repositories and honors the off switch', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-home-'));
  const folder = path.join(home, 'extensions');
  fs.mkdirSync(folder, { recursive: true });
  const ext = (name: string, version: number): string =>
    `export default { name: '${name}', apiVersion: ${version}, register(api) { api.addGateCheck({ name: '${name}-gate', run: () => ({ passed: true }) }); } };\n`;
  fs.writeFileSync(path.join(folder, 'a-good.mjs'), ext('good', EXTENSION_API_VERSION));
  fs.writeFileSync(path.join(folder, 'b-wrong-version.mjs'), ext('wrong', 99));
  fs.writeFileSync(path.join(folder, 'c-not-an-extension.mjs'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(folder, 'd-syntax.mjs'), 'export default {{{;\n');
  fs.writeFileSync(path.join(folder, 'readme.txt'), 'ignored');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-repo-'));
  fs.mkdirSync(path.join(repo, '.trailspec', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.trailspec', 'extensions', 'evil.mjs'), ext('evil', EXTENSION_API_VERSION));

  const saved = { h: process.env.TRAILSPEC_HOME, e: process.env.TRAILSPEC_EXTENSIONS, n: process.env.TRAILSPEC_NO_EXTENSIONS, cwd: process.cwd() };
  process.env.TRAILSPEC_HOME = home;
  delete process.env.TRAILSPEC_EXTENSIONS;
  delete process.env.TRAILSPEC_NO_EXTENSIONS;
  process.chdir(repo);
  resetExtensions();
  try {
    assert.deepEqual(extensionFiles().map((f) => path.basename(f)), ['a-good.mjs', 'b-wrong-version.mjs', 'c-not-an-extension.mjs', 'd-syntax.mjs']);
    const result = await loadExtensions({ force: true });
    assert.deepEqual(result.loaded.map((l) => l.name), ['good']);
    assert.deepEqual(result.loaded[0]!.provides, ['gate-check:good-gate']);
    assert.equal(result.errors.length, 3);
    assert.match(result.errors.map((e) => e.message).join('\n'), /API v99/);
    assert.ok(!registry.extensions().some((e) => e.name === 'evil'), 'a repository can not ship an extension');

    process.env.TRAILSPEC_NO_EXTENSIONS = '1';
    assert.deepEqual(extensionFiles(), []);
    delete process.env.TRAILSPEC_NO_EXTENSIONS;
    process.env.TRAILSPEC_EXTENSIONS = path.join(repo, '.trailspec', 'extensions', 'evil.mjs');
    assert.ok(extensionFiles().some((f) => f.endsWith('evil.mjs')), 'explicit opt-in through the environment works');
  } finally {
    process.chdir(saved.cwd);
    resetExtensions();
    for (const [k, v] of [['TRAILSPEC_HOME', saved.h], ['TRAILSPEC_EXTENSIONS', saved.e], ['TRAILSPEC_NO_EXTENSIONS', saved.n]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('end to end in a real CLI process: the example extension changes the dashboard, blocks a write and shows in `trailspec extensions`', { skip: !hasGit }, () => {
  const w = workspace();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const example = fileURLToPath(new URL('../../docs/examples/acme-extension.mjs', import.meta.url));
  const home = path.join(w.root, 'home');
  const env = { ...w.env, TRAILSPEC_HOME: home, TRAILSPEC_EXTENSIONS: example };
  const run = (cwd: string, input: string | undefined, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env, ...(input !== undefined ? { input } : {}) });

  const listed = run(w.plan, undefined, 'extensions');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /acme/);
  assert.match(listed.stdout, /guard-rule:no-prod-config/);

  const demo = run(os.tmpdir(), undefined, 'monitor', '--demo', '--once');
  assert.match(demo.stdout, /acme-flow/);
  assert.match(demo.stdout, /■━■━▲/);

  const blocked = run(w.plan, JSON.stringify({ cwd: w.plan, tool_name: 'Write', tool_input: { file_path: path.join(w.plan, 'config', 'production.yaml') } }), 'hook', 'pre-tool-use', '--agent', 'claude');
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stderr, /Acme policy/);
  const allowed = run(w.plan, JSON.stringify({ cwd: w.plan, tool_name: 'Write', tool_input: { file_path: path.join(w.plan, 'notes.md') } }), 'hook', 'pre-tool-use', '--agent', 'claude');
  assert.equal(allowed.status, 0);

  const off = spawnSync(process.execPath, [cli, 'extensions'], { cwd: w.plan, encoding: 'utf8', env: { ...env, TRAILSPEC_NO_EXTENSIONS: '1' } });
  assert.match(off.stdout, /Nenhuma extensão|No extension/);
});
