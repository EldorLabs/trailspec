import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { isBinaryAvailable, findCustomTool } from '../core/agent-adapter.js';
import { driversFor, unknownTargets, type AgentDriver } from '../core/agent-drivers.js';
import { codeRepoEntries, resolveLink } from '../core/code-repos.js';
import { detectWorkspaceAgents } from '../core/roles.js';
import { guardPolicy } from '../core/guard.js';
import { getMemoryIndexPath, rebuildIndex } from '../core/memory-index.js';
import { gitignoreState,
  controlPlaneInstructionBlock,
  SKILLS_BY_ROLE,
  TRAILSPEC_MARKER_END,
  TRAILSPEC_MARKER_START,
  commandsForRole,
  commandsSourceFor,
  ensureControlPlaneBase,
  instructionFilesForTargets,
  readTrailspecConfig,
  expectedSkillContent,
} from '../core/template-installer.js';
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

function expectedSkillFile(driver: AgentDriver, name: string): string {
  return driver.skills.layout === 'folder'
    ? path.join(driver.skills.dir, name.replace(/\.md$/, ''), 'SKILL.md')
    : path.join(driver.skills.dir, name);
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
  const drivers = driversFor(targets, dir);
  for (const id of unknownTargets(targets, dir)) {
    add('agents', 'warn', t('O agente "{id}" está em targets, mas nenhum driver o declara (.trailspec/agents/{id}.yaml ou registerAgentDriver).', { id }));
  }
  // Hooks (guard, context): every driver that has hooks reports its own state.
  const addHookChecks = (): void => {
    for (const driver of drivers) {
      for (const finding of driver.hooks?.inspect({ repoDir: dir, plane: role, guardEnabled: guardPolicy(config).enabled }) ?? []) {
        add('hook', finding.level, finding.message, finding.fixable);
      }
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
  for (const driver of drivers) {
    for (const name of skillNames) {
      const dest = path.join(dir, expectedSkillFile(driver, name));
      if (!fs.existsSync(dest)) {
        problems.push(t('{file} ausente', { file: expectedSkillFile(driver, name) }));
      } else if (fs.readFileSync(dest, 'utf8') !== expectedSkillContent(dir, name, lang)) {
        problems.push(t('{file} desatualizada', { file: expectedSkillFile(driver, name) }));
      }
      if (driver.skills.layout === 'folder' && fs.existsSync(path.join(dir, driver.skills.dir, name))) {
        problems.push(t(`{dir}/{name} está no formato antigo ({label} ignora)`, { dir: driver.skills.dir, name, label: driver.label }));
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

  // Slash commands (/trailspec-run, /trailspec-bootstrap, /trailspec-refine) and, in the Execution Plane, the workspace guard
  {
    if (role === 'execution-plane') addHookChecks();
    const stale: string[] = [];
    for (const driver of drivers) {
      for (const name of commandsForRole(role)) {
        const rel = path.join(driver.commandsDir, name);
        const dest = path.join(dir, rel);
        const source = path.join(commandsSourceFor(lang), name);
        if (!fs.existsSync(dest)) stale.push(t('{file} ausente', { file: rel }));
        else if (fs.readFileSync(dest, 'utf8') !== fs.readFileSync(source, 'utf8')) stale.push(t('{file} desatualizada', { file: rel }));
      }
    }
    if (stale.length === 0) add('commands', 'ok', t('Comandos de barra instalados e atualizados ({names}).', { names: commandsForRole(role).map((n) => `/${n.replace(/\.md$/, '')}`).join(', ') }));
    else add('commands', 'warn', t('Comandos de barra: {list}.', { list: stale.join('; ') }), true);
  }

  // Loose .md files in a skills folder whose CLI only discovers <name>/SKILL.md are silently ignored.
  for (const driver of drivers.filter((d) => d.skills.layout === 'folder')) {
    const skillsDir = path.join(dir, driver.skills.dir);
    const trailspecNames = new Set(skillNames);
    const loose = fs.existsSync(skillsDir)
      ? fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.md') && !trailspecNames.has(e.name))
          .map((e) => e.name)
      : [];
    if (loose.length > 0) {
      add('loose-skills', 'warn', t(`Arquivos soltos em {dir} que {label} ignora: {list}. Para virarem skills, mova cada um para <nome>/SKILL.md com frontmatter (name, description).`, { dir: driver.skills.dir, label: driver.label, list: loose.join(', ') }));
    }
  }

  // Instruction files carry the current block
  if (role === 'control-plane') {
    const files = new Set(instructionFilesForTargets(targets, dir));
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

    addHookChecks();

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
    const planAbs = resolveLink(dir, config.plan_repo);
    if (fs.existsSync(planAbs)) add('plan-repo', 'ok', t(`Control Plane acessível ({plan_repo}).`, { plan_repo: planAbs }));
    else add('plan-repo', 'fail', t(`Control Plane não encontrado: {plan_repo}`, { plan_repo: planAbs }));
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
      ...(config.plan_repo ? { planRepo: resolveLink(dir, config.plan_repo) } : {}),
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
