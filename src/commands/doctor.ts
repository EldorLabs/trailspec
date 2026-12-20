import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { isBinaryAvailable, findCustomTool } from '../core/agent-adapter.js';
import { agyHooksOk, openCodePluginOk } from '../core/agent-hooks.js';
import { codeRepoEntries } from '../core/code-repos.js';
import { detectWorkspaceAgents } from '../core/roles.js';
import { guardPolicy } from '../core/guard.js';
import { TRAILSPEC_GUARD_HOOK_COMMAND, TRAILSPEC_HOOK_COMMAND, TRAILSPEC_SESSION_HOOK_COMMAND } from '../core/claude-hooks.js';
import { getMemoryIndexPath, rebuildIndex } from '../core/memory-index.js';
import { gitignoreState,
  controlPlaneInstructionBlock,
  SKILLS_BY_ROLE,
  TRAILSPEC_MARKER_END,
  TRAILSPEC_MARKER_START,
  COMMAND_DIR_MAP,
  EXECUTION_COMMANDS,
  TARGET_DIR_MAP,
  commandsSourceFor,
  ensureControlPlaneBase,
  instructionFilesForTargets,
  readTrailspecConfig,
  expectedSkillContent,
} from '../core/template-installer.js';
import type { SkillTarget } from '../core/types.js';
import { executeInit } from './init.js';
import { t } from '../core/i18n.js';
import { markGlyph } from '../core/brand.js';
import { resolveContentLang } from '../core/content-lang.js';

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
    add('config', 'fail', t('Sem .trailspec/config.yaml: rode `trailspec init` neste diretório.'));
    return checks;
  }
  add('config', 'ok', t(`Config válido ({role}).`, { role: config.role }));
  const routes = Object.entries(config.roles ?? {});
  if (routes.length > 0) {
    const known = new Set(detectWorkspaceAgents(dir).map((agent) => agent.name));
    for (const [role, route] of routes) {
      const missing = (route.kind === 'subagent' || route.kind === 'skill') && !known.has(route.agent);
      if (missing) add('roles', 'warn', t('Papel {role} roteado para "{agent}", mas não encontrei esse agente no workspace.', { role, agent: route.agent }));
      else add('roles', 'ok', t('Papel {role} roteado para {agent}.', { role, agent: route.agent }));
    }
  }
  const policy = guardPolicy(config);
  if (!policy.enabled) add('config', 'warn', t('Guarda desligada (guard: false): nada impede o agente de alterar fora do repositório.'));
  else if (policy.allow.length > 0) add('config', 'ok', t('Guarda ativa; caminhos extras permitidos: {list}.', { list: policy.allow.join(', ') }));
  const role = config.role;
  const targets = config.targets ?? [];
  // Hooks of the agents other than Claude Code (Antigravity `agy`, OpenCode): the same guard, their own wiring.
  const addAgentHookChecks = (guardOnly: boolean): void => {
    if (targets.includes('agent')) {
      if (agyHooksOk(dir, { guardOnly })) add('hook', 'ok', t('Hooks do Antigravity registrados (.agents/hooks.json).'));
      else add('hook', 'warn', t('Hooks do Trailspec ausentes ou desatualizados em .agents/hooks.json (Antigravity).'), true);
    }
    if (targets.includes('opencode')) {
      if (openCodePluginOk(dir, { guardOnly })) add('hook', 'ok', t('Plugin de guarda do OpenCode registrado (.opencode/plugins).'));
      else add('hook', 'warn', t('Plugin de guarda do OpenCode ausente ou desatualizado em .opencode/plugins/trailspec-guard.js.'), true);
    }
  };
  const customTools = config.custom_tools ?? [];

  // PATH + executor
  add(
    'path',
    isBinaryAvailable('trailspec') ? 'ok' : 'warn',
    isBinaryAvailable('trailspec')
      ? t('`trailspec` está no PATH.')
      : t('`trailspec` não está no PATH: o hook do Claude Code e os comandos das skills não vão funcionar.')
  );
  const adapter = config.default_adapter;
  if (adapter) {
    if (adapter === 'ide-manual') {
      add('adapter', 'ok', t('Executor ide-manual (sem CLI).'));
    } else {
      const command = adapter.startsWith('custom:')
        ? findCustomTool(adapter, dir)?.command
        : adapter;
      if (!command) add('adapter', 'fail', t(`Executor {adapter} não está em custom_tools.`, { adapter: adapter }));
      else if (isBinaryAvailable(command)) add('adapter', 'ok', t(`Executor {adapter}: \`{command}\` encontrado.`, { adapter: adapter, command: command }));
      else add('adapter', 'warn', t(`Executor {adapter}: \`{command}\` não encontrado no PATH.`, { adapter: adapter, command: command }));
    }
  } else {
    add('adapter', 'warn', t('Nenhum executor padrão (default_adapter) definido.'));
  }

  // Skills (format + up to date)
  const lang = resolveContentLang(dir);
  const skillNames = SKILLS_BY_ROLE[role];
  const problems: string[] = [];
  for (const target of targets) {
    for (const name of skillNames) {
      const dest = path.join(dir, expectedSkillFile(target, name));
      if (!fs.existsSync(dest)) {
        problems.push(t('{file} ausente', { file: expectedSkillFile(target, name) }));
      } else if (fs.readFileSync(dest, 'utf8') !== expectedSkillContent(dir, name, lang)) {
        problems.push(t('{file} desatualizada', { file: expectedSkillFile(target, name) }));
      }
      if (target === 'claude' && fs.existsSync(path.join(dir, TARGET_DIR_MAP.claude, name))) {
        problems.push(t(`{claude}/{name} está no formato antigo (o Claude Code ignora)`, { claude: TARGET_DIR_MAP.claude, name: name }));
      }
    }
  }
  for (const tool of customTools) {
    for (const name of skillNames) {
      const dest = path.join(dir, tool.skills_dir, name);
      if (!fs.existsSync(dest)) problems.push(t('{file} ausente', { file: `${tool.skills_dir}/${name}` }));
    }
  }
  if (problems.length === 0) add('skills', 'ok', t('Skills instaladas e atualizadas ({count} por ferramenta).', { count: skillNames.length }));
  else add('skills', 'warn', t('Skills: {list}{more}.', { list: problems.slice(0, 4).join('; '), more: problems.length > 4 ? ` … (+${problems.length - 4})` : '' }), true);

  // Slash commands (/trailspec-run) and the workspace guard of the Execution Plane
  if (role === 'execution-plane') {
    if (targets.includes('claude') && config.guard !== false) {
      let guarded = false;
      try {
        const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')) as {
          hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }> | undefined>;
        };
        guarded = Boolean(settings.hooks?.PreToolUse?.some((e) => e.hooks?.some((h) => h.command === TRAILSPEC_GUARD_HOOK_COMMAND)));
      } catch {
        guarded = false;
      }
      if (guarded) add('hook', 'ok', t('Guarda do workspace registrada (o agente de código fica dentro do repositório durante a história).'));
      else add('hook', 'warn', t('Guarda do workspace (`PreToolUse`) ausente em .claude/settings.json.'), true);
    }
    if (config.guard !== false) addAgentHookChecks(true);
    const stale: string[] = [];
    for (const target of targets) {
      for (const name of EXECUTION_COMMANDS) {
        const rel = path.join(COMMAND_DIR_MAP[target], name);
        const dest = path.join(dir, rel);
        const source = path.join(commandsSourceFor(lang), name);
        if (!fs.existsSync(dest)) stale.push(t('{file} ausente', { file: rel }));
        else if (fs.readFileSync(dest, 'utf8') !== fs.readFileSync(source, 'utf8')) stale.push(t('{file} desatualizada', { file: rel }));
      }
    }
    if (stale.length === 0) add('commands', 'ok', t('Comandos de barra instalados e atualizados (/trailspec-run).'));
    else add('commands', 'warn', t('Comandos de barra: {list}.', { list: stale.join('; ') }), true);
  }

  // Loose .md files in .claude/skills: Claude Code only discovers <name>/SKILL.md, so these are silently ignored.
  if (targets.includes('claude')) {
    const claudeSkills = path.join(dir, TARGET_DIR_MAP.claude);
    const trailspecNames = new Set(skillNames);
    const loose = fs.existsSync(claudeSkills)
      ? fs.readdirSync(claudeSkills, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.md') && !trailspecNames.has(e.name))
          .map((e) => e.name)
      : [];
    if (loose.length > 0) {
      add('loose-skills', 'warn', t(`Arquivos soltos em {dir} que o Claude Code ignora: {list}. Para virarem skills, mova cada um para <nome>/SKILL.md com frontmatter (name, description).`, { dir: TARGET_DIR_MAP.claude, list: loose.join(', ') }));
    }
  }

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
      if (block !== controlPlaneInstructionBlock(lang).trim()) stale.push(file);
    }
    if (stale.length === 0) add('instructions', 'ok', t('Arquivos de instrução com o bloco atual do Trailspec.'));
    else add('instructions', 'warn', t('Bloco do Trailspec ausente/desatualizado em: {files}.', { files: stale.join(', ') }), true);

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
          has('UserPromptSubmit', TRAILSPEC_HOOK_COMMAND) &&
          has('SessionStart', TRAILSPEC_SESSION_HOOK_COMMAND) &&
          (config.guard === false || has('PreToolUse', TRAILSPEC_GUARD_HOOK_COMMAND));
      } catch {
        hooked = false;
      }
      if (hooked) add('hook', 'ok', t('Hook do Claude Code registrado.'));
      else add('hook', 'warn', t('Hooks do Trailspec (`UserPromptSubmit`, `SessionStart` e `PreToolUse`) ausentes em .claude/settings.json.'), true);
    }
    addAgentHookChecks(false);

    // Memory index
    const indexPath = getMemoryIndexPath(dir);
    if (!fs.existsSync(indexPath)) {
      add('index', 'warn', t('Índice FTS5 ausente.'), true);
    } else {
      const newest = Math.max(
        newestMtime(path.join(dir, 'stories')),
        newestMtime(path.join(dir, 'memory-bank', 'decisions')),
        fs.existsSync(path.join(dir, 'constitution.md')) ? fs.statSync(path.join(dir, 'constitution.md')).mtimeMs : 0
      );
      if (newest > fs.statSync(indexPath).mtimeMs) add('index', 'warn', t('Índice FTS5 desatualizado.'), true);
      else add('index', 'ok', t('Índice FTS5 atualizado.'));
    }
    // 1:N — every linked code repository must still exist.
    for (const entry of codeRepoEntries(dir, config)) {
      if (!fs.existsSync(entry.root)) add('code-repo', 'warn', t('Repositório de código vinculado não encontrado: {repo}', { repo: entry.root }));
      else if (!entry.wildcard) add('code-repo', 'ok', t('Repositório de código acessível ({repo}).', { repo: entry.root }));
      else if (entry.matches.length === 0) add('code-repo', 'warn', t('O curinga {entry} ainda não encontrou nenhuma pasta.', { entry: entry.entry }));
      else add('code-repo', 'ok', t('Curinga {entry}: {count} pasta(s) dentro de {root}.', { entry: entry.entry, count: entry.matches.length, root: entry.root }));
    }
  } else if (config.plan_repo) {
    if (fs.existsSync(config.plan_repo)) add('plan-repo', 'ok', t(`Control Plane acessível ({plan_repo}).`, { plan_repo: config.plan_repo }));
    else add('plan-repo', 'fail', t(`Control Plane não encontrado: {plan_repo}`, { plan_repo: config.plan_repo }));
  } else {
    add('plan-repo', 'warn', t('Execution Plane sem plan_repo configurado.'));
  }

  // .gitignore
  if (config.role === 'control-plane') {
    // The Control Plane versions its config and migration records; only temporary files are ignored.
    const state = gitignoreState(dir);
    if (state.wholeFolder) {
      add('gitignore', 'warn', t('.trailspec/ inteiro está ignorado pelo Git: config.yaml e os registros da migração não são versionados. `doctor --fix` ignora só os arquivos temporários.'), true);
    } else if (state.granular) {
      add('gitignore', 'ok', t('.trailspec/: só os arquivos temporários são ignorados pelo Git (a configuração é versionada).'));
    } else {
      add('gitignore', 'warn', t('Os arquivos temporários de .trailspec/ não estão no .gitignore.'), true);
    }
  } else {
    const gi = path.join(dir, '.gitignore');
    const ignored = fs.existsSync(gi) && /^\.trailspec\/?$/m.test(fs.readFileSync(gi, 'utf8'));
    add('gitignore', ignored ? 'ok' : 'warn', ignored ? t('.trailspec/ ignorado pelo Git.') : t('.trailspec/ não está no .gitignore.'), true);
  }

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
      ensureControlPlaneBase(dir, { ...base, preserveExistingConfig: true, migrateLegacyGitignore: true });
    }
    if (needs('index')) rebuildIndex(dir);
  } else if (needs('skills') || needs('gitignore') || needs('commands') || needs('hook')) {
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
  clack.intro(`${markGlyph(0)}  Trailspec doctor — ${path.basename(r.dir)}`);
  for (const c of r.checks) {
    const line = `${c.message}${c.level !== 'ok' && c.fixable && !r.fixed ? t(' (corrigível com --fix)') : ''}`;
    if (c.level === 'ok') clack.log.success(line);
    else if (c.level === 'warn') clack.log.warn(line);
    else clack.log.error(line);
  }
  const summary =
    r.failures + r.warnings === 0
      ? t('Tudo certo.')
      : `${t('{failures} falha(s), {warnings} aviso(s)', { failures: r.failures, warnings: r.warnings })}${r.fixed ? t(' após a correção automática') : t('. Rode `trailspec doctor --fix` para corrigir o que for possível.')}`;
  clack.outro(summary);
}
