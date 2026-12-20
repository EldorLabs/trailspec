import os from 'node:os';
import path from 'node:path';
import { allHomeDirs } from './agent-drivers.js';
import { t } from './i18n.js';
import { matchesAnyPattern } from './path-glob.js';
import type { TrailspecConfig } from './types.js';

/**
 * Boundary guard for the Control Plane session (the planner / `navigator`).
 *
 * The planner may read the code repository, but it must not change it: edits happen outside
 * the planning repository, git and build commands mutate the code repo, pull requests are
 * opened, APKs are built. Those jobs belong to the code session. This module decides, from
 * the tool call Claude Code is about to run, whether to let it through. It is deterministic,
 * never calls a model, and fails open: anything it cannot understand is allowed.
 */

export interface GuardInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

export interface GuardContext {
  /** Absolute path of the planning repository. */
  planRepo: string;
  /** `code_repo` / `code_repos` from `.trailspec/config.yaml`: every code repository the planner must not change. */
  codeRepo?: string | string[] | undefined;
  /** Extra paths the planner may change (`guard.allow`); relative ones resolve against the planning repository. */
  allow?: string[] | undefined;
  home?: string;
  tmp?: string;
}

export interface GuardPolicy {
  enabled: boolean;
  allow: string[];
}

/** Reads `guard` from the config: `false` = off, `{ allow: [...] }` = on with extra writable paths. */
export function guardPolicy(config: Pick<TrailspecConfig, 'guard'> | null | undefined): GuardPolicy {
  const guard = config?.guard;
  if (guard === false) return { enabled: false, allow: [] };
  const allow = typeof guard === 'object' && guard !== null && Array.isArray(guard.allow)
    ? guard.allow.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    : [];
  return { enabled: true, allow };
}

export interface GuardDecision {
  allow: boolean;
  reason?: string;
}

export const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** Tools that only make sense when working on the code repository. */
const BUILD_TOOLS = new Set([
  'flutter',
  'dart',
  'gradle',
  'gradlew',
  'adb',
  'emulator',
  'avdmanager',
  'sdkmanager',
  'bundletool',
  'xcodebuild',
  'pod',
  'fastlane',
]);

/** `gh <group> <action>` calls that change something on GitHub. */
const GH_MUTATIONS: Record<string, Set<string>> = {
  pr: new Set(['create', 'merge', 'close', 'reopen', 'edit', 'ready', 'review', 'comment', 'checkout', 'update-branch', 'lock', 'unlock']),
  release: new Set(['create', 'delete', 'edit', 'upload', 'delete-asset']),
  workflow: new Set(['run', 'enable', 'disable']),
  run: new Set(['rerun', 'cancel', 'delete']),
};

const GIT_ALWAYS_MUTATING = new Set([
  'commit', 'push', 'pull', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'restore',
  'cherry-pick', 'revert', 'clean', 'stash', 'am', 'apply', 'add', 'rm', 'mv', 'init',
]);

export const FS_MUTATORS = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'mv', 'move', 'cp', 'copy', 'mkdir', 'md', 'touch', 'tee',
  'chmod', 'chown', 'ln', 'ni', 'new-item', 'remove-item', 'move-item', 'copy-item', 'set-content',
  'add-content', 'out-file', 'clear-content', 'rename-item', 'ren',
]);

export const WRAPPERS = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec']);

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolves a path written in a shell command; undefined when it depends on the shell. */
export function resolveShellPath(raw: string, cwd: string): string | undefined {
  let p = raw;
  if (!p || p.includes('$') || p.includes('`') || p.includes('*')) return undefined;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  // Git Bash style: /e/development -> E:/development
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  if (m && process.platform === 'win32') p = `${m[1]!.toUpperCase()}:${m[2] ?? '/'}`;
  return path.resolve(cwd, p);
}

interface Statement {
  tokens: string[];
}

/** Splits a command line into statements and tokens, honoring quotes; backslashes stay literal. */
export function parseCommand(command: string): Statement[] {
  const statements: Statement[] = [];
  let tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const pushToken = (): void => {
    if (hasToken) tokens.push(current);
    current = '';
    hasToken = false;
  };
  const pushStatement = (): void => {
    pushToken();
    if (tokens.length > 0) statements.push({ tokens });
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && command[i + 1] === '&')) {
      if (ch === '&' || (ch === '|' && command[i + 1] === '|')) i++;
      pushStatement();
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  pushStatement();
  return statements;
}

export function programName(token: string): string {
  return path.basename(token.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

export const isFlag = (token: string): boolean => token.startsWith('-');

function gitIsMutating(sub: string, args: string[]): boolean {
  if (GIT_ALWAYS_MUTATING.has(sub)) return true;
  const positional = args.filter((a) => !isFlag(a));
  if (sub === 'branch') {
    const writes = ['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream'];
    if (args.some((a) => writes.includes(a))) return true;
    const listing = ['-l', '--list', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--show-current'];
    return !args.some((a) => listing.includes(a)) && positional.length > 0;
  }
  if (sub === 'tag') {
    const writes = ['-d', '--delete', '-a', '-s', '-m', '-f', '--force', '-u'];
    if (args.some((a) => writes.includes(a))) return true;
    return !args.some((a) => ['-l', '--list', '-n'].includes(a)) && positional.length > 0;
  }
  if (sub === 'worktree') return (positional[0] ?? '') !== 'list';
  if (sub === 'remote') return ['add', 'remove', 'rm', 'rename', 'set-url', 'prune', 'set-head'].includes(positional[0] ?? '');
  return false;
}

function parseGit(tokens: string[]): { sub: string; args: string[]; dir?: string } | undefined {
  let dir: string | undefined;
  let i = 1;
  for (; i < tokens.length; i++) {
    const tk = tokens[i]!;
    if (tk === '-C' || tk === '--git-dir' || tk === '--work-tree') {
      if (tk === '-C') dir = tokens[i + 1];
      i++;
      continue;
    }
    if (tk === '-c' || tk === '--namespace') {
      i++;
      continue;
    }
    if (isFlag(tk)) continue;
    break;
  }
  const sub = tokens[i];
  if (!sub) return undefined;
  return { sub, args: tokens.slice(i + 1), ...(dir !== undefined ? { dir } : {}) };
}

function deny(reason: string): GuardDecision {
  return {
    allow: false,
    reason: `${reason} ${t('Para liberar só este caminho: `trailspec guard allow <caminho>`. Para desativar tudo: TRAILSPEC_GUARD=off ou guard: false em .trailspec/config.yaml.')}`,
  };
}

function checkFileTool(input: GuardInput, ctx: GuardContext, cwd: string): GuardDecision {
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof raw !== 'string' || !raw) return { allow: true };
  const target = path.resolve(cwd, raw);
  const home = ctx.home ?? os.homedir();
  const allowed = [ctx.planRepo, ...allHomeDirs().map((dir) => path.join(home, dir)), ctx.tmp ?? os.tmpdir()];
  if (allowed.some((root) => isInside(target, root))) return { allow: true };
  if (ctx.allow && matchesAnyPattern(target, ctx.planRepo, ctx.allow)) return { allow: true };
  return deny(
    t('Bloqueado pelo Trailspec: o planejador só edita o repositório de planejamento ({plan}). Peça à sessão de código para alterar {file}.', {
      plan: ctx.planRepo,
      file: target,
    })
  );
}

function checkShell(command: string, ctx: GuardContext, startCwd: string): GuardDecision {
  const codeRepos = (Array.isArray(ctx.codeRepo) ? ctx.codeRepo : ctx.codeRepo ? [ctx.codeRepo] : []).map((r) => path.resolve(ctx.planRepo, r));
  const codeRepoOf = (target: string): string | undefined => codeRepos.find((repo) => isInside(target, repo));
  const isAllowed = (target: string): boolean => Boolean(ctx.allow && matchesAnyPattern(target, ctx.planRepo, ctx.allow));
  let cwd = startCwd;

  for (const statement of parseCommand(command)) {
    let tokens = statement.tokens;
    // Drop `VAR=value` prefixes and wrappers such as sudo/env/time.
    while (tokens.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!) || WRAPPERS.has(programName(tokens[0]!)))) {
      tokens = tokens.slice(1);
    }
    if (tokens.length === 0) continue;
    const prog = programName(tokens[0]!);

    if (['cd', 'set-location', 'sl', 'pushd'].includes(prog)) {
      const dest = tokens.find((tk, i) => i > 0 && !isFlag(tk));
      const resolved = dest ? resolveShellPath(dest, cwd) : undefined;
      if (resolved) cwd = resolved;
      continue;
    }

    if (BUILD_TOOLS.has(prog)) {
      return deny(
        t('Bloqueado pelo Trailspec: o planejador não executa "{cmd}" (ferramenta do repositório de código). Peça à sessão de código.', {
          cmd: prog,
        })
      );
    }

    if (prog === 'gh') {
      const rest = tokens.slice(1).filter((tk) => !isFlag(tk));
      const group = rest[0];
      const action = rest[1];
      if (group && action && GH_MUTATIONS[group]?.has(action)) {
        return deny(
          t('Bloqueado pelo Trailspec: o planejador não executa "gh {group} {action}". Peça à sessão de código para abrir ou integrar o PR.', {
            group,
            action,
          })
        );
      }
    }

    if (prog === 'git') {
      const parsed = parseGit(tokens);
      if (parsed && gitIsMutating(parsed.sub, parsed.args)) {
        const target = parsed.dir !== undefined ? resolveShellPath(parsed.dir, cwd) : cwd;
        if (target && !isInside(target, ctx.planRepo) && !isAllowed(target)) {
          return deny(
            t('Bloqueado pelo Trailspec: o planejador não altera o repositório de código ({repo}) com "git {sub}". Peça à sessão de código para fazer a mudança ou o PR.', {
              repo: target,
              sub: parsed.sub,
            })
          );
        }
      }
    }

    if (codeRepos.length > 0 && FS_MUTATORS.has(prog)) {
      const paths = tokens.slice(1).filter((tk) => !isFlag(tk));
      for (const p of paths) {
        const resolved = resolveShellPath(p, cwd);
        const hit = resolved ? codeRepoOf(resolved) : undefined;
        if (resolved && hit && !isAllowed(resolved)) {
          return deny(
            t('Bloqueado pelo Trailspec: o planejador não altera o repositório de código ({repo}). Peça à sessão de código.', {
              repo: hit,
            })
          );
        }
      }
    }

    if (codeRepos.length > 0) {
      for (let i = 1; i < tokens.length; i++) {
        const tk = tokens[i]!;
        const dest = tk === '>' || tk === '>>' ? tokens[i + 1] : tk.startsWith('>') ? tk.replace(/^>+/, '') : undefined;
        const resolved = dest ? resolveShellPath(dest, cwd) : undefined;
        const hit = resolved ? codeRepoOf(resolved) : undefined;
        if (resolved && hit && !isAllowed(resolved)) {
          return deny(
            t('Bloqueado pelo Trailspec: o planejador não altera o repositório de código ({repo}). Peça à sessão de código.', {
              repo: hit,
            })
          );
        }
      }
    }
  }
  return { allow: true };
}

/** Decides whether the planner may run this tool call. Never throws: unknown input is allowed. */
export function evaluateGuard(input: GuardInput, ctx: GuardContext): GuardDecision {
  try {
    const tool = input.tool_name ?? '';
    const cwd = input.cwd ? path.resolve(input.cwd) : process.cwd();
    if (FILE_TOOLS.has(tool)) return checkFileTool(input, ctx, cwd);
    if (SHELL_TOOLS.has(tool)) {
      const command = input.tool_input?.command;
      if (typeof command !== 'string' || !command.trim()) return { allow: true };
      return checkShell(command, ctx, cwd);
    }
    return { allow: true };
  } catch {
    return { allow: true };
  }
}
