import fs from 'node:fs';
import path from 'node:path';

export const TRAILSPEC_HOOK_COMMAND = 'trailspec hook user-prompt';
export const TRAILSPEC_SESSION_HOOK_COMMAND = 'trailspec hook session-start';

interface HookEntry {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

/**
 * Registers the Trailspec `UserPromptSubmit` hook in `.claude/settings.json`, merging with
 * whatever the user already has. Idempotent; other settings and hooks are untouched.
 */
export function ensureClaudeHooks(repoDir: string): 'created' | 'updated' | 'unchanged' {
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
  if (!entries.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_HOOK_COMMAND))) {
    // 10 s cap: the hook must never stall the user's prompt (it normally takes ~0.6 s).
    entries.push({ hooks: [{ type: 'command', command: TRAILSPEC_HOOK_COMMAND, timeout: 10 }] });
    hooks.UserPromptSubmit = entries;
    changed = true;
  }
  // After /clear, /compact or resume the model lost what was injected: reset the per-session memory.
  const sessionEntries = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  if (!sessionEntries.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_SESSION_HOOK_COMMAND))) {
    sessionEntries.push({
      matcher: 'clear|compact|resume',
      hooks: [{ type: 'command', command: TRAILSPEC_SESSION_HOOK_COMMAND, timeout: 10 }],
    });
    hooks.SessionStart = sessionEntries;
    changed = true;
  }
  if (!changed) return 'unchanged';
  settings.hooks = hooks;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  return existed ? 'updated' : 'created';
}
