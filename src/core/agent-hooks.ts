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

export const OPENCODE_PLUGIN_SOURCE = `${OPENCODE_PLUGIN_MARKER} - do not edit: \`trailspec update\` rewrites this file.
// Asks \`trailspec hook pre-tool-use\` before each tool call; exit code 2 blocks the call. Fails open.
import { spawnSync } from "node:child_process";

export const TrailspecGuard = async ({ directory }) => ({
  "tool.execute.before": async (input, output) => {
    let result;
    try {
      result = spawnSync("trailspec", ["hook", "pre-tool-use", "--agent", "opencode"], {
        input: JSON.stringify({ tool: input.tool, args: output.args ?? {}, cwd: directory }),
        encoding: "utf8",
        timeout: 10000,
        shell: process.platform === "win32",
      });
    } catch {
      return;
    }
    if (result && result.status === 2 && result.stderr) throw new Error(result.stderr.trim());
  },
});
`;

/** Writes the OpenCode guard plugin. A file with the same name that is not ours is left alone. */
export function ensureOpenCodePlugin(repoDir: string): FileAction {
  const file = path.join(repoDir, OPENCODE_PLUGIN_FILE);
  const existed = fs.existsSync(file);
  if (existed) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.startsWith(OPENCODE_PLUGIN_MARKER)) return 'unchanged';
    if (text === OPENCODE_PLUGIN_SOURCE) return 'unchanged';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, OPENCODE_PLUGIN_SOURCE, 'utf8');
  return existed ? 'updated' : 'created';
}

export function openCodePluginOk(repoDir: string): boolean {
  try {
    return fs.readFileSync(path.join(repoDir, OPENCODE_PLUGIN_FILE), 'utf8') === OPENCODE_PLUGIN_SOURCE;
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
  if (targets.includes('opencode')) actions[OPENCODE_PLUGIN_FILE.split(path.sep).join('/')] = ensureOpenCodePlugin(repoDir);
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
  // opencode: the plugin sends { tool, args, cwd }.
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
