import os from 'node:os';
import path from 'node:path';
import { allHomeDirs } from './agent-drivers.js';
import { t } from './i18n.js';
import { matchesAnyPattern } from './path-glob.js';
import {
  FILE_TOOLS,
  FS_MUTATORS,
  SHELL_TOOLS,
  WRAPPERS,
  isFlag,
  isInside,
  parseCommand,
  programName,
  resolveShellPath,
  type GuardDecision,
  type GuardInput,
} from './guard.js';

/**
 * Workspace guard for the Execution Plane while a story runs: the code agent may change anything
 * inside the code repository, but nothing outside it (no editing the planning repository, no
 * writing into other projects). Deterministic, no model, fails open on anything it cannot read.
 */

export interface WorkspaceGuardContext {
  /** Absolute path of the code repository (the workspace). */
  workspace: string;
  /** Extra paths the code agent may change (`guard.allow`); relative ones resolve against the workspace. */
  allow?: string[] | undefined;
  home?: string;
  tmp?: string;
}

const NULL_DEVICES = new Set(['/dev/null', 'nul', 'NUL', '$null']);
/** Commands whose LAST path is the only one they write to (the others are only read). */
const WRITES_LAST_ONLY = new Set(['cp', 'copy', 'copy-item', 'ln']);

function deny(workspace: string, target: string): GuardDecision {
  return {
    allow: false,
    reason: t('Bloqueado pelo Trailspec: durante a execução da história, o agente só altera o repositório de código ({workspace}); {target} fica fora dele. Se for realmente necessário, peça ao usuário. Para liberar só este caminho: `trailspec guard allow <caminho>`. Para desativar tudo: TRAILSPEC_GUARD=off ou guard: false em .trailspec/config.yaml.', {
      workspace,
      target,
    }),
  };
}

function outside(target: string, ctx: WorkspaceGuardContext): boolean {
  const home = ctx.home ?? os.homedir();
  const allowed = [ctx.workspace, ...allHomeDirs().map((dir) => path.join(home, dir)), ctx.tmp ?? os.tmpdir()];
  if (allowed.some((root) => isInside(target, root))) return false;
  return !(ctx.allow && matchesAnyPattern(target, ctx.workspace, ctx.allow));
}

export function evaluateWorkspaceGuard(input: GuardInput, ctx: WorkspaceGuardContext): GuardDecision {
  try {
    const tool = input.tool_name ?? '';
    const cwd = input.cwd ? path.resolve(input.cwd) : process.cwd();

    if (FILE_TOOLS.has(tool)) {
      const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
      if (typeof raw !== 'string' || !raw) return { allow: true };
      const target = path.resolve(cwd, raw);
      return outside(target, ctx) ? deny(ctx.workspace, target) : { allow: true };
    }

    if (!SHELL_TOOLS.has(tool)) return { allow: true };
    const command = input.tool_input?.command;
    if (typeof command !== 'string' || !command.trim()) return { allow: true };

    let current = cwd;
    for (const statement of parseCommand(command)) {
      let tokens = statement.tokens;
      while (tokens.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!) || WRAPPERS.has(programName(tokens[0]!)))) {
        tokens = tokens.slice(1);
      }
      if (tokens.length === 0) continue;
      const prog = programName(tokens[0]!);

      if (['cd', 'set-location', 'sl', 'pushd'].includes(prog)) {
        const dest = tokens.find((tk, i) => i > 0 && !isFlag(tk));
        const resolved = dest ? resolveShellPath(dest, current) : undefined;
        if (resolved) current = resolved;
        continue;
      }

      if (FS_MUTATORS.has(prog)) {
        const args = tokens.slice(1).filter((tk) => !isFlag(tk) && !NULL_DEVICES.has(tk));
        const written = WRITES_LAST_ONLY.has(prog) ? args.slice(-1) : args;
        for (const arg of written) {
          const resolved = resolveShellPath(arg, current);
          if (resolved && outside(resolved, ctx)) return deny(ctx.workspace, resolved);
        }
      }

      for (let i = 1; i < tokens.length; i++) {
        const tk = tokens[i]!;
        const dest = tk === '>' || tk === '>>' ? tokens[i + 1] : tk.startsWith('>') ? tk.replace(/^>+/, '') : undefined;
        if (!dest || NULL_DEVICES.has(dest) || dest.startsWith('&')) continue;
        const resolved = resolveShellPath(dest, current);
        if (resolved && outside(resolved, ctx)) return deny(ctx.workspace, resolved);
      }
    }
    return { allow: true };
  } catch {
    return { allow: true };
  }
}
