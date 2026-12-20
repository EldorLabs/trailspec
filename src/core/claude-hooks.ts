import fs from 'node:fs';
import path from 'node:path';

export const TRAILSPEC_HOOK_COMMAND = 'trailspec hook user-prompt';
export const TRAILSPEC_SESSION_HOOK_COMMAND = 'trailspec hook session-start';
export const TRAILSPEC_GUARD_HOOK_COMMAND = 'trailspec hook pre-tool-use';
export const TRAILSPEC_GUARD_MATCHER = 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit';

interface HookEntry {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

/**
 * Registers the Trailspec `UserPromptSubmit` hook in `.claude/settings.json`, merging with
 * whatever the user already has. Idempotent; other settings and hooks are untouched.
 */
export function ensureClaudeHooks(
  repoDir: string,
  options: { guardOnly?: boolean } = {}
): 'created' | 'updated' | 'unchanged' {
  const settingsPath = path.join(repoDir, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  const existed = fs.existsSync(settingsPath);
  if (existed) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    } catch {
      return 'unchanged'; // never overwrite a settings file we cannot parse
    }
  }
  const hooks = (settings.hooks ?? {}) as Record<string, HookEntry[]>;
  let changed = false;
  const entries = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
  if (!options.guardOnly && !entries.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_HOOK_COMMAND))) {
    // 10 s cap: the hook must never stall the user's prompt (it normally takes ~0.6 s).
    entries.push({ hooks: [{ type: 'command', command: TRAILSPEC_HOOK_COMMAND, timeout: 10 }] });
    hooks.UserPromptSubmit = entries;
    changed = true;
  }
  // After /clear, /compact or resume the model lost what was injected: reset the per-session memory.
  const sessionEntries = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  if (!options.guardOnly && !sessionEntries.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_SESSION_HOOK_COMMAND))) {
    sessionEntries.push({
      matcher: 'clear|compact|resume',
      hooks: [{ type: 'command', command: TRAILSPEC_SESSION_HOOK_COMMAND, timeout: 10 }],
    });
    hooks.SessionStart = sessionEntries;
    changed = true;
  }
  // Boundary guard: the planner must not change the code repository (see core/guard.ts).
  const guardEntries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  if (!guardEntries.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_GUARD_HOOK_COMMAND))) {
    guardEntries.push({
      matcher: TRAILSPEC_GUARD_MATCHER,
      hooks: [{ type: 'command', command: TRAILSPEC_GUARD_HOOK_COMMAND, timeout: 10 }],
    });
    hooks.PreToolUse = guardEntries;
    changed = true;
  }
  if (!changed) return 'unchanged';
  settings.hooks = hooks;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  return existed ? 'updated' : 'created';
}

/**
 * True when `.claude/settings.json` carries the hooks `ensureClaudeHooks` would write.
 * `guardOnly` (code repository): only the guard is required. Otherwise the prompt and session hooks
 * are required too, and the guard unless it was turned off in the config.
 */
export function claudeHooksOk(repoDir: string, options: { guardOnly: boolean; guardEnabled: boolean }): boolean {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(repoDir, '.claude', 'settings.json'), 'utf8')) as {
      hooks?: Record<string, HookEntry[] | undefined>;
    };
    const has = (event: string, command: string): boolean => Boolean(settings.hooks?.[event]?.some((e) => e.hooks?.some((h) => h.command === command)));
    if (options.guardOnly) return has('PreToolUse', TRAILSPEC_GUARD_HOOK_COMMAND);
    return (
      has('UserPromptSubmit', TRAILSPEC_HOOK_COMMAND) &&
      has('SessionStart', TRAILSPEC_SESSION_HOOK_COMMAND) &&
      (!options.guardEnabled || has('PreToolUse', TRAILSPEC_GUARD_HOOK_COMMAND))
    );
  } catch {
    return false;
  }
}
