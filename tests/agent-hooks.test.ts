import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeDoctor } from '../src/commands/doctor.js';
import { buildPreToolUseBlock, buildUserPromptContext } from '../src/commands/hook.js';
import { executeInit } from '../src/commands/init.js';
import {
  AGY_HOOKS_FILE,
  OPENCODE_PLUGIN_FILE,
  OPENCODE_PLUGIN_MARKER,
  ensureOpenCodePlugin,
  normalizeHookInput,
} from '../src/core/agent-hooks.js';

function fixture(targets: Array<'agent' | 'claude' | 'opencode'>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-agenthooks-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  executeInit({ role: 'control-plane', targetDir: plan, codeRepo: code, targets, adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets, adapter: 'claude' });
  return { root, plan, code };
}

test('agy: native payload becomes the guard input, and the guard decides the same way', () => {
  const { root, plan, code } = fixture(['agent']);
  fs.writeFileSync(path.join(code, '.trailspec', 'state.json'), '{}');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(root, 'scratch');
  try {
    const write = (target: string) =>
      JSON.stringify({ hookEventName: 'PreToolUse', cwd: code, toolCall: { id: '1', name: 'write_file', args: { Path: target, Content: 'x' } } });
    const outside = normalizeHookInput('agy', 'pre-tool-use', write(path.join(plan, 'STATUS.md')));
    assert.deepEqual(JSON.parse(outside), { cwd: code, tool_name: 'Write', tool_input: { file_path: path.join(plan, 'STATUS.md') } });
    assert.match(buildPreToolUseBlock(outside, code) ?? '', /só altera o repositório de código/);
    assert.equal(buildPreToolUseBlock(normalizeHookInput('agy', 'pre-tool-use', write(path.join(code, 'a.js'))), code), undefined);

    const rm = JSON.stringify({ cwd: code, toolCall: { name: 'run_command', args: { CommandLine: `rm -rf ${path.join(plan, 'stories')}` } } });
    assert.match(buildPreToolUseBlock(normalizeHookInput('agy', 'pre-tool-use', rm), code) ?? '', /só altera o repositório de código/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('opencode: the plugin payload is normalized too', () => {
  const edit = normalizeHookInput('opencode', 'pre-tool-use', JSON.stringify({ tool: 'edit', args: { filePath: '/x/a.ts' }, cwd: '/x' }));
  assert.deepEqual(JSON.parse(edit), { cwd: '/x', tool_name: 'Edit', tool_input: { file_path: '/x/a.ts' } });
  const bash = normalizeHookInput('opencode', 'pre-tool-use', JSON.stringify({ tool: 'bash', args: { command: 'ls' } }));
  assert.deepEqual(JSON.parse(bash), { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(normalizeHookInput('claude', 'pre-tool-use', '{"a":1}'), '{"a":1}');
});

test('agy: the prompt hook injects once per user prompt, not on every model call', () => {
  const { plan } = fixture(['agent']);
  const call = (prompt: string) =>
    buildUserPromptContext(
      normalizeHookInput('agy', 'user-prompt', JSON.stringify({ conversationId: 'c1', lastUserInput: prompt, cwd: plan })),
      plan,
      { skipRepeatedPrompt: true }
    );
  assert.match(call('como está o projeto hoje?'), /Trailspec/);
  assert.equal(call('como está o projeto hoje?'), '', 'same prompt, next model call: nothing');
  assert.match(call('e as pendências de segurança?'), /Trailspec/, 'a new prompt injects again');
});

test('init installs the hooks of each target; the code repo gets the guard only; user hooks survive', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-agenthooks2-'));
  const plan = path.join(root, 'plan');
  const code = path.join(root, 'code');
  fs.mkdirSync(path.join(plan, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(plan, AGY_HOOKS_FILE), JSON.stringify({ mine: { Stop: [{ type: 'command', command: 'echo bye' }] } }));
  executeInit({ role: 'control-plane', targetDir: plan, targets: ['agent', 'opencode'], adapter: 'claude' });
  executeInit({ role: 'execution-plane', targetDir: code, planRepo: plan, targets: ['agent', 'opencode'], adapter: 'claude' });

  const planHooks = JSON.parse(fs.readFileSync(path.join(plan, AGY_HOOKS_FILE), 'utf8')) as Record<string, Record<string, unknown>>;
  assert.ok(planHooks.mine, 'the user hook is kept');
  assert.deepEqual(Object.keys(planHooks.trailspec!).sort(), ['PreInvocation', 'PreToolUse', 'SessionStart']);
  const codeHooks = JSON.parse(fs.readFileSync(path.join(code, AGY_HOOKS_FILE), 'utf8')) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(codeHooks.trailspec!), ['PreToolUse']);
  assert.ok(fs.readFileSync(path.join(code, OPENCODE_PLUGIN_FILE), 'utf8').startsWith(OPENCODE_PLUGIN_MARKER));

  assert.equal(executeDoctor({ dir: plan, silent: true }).checks.filter((c) => c.id === 'hook').every((c) => c.level === 'ok'), true);
  assert.equal(executeDoctor({ dir: code, silent: true }).checks.filter((c) => c.id === 'hook').every((c) => c.level === 'ok'), true);

  // Broken install: doctor warns and --fix repairs both.
  fs.rmSync(path.join(code, AGY_HOOKS_FILE));
  fs.rmSync(path.join(code, OPENCODE_PLUGIN_FILE));
  const broken = executeDoctor({ dir: code, silent: true });
  assert.ok(broken.checks.some((c) => c.id === 'hook' && c.level === 'warn'));
  executeDoctor({ dir: code, silent: true, fix: true });
  assert.ok(fs.existsSync(path.join(code, AGY_HOOKS_FILE)));
  assert.ok(fs.existsSync(path.join(code, OPENCODE_PLUGIN_FILE)));
});

test('a plugin file with our name that we did not write is left alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-oc-'));
  const file = path.join(dir, OPENCODE_PLUGIN_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '// my own plugin\n');
  assert.equal(ensureOpenCodePlugin(dir), 'unchanged');
  assert.equal(fs.readFileSync(file, 'utf8'), '// my own plugin\n');
});

test('cli: agy gets a deny JSON with exit 0, opencode gets exit 2 with the reason on stderr', () => {
  const { root, plan, code } = fixture(['agent', 'opencode']);
  fs.writeFileSync(path.join(code, '.trailspec', 'state.json'), '{}');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, TEMP: path.join(root, 's'), TMP: path.join(root, 's'), TMPDIR: path.join(root, 's'), NO_COLOR: '1' };
  const run = (agent: string, payload: unknown) =>
    spawnSync(process.execPath, [cli, 'hook', 'pre-tool-use', '--agent', agent], { input: JSON.stringify(payload), encoding: 'utf8', env });

  const agy = run('agy', { cwd: code, toolCall: { name: 'edit_file', args: { Path: path.join(plan, 'STATUS.md') } } });
  assert.equal(agy.status, 0);
  const decision = JSON.parse(agy.stdout) as { decision: string; reason: string };
  assert.equal(decision.decision, 'deny');
  assert.match(decision.reason, /só altera o repositório de código/);

  const oc = run('opencode', { tool: 'write', args: { filePath: path.join(plan, 'STATUS.md') }, cwd: code });
  assert.equal(oc.status, 2);
  assert.match(oc.stderr, /só altera o repositório de código/);

  const ok = run('opencode', { tool: 'write', args: { filePath: path.join(code, 'a.js') }, cwd: code });
  assert.equal(ok.status, 0);
});

test('opencode plugin: real run of the generated file, V1 and V2 shapes, guard and per-prompt context', async () => {
  const { root, plan, code } = fixture(['opencode']);
  const pluginFile = path.join(plan, OPENCODE_PLUGIN_FILE);
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const shims = path.join(root, 'bin');
  fs.mkdirSync(shims, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(shims, 'trailspec.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(shims, 'trailspec'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  }
  const saved = { PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.PATH = `${shims}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(root, 'scratch');
  try {
    const mod = (await import(pathToFileURL(pluginFile).href)) as {
      default: {
        id: string;
        setup: (ctx: unknown) => Promise<void>;
        server: (input: { directory: string }) => Promise<Record<string, (...a: any[]) => Promise<void>>>;
      };
    };
    const plugin = mod.default;
    assert.equal(plugin.id, 'trailspec-guard');

    // V1 (server hooks)
    const hooks = await plugin.server({ directory: plan });
    await assert.rejects(
      hooks['tool.execute.before']!({ tool: 'edit' }, { args: { filePath: path.join(code, 'lib', 'a.dart') } }),
      /Control Plane|repositório|plano|planejamento|código/i
    );
    await hooks['tool.execute.before']!({ tool: 'edit' }, { args: { filePath: path.join(plan, 'notes.md') } });
    await hooks['chat.message']!({ sessionID: 's1' }, { parts: [{ type: 'text', text: 'como está o projeto hoje?' }] });
    const system: string[] = [];
    await hooks['experimental.chat.system.transform']!({ sessionID: 's1' }, { system });
    assert.equal(system.length, 1);
    assert.match(system[0]!, /Trailspec/);
    // The context is sent again on every model request of the turn (and in a later turn it is still full).
    const again: string[] = [];
    await hooks['experimental.chat.system.transform']!({ sessionID: 's1' }, { system: again });
    assert.equal(again[0], system[0]);

    // V2 (setup hooks)
    const registered: Record<string, (event: any) => unknown> = {};
    const ctx = {
      location: { directory: plan },
      tool: { hook: async (name: string, cb: (e: any) => unknown) => void (registered[`tool.${name}`] = cb) },
      session: { hook: async (name: string, cb: (e: any) => unknown) => void (registered[`session.${name}`] = cb) },
    };
    await plugin.setup(ctx);
    assert.throws(() => registered['tool.execute.before']!({ tool: 'write', input: { filePath: path.join(code, 'x.dart') } }));
    registered['tool.execute.before']!({ tool: 'write', input: { filePath: path.join(plan, 'x.md') } });
    registered['session.prompt']!({ sessionID: 's2', prompt: { text: 'o que falta entregar?' } });
    const event = { sessionID: 's2', system: [] as Array<{ type: string; text: string }> };
    registered['session.context']!(event);
    assert.equal(event.system.length, 1);
    assert.match(event.system[0]!.text, /Trailspec/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('opencode plugin in the code repository is guard-only', () => {
  const { code } = fixture(['opencode']);
  const text = fs.readFileSync(path.join(code, OPENCODE_PLUGIN_FILE), 'utf8');
  assert.ok(text.includes('tool.execute.before'));
  assert.ok(!text.includes('chat.message') && !text.includes('system.transform'));
});
