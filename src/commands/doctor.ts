import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { isBinaryAvailable, findCustomTool } from '../core/agent-adapter.js';
import { TRAILSPEC_HOOK_COMMAND, TRAILSPEC_SESSION_HOOK_COMMAND } from '../core/claude-hooks.js';
import { getMemoryIndexPath, rebuildIndex } from '../core/memory-index.js';
import {
  CONTROL_PLANE_INSTRUCTION_BLOCK,
  SKILLS_BY_ROLE,
  TRAILSPEC_MARKER_END,
  TRAILSPEC_MARKER_START,
  TARGET_DIR_MAP,
  ensureControlPlaneBase,
  instructionFilesForTargets,
  readTrailspecConfig,
  resolveTemplatesDir,
} from '../core/template-installer.js';
import type { SkillTarget } from '../core/types.js';
import { executeInit } from './init.js';

export type CheckLevel = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  level: CheckLevel;
  message: string;
  /** `--fix` can repair this check. */
  fixable: boolean;
}

export interface DoctorOptions {
  dir?: string;
  fix?: boolean;
  /** Suppress terminal output (used by tests). */
  silent?: boolean;
}

export interface DoctorResult {
  dir: string;
  checks: DoctorCheck[];
  fixed: boolean;
  failures: number;
  warnings: number;
}

function expectedSkillFile(target: SkillTarget, name: string): string {
  const base = TARGET_DIR_MAP[target];
  return target === 'claude'
    ? path.join(base, name.replace(/\.md$/, ''), 'SKILL.md')
    : path.join(base, name);
}

function newestMtime(dir: string, depth = 0): number {
  if (!fs.existsSync(dir) || depth > 5) return 0;
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'legacy') newest = Math.max(newest, newestMtime(p, depth + 1));
    } else if (e.name.endsWith('.md')) {
      newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  }
  return newest;
}

export function runChecks(dir: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const add = (id: string, level: CheckLevel, message: string, fixable = false): void => {
    checks.push({ id, level, message, fixable });
  };

  const config = readTrailspecConfig(dir);
  if (!config) {
    add('config', 'fail', 'Sem .trailspec/config.yaml: rode `trailspec init` neste diretório.');
    return checks;
  }
  add('config', 'ok', `Config válido (${config.role}).`);
  const role = config.role;
  const targets = config.targets ?? [];
  const customTools = config.custom_tools ?? [];

  // PATH + executor
  add(
    'path',
    isBinaryAvailable('trailspec') ? 'ok' : 'warn',
    isBinaryAvailable('trailspec')
      ? '`trailspec` está no PATH.'
      : '`trailspec` não está no PATH: o hook do Claude Code e os comandos das skills não vão funcionar.'
  );
  const adapter = config.default_adapter;
  if (adapter) {
    if (adapter === 'ide-manual') {
      add('adapter', 'ok', 'Executor ide-manual (sem CLI).');
    } else {
      const command = adapter.startsWith('custom:')
        ? findCustomTool(adapter, dir)?.command
        : adapter;
      if (!command) add('adapter', 'fail', `Executor ${adapter} não está em custom_tools.`);
      else if (isBinaryAvailable(command)) add('adapter', 'ok', `Executor ${adapter}: \`${command}\` encontrado.`);
      else add('adapter', 'warn', `Executor ${adapter}: \`${command}\` não encontrado no PATH.`);
    }
  } else {
    add('adapter', 'warn', 'Nenhum executor padrão (default_adapter) definido.');
  }

  // Skills (format + up to date)
  const skillsSrc = path.join(resolveTemplatesDir(), 'skills');
  const skillNames = SKILLS_BY_ROLE[role];
  const problems: string[] = [];
  for (const target of targets) {
    for (const name of skillNames) {
      const dest = path.join(dir, expectedSkillFile(target, name));
      if (!fs.existsSync(dest)) {
        problems.push(`${expectedSkillFile(target, name)} ausente`);
      } else if (fs.readFileSync(dest, 'utf8') !== fs.readFileSync(path.join(skillsSrc, name), 'utf8')) {
        problems.push(`${expectedSkillFile(target, name)} desatualizada`);
      }
      if (target === 'claude' && fs.existsSync(path.join(dir, TARGET_DIR_MAP.claude, name))) {
        problems.push(`${TARGET_DIR_MAP.claude}/${name} está no formato antigo (o Claude Code ignora)`);
      }
    }
  }
  for (const tool of customTools) {
    for (const name of skillNames) {
      const dest = path.join(dir, tool.skills_dir, name);
      if (!fs.existsSync(dest)) problems.push(`${tool.skills_dir}/${name} ausente`);
    }
  }
  if (problems.length === 0) add('skills', 'ok', `Skills instaladas e atualizadas (${skillNames.length} por ferramenta).`);
  else add('skills', 'warn', `Skills: ${problems.slice(0, 4).join('; ')}${problems.length > 4 ? ` … (+${problems.length - 4})` : ''}.`, true);

  // Instruction files carry the current block
  if (role === 'control-plane') {
    const files = new Set(instructionFilesForTargets(targets));
    for (const t of customTools) files.add(t.instruction_file);
    const stale: string[] = [];
    for (const file of files) {
      const p = path.join(dir, file);
      const text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const start = text.indexOf(TRAILSPEC_MARKER_START);
      const end = text.indexOf(TRAILSPEC_MARKER_END);
      const block = start !== -1 && end > start ? text.slice(start + TRAILSPEC_MARKER_START.length, end).trim() : '';
      if (block !== CONTROL_PLANE_INSTRUCTION_BLOCK.trim()) stale.push(file);
    }
    if (stale.length === 0) add('instructions', 'ok', 'Arquivos de instrução com o bloco atual do Trailspec.');
    else add('instructions', 'warn', `Bloco do Trailspec ausente/desatualizado em: ${stale.join(', ')}.`, true);

    // Claude hook
    if (targets.includes('claude')) {
      const settingsPath = path.join(dir, '.claude', 'settings.json');
      let hooked = false;
      try {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
          hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }> | undefined>;
        };
        const has = (event: string, command: string): boolean =>
          Boolean(settings.hooks?.[event]?.some((e) => e.hooks?.some((h) => h.command === command)));
        hooked =
          has('UserPromptSubmit', TRAILSPEC_HOOK_COMMAND) && has('SessionStart', TRAILSPEC_SESSION_HOOK_COMMAND);
      } catch {
        hooked = false;
      }
      if (hooked) add('hook', 'ok', 'Hook do Claude Code registrado.');
      else add('hook', 'warn', 'Hooks do Trailspec (`UserPromptSubmit` e `SessionStart`) ausentes em .claude/settings.json.', true);
    }

    // Memory index
    const indexPath = getMemoryIndexPath(dir);
    if (!fs.existsSync(indexPath)) {
      add('index', 'warn', 'Índice FTS5 ausente.', true);
    } else {
      const newest = Math.max(
        newestMtime(path.join(dir, 'stories')),
        newestMtime(path.join(dir, 'memory-bank', 'decisions')),
        fs.existsSync(path.join(dir, 'constitution.md')) ? fs.statSync(path.join(dir, 'constitution.md')).mtimeMs : 0
      );
      if (newest > fs.statSync(indexPath).mtimeMs) add('index', 'warn', 'Índice FTS5 desatualizado.', true);
      else add('index', 'ok', 'Índice FTS5 atualizado.');
    }
  } else if (config.plan_repo) {
    if (fs.existsSync(config.plan_repo)) add('plan-repo', 'ok', `Control Plane acessível (${config.plan_repo}).`);
    else add('plan-repo', 'fail', `Control Plane não encontrado: ${config.plan_repo}`);
  } else {
    add('plan-repo', 'warn', 'Execution Plane sem plan_repo configurado.');
  }

  // .gitignore
  const gi = path.join(dir, '.gitignore');
  const ignored = fs.existsSync(gi) && /^\.trailspec\/?$/m.test(fs.readFileSync(gi, 'utf8'));
  add('gitignore', ignored ? 'ok' : 'warn', ignored ? '.trailspec/ ignorado pelo Git.' : '.trailspec/ não está no .gitignore.', true);

  return checks;
}

function applyFixes(dir: string, checks: DoctorCheck[]): void {
  const config = readTrailspecConfig(dir);
  if (!config) return;
  const needs = (id: string): boolean => checks.some((c) => c.id === id && c.fixable && c.level !== 'ok');
  const base = {
    targets: config.targets ?? [],
    ...(config.custom_tools?.length ? { customTools: config.custom_tools } : {}),
    ...(config.default_adapter ? { adapter: config.default_adapter } : {}),
  };
  if (config.role === 'control-plane') {
    if (needs('skills') || needs('instructions') || needs('hook') || needs('gitignore')) {
      ensureControlPlaneBase(dir, { ...base, preserveExistingConfig: true });
    }
    if (needs('index')) rebuildIndex(dir);
  } else if (needs('skills') || needs('gitignore')) {
    executeInit({
      role: 'execution-plane',
      targetDir: dir,
      ...(config.plan_repo ? { planRepo: config.plan_repo } : {}),
      ...base,
    });
  }
}

export function executeDoctor(options: DoctorOptions = {}): DoctorResult {
  const dir = path.resolve(options.dir ?? process.cwd());
  let checks = runChecks(dir);
  let fixed = false;
  if (options.fix && checks.some((c) => c.fixable && c.level !== 'ok')) {
    applyFixes(dir, checks);
    checks = runChecks(dir);
    fixed = true;
  }
  const failures = checks.filter((c) => c.level === 'fail').length;
  const warnings = checks.filter((c) => c.level === 'warn').length;
  const result: DoctorResult = { dir, checks, fixed, failures, warnings };
  if (!options.silent) render(result);
  return result;
}

function render(r: DoctorResult): void {
  clack.intro(`Trailspec doctor — ${path.basename(r.dir)}`);
  for (const c of r.checks) {
    const line = `${c.message}${c.level !== 'ok' && c.fixable && !r.fixed ? ' (corrigível com --fix)' : ''}`;
    if (c.level === 'ok') clack.log.success(line);
    else if (c.level === 'warn') clack.log.warn(line);
    else clack.log.error(line);
  }
  const summary =
    r.failures + r.warnings === 0
      ? 'Tudo certo.'
      : `${r.failures} falha(s), ${r.warnings} aviso(s)${r.fixed ? ' após a correção automática' : '. Rode `trailspec doctor --fix` para corrigir o que for possível.'}`;
  clack.outro(summary);
}
