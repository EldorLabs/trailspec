import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeDoctor } from '../src/commands/doctor.js';
import { executeDualInit } from '../src/commands/init.js';
import { planLaunch } from '../src/commands/launch.js';
import { executeRoles } from '../src/commands/roles.js';
import { executeUpdate } from '../src/commands/update.js';
import { getDriver, type AgentDriver } from '../src/core/agent-drivers.js';
import {
  SKILLS_BY_ROLE,
  TRAILSPEC_MARKER_END,
  TRAILSPEC_MARKER_START,
  commandsForRole,
  readTrailspecConfig,
} from '../src/core/template-installer.js';

/**
 * One matrix, three agents: the same lifecycle must work for Claude Code, Antigravity (`agy`) and OpenCode,
 * each installed ALONE so nothing leaks between them.
 */
interface AgentCase {
  id: 'claude' | 'agent' | 'opencode';
  hookFlag: string;
  /** Config file that registers the hooks, relative to the repository. */
  hookFile: string;
  /** Native PreToolUse payload that writes `file` from `cwd`. */
  write: (file: string, cwd: string) => unknown;
  /** Native PreToolUse payload for a shell command. */
  shell: (command: string, cwd: string) => unknown;
  /** How a block is delivered. */
  denyStyle: 'exit-2' | 'stdout-json';
  command: string;
  launchArg: (prompt: string) => string[];
}

const CASES: AgentCase[] = [
  {
    id: 'claude',
    hookFlag: 'claude',
    hookFile: '.claude/settings.json',
    write: (file, cwd) => ({ cwd, tool_name: 'Write', tool_input: { file_path: file } }),
    shell: (command, cwd) => ({ cwd, tool_name: 'Bash', tool_input: { command } }),
    denyStyle: 'exit-2',
    command: 'claude',
    launchArg: (prompt) => [prompt],
  },
  {
    id: 'agent',
    hookFlag: 'agy',
    hookFile: '.agents/hooks.json',
    write: (file, cwd) => ({ cwd, toolCall: { name: 'write_file', args: { Path: file, Content: 'x' } } }),
    shell: (command, cwd) => ({ cwd, toolCall: { name: 'run_command', args: { CommandLine: command } } }),
    denyStyle: 'stdout-json',
    command: 'agy',
    launchArg: (prompt) => [`--prompt-interactive=${prompt}`],
  },
  {
    id: 'opencode',
    hookFlag: 'opencode',
    hookFile: '.opencode/plugins/trailspec-guard.js',
    write: (file, cwd) => ({ cwd, tool: 'write', args: { filePath: file } }),
    shell: (command, cwd) => ({ cwd, tool: 'bash', args: { command } }),
    denyStyle: 'exit-2',
    command: 'opencode',
    launchArg: (prompt) => [`--prompt=${prompt}`],
  },
];

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const ALL_AGENT_DIRS = ['.claude', '.agent', '.agents', '.opencode'];

function setup(c: AgentCase): { root: string; plan: string; code: string; env: NodeJS.ProcessEnv; driver: AgentDriver } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-matrix-${c.id}-`));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeDualInit({ planDir: plan, codeDir: code, targets: [c.id], adapter: (c.id === 'agent' ? 'agy' : c.id) as never });
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  // The guards allow the system temp folder: point it elsewhere so the repositories count as protected.
  const env = { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch, NO_COLOR: '1' };
  return { root, plan, code, env, driver: getDriver(c.id)! };
}

function withTempEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = env.TEMP;
  process.env.TMP = env.TMP;
  process.env.TMPDIR = env.TMPDIR;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function hook(c: AgentCase, env: NodeJS.ProcessEnv, event: string, payload: unknown): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, 'hook', event, '--agent', c.hookFlag], { input: JSON.stringify(payload), encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

for (const c of CASES) {
  test(`[${c.id}] init installs skills, commands, instructions and hooks of this agent only`, () => {
    const { plan, code, driver } = setup(c);
    const planSkills = SKILLS_BY_ROLE['control-plane'].map((f) => f.replace(/\.md$/, ''));
    const codeSkills = SKILLS_BY_ROLE['execution-plane'].map((f) => f.replace(/\.md$/, ''));
    for (const [repo, skills, role] of [[plan, planSkills, 'control-plane'], [code, codeSkills, 'execution-plane']] as const) {
      for (const name of skills) {
        const file = path.join(repo, driver.skills.dir, name, 'SKILL.md');
        assert.ok(fs.existsSync(file), `${role}: ${driver.skills.dir}/${name}/SKILL.md (the CLI only loads skills in a folder)`);
        assert.ok(!fs.existsSync(path.join(repo, driver.skills.dir, `${name}.md`)), `${name}: no flat copy`);
        assert.match(fs.readFileSync(file, 'utf8'), /^---\r?\nname:/, `${name} keeps its frontmatter`);
      }
      for (const cmd of commandsForRole(role)) {
        assert.ok(fs.existsSync(path.join(repo, driver.commandsDir, cmd)), `${role}: ${driver.commandsDir}/${cmd}`);
      }
      for (const file of driver.instructionFiles) {
        const text = fs.readFileSync(path.join(repo, file), 'utf8');
        assert.ok(text.includes(TRAILSPEC_MARKER_START) && text.includes(TRAILSPEC_MARKER_END), `${file} carries the Trailspec block`);
      }
      assert.ok(fs.existsSync(path.join(repo, c.hookFile)), `${role}: ${c.hookFile}`);
      assert.deepEqual(readTrailspecConfig(repo)?.targets, [c.id]);
      const mine = driver.skills.dir.split('/')[0]!;
      for (const other of ALL_AGENT_DIRS.filter((d) => d !== mine && !(driver.homeDirs ?? []).includes(d) && d !== (c.id === 'agent' ? '.agents' : ''))) {
        assert.ok(!fs.existsSync(path.join(repo, other)), `${role}: nothing of other agents (${other})`);
      }
    }
    assert.ok(!fs.existsSync(path.join(plan, driver.commandsDir, 'trailspec-run.md')), 'run lives in the code repository only');
    assert.ok(fs.existsSync(path.join(code, driver.commandsDir, 'trailspec-run.md')));
    for (const cmd of ['trailspec-bootstrap.md', 'trailspec-refine.md', 'trailspec-intake.md']) {
      assert.ok(fs.existsSync(path.join(plan, driver.commandsDir, cmd)), cmd);
    }
  });

  test(`[${c.id}] doctor is green in both planes, and update repairs what was deleted`, () => {
    const { plan, code, driver } = setup(c);
    for (const dir of [plan, code]) {
      const result = executeDoctor({ dir, silent: true });
      assert.equal(result.failures, 0, `${dir}: ${JSON.stringify(result.checks.filter((k) => k.level !== 'ok'))}`);
    }
    fs.rmSync(path.join(plan, driver.skills.dir, 'navigator'), { recursive: true });
    fs.rmSync(path.join(plan, driver.commandsDir, 'trailspec-refine.md'));
    fs.rmSync(path.join(plan, c.hookFile));
    assert.ok(executeDoctor({ dir: plan, silent: true }).failures + executeDoctor({ dir: plan, silent: true }).warnings > 0, 'doctor notices the damage');
    executeUpdate({ dirs: [plan], silent: true, cwd: plan });
    assert.ok(fs.existsSync(path.join(plan, driver.skills.dir, 'navigator', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(plan, driver.commandsDir, 'trailspec-refine.md')));
    assert.ok(fs.existsSync(path.join(plan, c.hookFile)));
    assert.equal(executeDoctor({ dir: plan, silent: true }).failures, 0);
  });

  test(`[${c.id}] instruction files keep the user's text and the block is written once`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `trailspec-matrix-instr-${c.id}-`));
    const plan = path.join(root, 'plan');
    const code = path.join(root, 'code');
    const driver = getDriver(c.id)!;
    const file = driver.instructionFiles[0]!;
    fs.mkdirSync(code, { recursive: true });
    fs.writeFileSync(path.join(code, file), '# Regras da casa\n\nNunca mexer em billing/.\n');
    executeDualInit({ planDir: plan, codeDir: code, targets: [c.id], adapter: (c.id === 'agent' ? 'agy' : c.id) as never });
    executeDualInit({ planDir: plan, codeDir: code, targets: [c.id], adapter: (c.id === 'agent' ? 'agy' : c.id) as never });
    const text = fs.readFileSync(path.join(code, file), 'utf8');
    assert.match(text, /Nunca mexer em billing\//);
    assert.equal(text.split(TRAILSPEC_MARKER_START).length - 1, 1, 'one block after running init twice');
  });

  test(`[${c.id}] planner guard: blocks writes to the code repository, allows the plan, via the real hook command`, () => {
    const { plan, code, env } = setup(c);
    const blockedWrite = hook(c, env, 'pre-tool-use', c.write(path.join(code, 'src', 'a.ts'), plan));
    const blockedShell = hook(c, env, 'pre-tool-use', c.shell(`git -C "${code}" commit -m x`, plan));
    for (const r of [blockedWrite, blockedShell]) {
      if (c.denyStyle === 'exit-2') {
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /sessão de código|código/);
      } else {
        assert.equal(r.status, 0);
        assert.equal((JSON.parse(r.stdout) as { decision: string }).decision, 'deny');
      }
    }
    const allowed = hook(c, env, 'pre-tool-use', c.write(path.join(plan, 'stories', '001-x', 'spec-negocio.md'), plan));
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stderr.trim(), '');
    assert.ok(!/deny/.test(allowed.stdout), 'plan edits pass');
  });

  test(`[${c.id}] workspace guard: while a story runs, the code session cannot write outside its repository`, () => {
    const { plan, code, env } = setup(c);
    fs.writeFileSync(path.join(code, '.trailspec', 'state.json'), '{}');
    const outside = hook(c, env, 'pre-tool-use', c.write(path.join(plan, 'STATUS.md'), code));
    if (c.denyStyle === 'exit-2') assert.equal(outside.status, 2, outside.stderr);
    else assert.equal((JSON.parse(outside.stdout) as { decision: string }).decision, 'deny');
    const inside = hook(c, env, 'pre-tool-use', c.write(path.join(code, 'src', 'a.ts'), code));
    assert.equal(inside.status, 0);
    assert.ok(!/deny/.test(inside.stdout));
  });

  test(`[${c.id}] guard.allow and TRAILSPEC_GUARD=off are honored through the hook`, () => {
    const { plan, code, env } = setup(c);
    const shared = path.join(path.dirname(code), 'shared');
    const payload = c.write(path.join(shared, 'x.ts'), plan);
    const denied = (r: ReturnType<typeof hook>): boolean => (c.denyStyle === 'exit-2' ? r.status === 2 : /deny/.test(r.stdout));
    assert.ok(denied(hook(c, env, 'pre-tool-use', payload)), 'outside the plan: blocked');
    executeDualInit({ planDir: plan, codeDir: code, targets: [c.id], adapter: (c.id === 'agent' ? 'agy' : c.id) as never, guardAllow: [`${shared}/**`] });
    assert.ok(!denied(hook(c, env, 'pre-tool-use', payload)), 'guard.allow lets it through');
    assert.ok(denied(hook(c, env, 'pre-tool-use', c.write(path.join(code, 'src', 'a.ts'), plan))), 'the code repository is still blocked');
    assert.ok(!denied(hook(c, { ...env, TRAILSPEC_GUARD: 'off' }, 'pre-tool-use', c.write(path.join(code, 'src', 'a.ts'), plan))), 'TRAILSPEC_GUARD=off');
  });

  test(`[${c.id}] hooks fail open on garbage input and never crash`, () => {
    const { env } = setup(c);
    for (const event of ['pre-tool-use', 'user-prompt', 'session-start']) {
      const r = spawnSync(process.execPath, [CLI, 'hook', event, '--agent', c.hookFlag], { input: 'não é json {{', encoding: 'utf8', env });
      assert.equal(r.status, 0, `${event}: ${r.stderr}`);
    }
  });

  test(`[${c.id}] launch shortcuts: run, bootstrap, refine (nothing, folder, file) open the right folder with the right prompt`, () => {
    const { plan, code } = setup(c);
    const story = path.join(plan, 'stories', '001-x');
    fs.mkdirSync(story, { recursive: true });
    fs.writeFileSync(path.join(story, 'spec-negocio.md'), '# x\n');
    fs.writeFileSync(path.join(plan, 'po.md'), '# Cupom\n');

    const same = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);
    const boot = planLaunch({ kind: 'bootstrap', agent: c.id, cwd: code });
    assert.ok(same(boot.cwd, plan));
    assert.equal(boot.command, c.command);
    assert.deepEqual(boot.args, c.launchArg('/trailspec-bootstrap'));

    assert.deepEqual(planLaunch({ kind: 'refine', agent: c.id, cwd: plan }).args, c.launchArg('/trailspec-refine'));
    assert.deepEqual(planLaunch({ kind: 'refine', storyPath: 'stories/001-x', agent: c.id, cwd: plan }).args, c.launchArg('/trailspec-refine stories/001-x'));
    assert.deepEqual(planLaunch({ kind: 'intake', storyPath: 'stories/002-cupom', agent: c.id, cwd: code }).args, c.launchArg('/trailspec-intake stories/002-cupom'));

    fs.writeFileSync(path.join(story, 'handoff.yaml'), [
      'version: "1.0"', 'story_id: 001-x', 'target_repo: ../../../code', 'base_branch: main', 'feature_branch: feat/x',
      'context_slice: { summary: s, architectural_constraints: [] }',
      'phases: [{ id: phase-1, name: p, agent_role: trailblazer, file_affinity_group: g, allowed_files: [a.txt], instructions: i, acceptance_commands: [] }]',
      'quality_gates: { code_review: false, secops_check_command: "node --version", max_retries: 3 }',
      'documentation: { update_files: [], sync_back_to_plan: false }', '',
    ].join('\n'));
    const run = planLaunch({ kind: 'run', storyPath: story, agent: c.id, cwd: plan });
    assert.ok(same(run.cwd, code), 'run opens the code repository');
    assert.deepEqual(run.args, c.launchArg(`/trailspec-run ${story}`));
    // from the code repository, the story is found through the relative plan link
    const fromCode = planLaunch({ kind: 'run', storyPath: '001-x', agent: c.id, cwd: code });
    assert.ok(same(fromCode.cwd, code));
  });

  test(`[${c.id}] the agent comes from the config when --agent is not given`, () => {
    const { plan, code } = setup(c);
    for (const cwd of [plan, code]) {
      const p = planLaunch({ kind: 'bootstrap', cwd });
      assert.equal(p.command, c.command);
      assert.equal(p.driver.id, c.id);
    }
  });

  test(`[${c.id}] roles: routing a role to your own agent rewrites the skill in this agent's folder, reset restores it`, () => {
    const { plan, driver } = setup(c);
    const skill = path.join(plan, driver.skills.dir, 'scout', 'SKILL.md');
    const original = fs.readFileSync(skill, 'utf8');
    const agentsDir = path.join(plan, driver.discovery.agents[0] ?? driver.skills.dir.replace(/skills$/, 'agents'));
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'meu-refinador.md'), '---\nname: meu-refinador\ndescription: refina negócio\n---\nCorpo.\n');
    executeRoles({ action: 'use', role: 'scout', agent: 'meu-refinador', cwd: plan });
    const bridged = fs.readFileSync(skill, 'utf8');
    assert.match(bridged, /trailspec-route/);
    assert.match(bridged, /meu-refinador/);
    assert.ok(!fs.existsSync(path.join(plan, driver.skills.dir, 'scout.md')));
    executeRoles({ action: 'reset', role: 'scout', cwd: plan });
    assert.equal(fs.readFileSync(skill, 'utf8'), original);
    assert.equal(executeDoctor({ dir: plan, silent: true }).failures, 0);
  });
}

test('the three agents installed together do not step on each other, and doctor stays green', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-matrix-all-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeDualInit({ planDir: plan, codeDir: code, targets: ['claude', 'agent', 'opencode'], adapter: 'claude' });
  for (const c of CASES) {
    assert.ok(fs.existsSync(path.join(plan, c.hookFile)), c.hookFile);
    assert.ok(fs.existsSync(path.join(code, c.hookFile)), c.hookFile);
  }
  for (const dir of [plan, code]) assert.equal(executeDoctor({ dir, silent: true }).failures, 0);
  const agents = fs.readFileSync(path.join(plan, 'AGENTS.md'), 'utf8');
  assert.equal(agents.split(TRAILSPEC_MARKER_START).length - 1, 1, 'AGENTS.md is shared by agy and OpenCode: one block');
});
