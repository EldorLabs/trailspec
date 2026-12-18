import fs from 'node:fs';
import path from 'node:path';
import type { SkillTarget } from './types.js';

/**
 * Hook wiring for the agents other than Claude Code, so the guard and the injected context are not
 * a Claude-only feature:
 *  - Antigravity CLI (`agy`, target `agent`): `.agents/hooks.json` (PreToolUse, PreInvocation, SessionStart).
 *  - OpenCode (target `opencode`): a generated plugin in `.opencode/plugins/` (`tool.execute.before`).
 * Both call back into `trailspec hook <event> --agent <name>`, which normalizes the input.
 */

export type HookAgent = 'claude' | 'agy' | 'opencode';

export const AGY_HOOKS_FILE = path.join('.agents', 'hooks.json');
export const OPENCODE_PLUGIN_FILE = path.join('.opencode', 'plugins', 'trailspec-guard.js');
export const AGY_HOOK_KEY = 'trailspec';
export const AGY_GUARD_MATCHER = 'run_command|write_file|edit_file';
export const OPENCODE_PLUGIN_MARKER = '// trailspec-generated';

const agyCommand = (event: string): string => `trailspec hook ${event} --agent agy`;

type FileAction = 'created' | 'updated' | 'unchanged';

function agyHooksBlock(guardOnly: boolean): Record<string, unknown> {
  const handler = (event: string): Record<string, unknown> => ({ type: 'command', command: agyCommand(event), timeout: 10 });
  return {
    PreToolUse: [{ matcher: AGY_GUARD_MATCHER, hooks: [handler('pre-tool-use')] }],
    ...(guardOnly ? {} : { SessionStart: [handler('session-start')], PreInvocation: [handler('user-prompt')] }),
  };
}

/** Registers the Trailspec hooks in `.agents/hooks.json`, keeping every other hook the user has. */
export function ensureAgyHooks(repoDir: string, options: { guardOnly?: boolean } = {}): FileAction {
  const file = path.join(repoDir, AGY_HOOKS_FILE);
  let current: Record<string, unknown> = {};
  const existed = fs.existsSync(file);
  if (existed) {
    try {
      current = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return 'unchanged'; // never overwrite a file we cannot parse
    }
  }
  const block = agyHooksBlock(options.guardOnly === true);
  if (JSON.stringify(current[AGY_HOOK_KEY]) === JSON.stringify(block)) return 'unchanged';
  current[AGY_HOOK_KEY] = block;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  return existed ? 'updated' : 'created';
}

export function agyHooksOk(repoDir: string, options: { guardOnly?: boolean } = {}): boolean {
  try {
    const current = JSON.parse(fs.readFileSync(path.join(repoDir, AGY_HOOKS_FILE), 'utf8')) as Record<string, unknown>;
    return JSON.stringify(current[AGY_HOOK_KEY]) === JSON.stringify(agyHooksBlock(options.guardOnly === true));
  } catch {
    return false;
  }
}

/**
 * One file for both OpenCode plugin generations (the docs support this "dual" default export): V1 reads `server()`,
 * V2 reads `id` + `setup()`. The planning repository also gets the per-prompt context; the code repository only the guard.
 * The system prompt is rebuilt on every model request, so the context is sent in full each time: a compaction or a new
 * session cannot lose it (the equivalent of Claude Code's SessionStart reset).
 */
export function openCodePluginSource(guardOnly: boolean): string {
  const context = guardOnly
    ? ''
    : `
const contexts = new Map();
const contextFor = (sessionID, prompt, cwd) => {
  const r = run(["user-prompt"], { prompt, session_id: sessionID, cwd });
  return r && r.status === 0 ? String(r.stdout || "").trim() : "";
};
const remember = (sessionID, text, cwd) => {
  try {
    if (sessionID && text) contexts.set(sessionID, contextFor(sessionID, text, cwd));
  } catch {}
};
`;
  const v2 = guardOnly
    ? ''
    : `
    await ctx.session.hook("prompt", (event) => remember(event.sessionID, event.prompt && event.prompt.text, cwd));
    await ctx.session.hook("context", (event) => {
      const text = contexts.get(event.sessionID);
      if (text) event.system.push({ type: "text", text });
    });`;
  const v1 = guardOnly
    ? ''
    : `
      "chat.message": async (input, output) => {
        const text = (output.parts || []).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\\n");
        remember(input.sessionID, text, directory);
      },
      "experimental.chat.system.transform": async (input, output) => {
        const text = input.sessionID ? contexts.get(input.sessionID) : undefined;
        if (text) output.system.push(text);
      },`;
  return `${OPENCODE_PLUGIN_MARKER} - do not edit: \`trailspec update\` rewrites this file.
// Asks \`trailspec hook\` before each tool call (exit code 2 blocks it)${guardOnly ? '' : ' and injects the planning context per prompt'}. Fails open.
import { spawnSync } from "node:child_process";

const run = (args, payload) => {
  try {
    return spawnSync("trailspec", ["hook", ...args, "--agent", "opencode"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10000,
      shell: process.platform === "win32",
    });
  } catch {
    return undefined;
  }
};
const verdict = (tool, args, cwd) => {
  const r = run(["pre-tool-use"], { tool, args: args || {}, cwd });
  if (r && r.status === 2 && r.stderr) throw new Error(String(r.stderr).trim());
};
${context}
export default {
  id: "trailspec-guard",
  async setup(ctx) {
    const cwd = (ctx.location && ctx.location.directory) || process.cwd();
    await ctx.tool.hook("execute.before", (event) => verdict(event.tool, event.input, cwd));${v2}
  },
  async server({ directory }) {
    return {
      "tool.execute.before": async (input, output) => verdict(input.tool, output.args, directory),${v1}
    };
  },
};
`;
}

/** Writes the OpenCode plugin. A file with the same name that is not ours is left alone. */
export function ensureOpenCodePlugin(repoDir: string, options: { guardOnly?: boolean } = {}): FileAction {
  const file = path.join(repoDir, OPENCODE_PLUGIN_FILE);
  const source = openCodePluginSource(options.guardOnly === true);
  const existed = fs.existsSync(file);
  if (existed) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.startsWith(OPENCODE_PLUGIN_MARKER)) return 'unchanged';
    if (text === source) return 'unchanged';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source, 'utf8');
  return existed ? 'updated' : 'created';
}

export function openCodePluginOk(repoDir: string, options: { guardOnly?: boolean } = {}): boolean {
  try {
    return fs.readFileSync(path.join(repoDir, OPENCODE_PLUGIN_FILE), 'utf8') === openCodePluginSource(options.guardOnly === true);
  } catch {
    return false;
  }
}

/** Installs the hooks of every non-Claude target. Returns what happened to each file. */
export function ensureAgentHooks(
  repoDir: string,
  targets: SkillTarget[],
  options: { guardOnly?: boolean } = {}
): Record<string, FileAction> {
  const actions: Record<string, FileAction> = {};
  if (targets.includes('agent')) actions[AGY_HOOKS_FILE.split(path.sep).join('/')] = ensureAgyHooks(repoDir, options);
  if (targets.includes('opencode')) actions[OPENCODE_PLUGIN_FILE.split(path.sep).join('/')] = ensureOpenCodePlugin(repoDir, options);
  return actions;
}

// ---------------------------------------------------------------------------------------------
// Input normalization: every agent's payload becomes the Claude-shaped one the guard understands.
// ---------------------------------------------------------------------------------------------

const AGY_TOOLS: Record<string, string> = { run_command: 'Bash', write_file: 'Write', edit_file: 'Edit' };
const OPENCODE_TOOLS: Record<string, string> = { bash: 'Bash', write: 'Write', edit: 'Edit', patch: 'MultiEdit', multiedit: 'MultiEdit' };

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const asString = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

export function normalizeHookInput(agent: HookAgent, event: 'user-prompt' | 'session-start' | 'pre-tool-use', raw: string): string {
  if (agent === 'claude') return raw;
  let data: Json;
  try {
    data = asObject(JSON.parse(raw));
  } catch {
    return raw;
  }
  if (agent === 'agy') {
    const workspace = Array.isArray(data.workspacePaths) ? asString(data.workspacePaths[0]) : undefined;
    const cwd = asString(data.cwd) ?? workspace;
    const common = { ...(cwd ? { cwd } : {}), ...(asString(data.conversationId) ? { session_id: asString(data.conversationId) } : {}) };
    if (event === 'user-prompt') return JSON.stringify({ ...common, prompt: asString(data.lastUserInput) ?? '' });
    if (event === 'session-start') return JSON.stringify(common);
    const call = asObject(data.toolCall);
    const name = asString(call.name) ?? '';
    const args = asObject(call.args);
    const toolName = AGY_TOOLS[name] ?? name;
    const toolInput = name === 'run_command' ? { command: args.CommandLine } : AGY_TOOLS[name] ? { file_path: args.Path } : args;
    return JSON.stringify({ ...common, tool_name: toolName, tool_input: toolInput });
  }
  // opencode: the plugin sends { tool, args, cwd } for tools, and an already Claude-shaped payload for prompts.
  if (event !== 'pre-tool-use') return raw;
  const name = (asString(data.tool) ?? '').toLowerCase();
  const args = asObject(data.args);
  const toolName = OPENCODE_TOOLS[name] ?? name;
  const toolInput = name === 'bash' ? { command: args.command } : OPENCODE_TOOLS[name] ? { file_path: args.filePath ?? args.path } : args;
  return JSON.stringify({ ...(asString(data.cwd) ? { cwd: asString(data.cwd) } : {}), tool_name: toolName, tool_input: toolInput });
}

export function inputCwd(raw: string): string | undefined {
  try {
    return asString(asObject(JSON.parse(raw)).cwd);
  } catch {
    return undefined;
  }
}

/** Antigravity reads decisions from stdout JSON (exit 0), not from exit codes. */
export const agyDenyOutput = (reason: string): string => JSON.stringify({ decision: 'deny', reason });
export const agyContextOutput = (text: string): string =>
  JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
