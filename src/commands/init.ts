import * as clack from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { defaultAdapterModels } from '../core/agent-adapter.js';
import { isBinaryAvailable } from '../core/agent-runner.js';
import { PROMPT_CANCEL, multiselectPrompt, selectPrompt } from '../core/prompt.js';
import { ensureGitRepository, isGitRepository } from '../core/git-ops.js';
import { detectStack, type StackDetectionResult } from '../core/stack-detector.js';
import {
  DEFAULT_TARGETS,
  appendTrailspecBlockNonDestructive,
  createFileIfMissing,
  ensureControlPlaneBase,
  ensureGitignoreEntry,
  installCommandsForRole,
  installSkillsForRole,
  instructionFilesForTargets,
  installCustomTools,
  readTrailspecConfig,
  writeTrailspecConfig,
} from '../core/template-installer.js';
import type { AdapterName, CustomTool, PlaneRole, RoleRoute, SkillTarget, TrailspecConfig } from '../core/types.js';
import { executeBootstrap, type BootstrapOptions, type BootstrapResult } from './bootstrap.js';
import {
  detectLegacyPlanFiles,
  executeMigratePlan,
  type MigratePlanOptions,
  type MigratePlanResult,
} from './migrate-plan.js';
import { runMigrateCleanupFlow } from './migrate-cleanup-flow.js';
import { t } from '../core/i18n.js';
import { colorLevel, logoBlock, markGlyph } from '../core/brand.js';
import { VERSION } from '../core/version.js';
import { executionPlaneNotice } from '../core/setup-notice.js';
import { registerRepo } from '../core/registry.js';
import { ROUTABLE_ROLES, detectWorkspaceAgents, type DetectedAgent } from '../core/roles.js';
import { isWildcardEntry, wildcardRoot } from '../core/code-repos.js';
import { executeGuard } from './guard.js';
import { executeRepos } from './repos.js';
import { executeRoles } from './roles.js';
import { driversFor, ensureHooks, listDrivers } from '../core/agent-drivers.js';
import { pick, resolveContentLang, type ContentLang } from '../core/content-lang.js';

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface InitOptions {
  role: PlaneRole;
  planRepo?: string;
  codeRepo?: string;
  targetDir?: string;
  targets?: SkillTarget[];
  customTools?: CustomTool[];
  adapter?: AdapterName;
}

export interface InitResult {
  role: PlaneRole;
  targetDir: string;
  installedSkills: string[];
  fileActions: Record<string, string>;
  detectedStack?: StackDetectionResult;
  legacyPlanFiles?: string[];
}

export interface DualInitOptions {
  planDir: string;
  /** Primary code repository (or the folder in front of a wildcard). */
  codeDir: string;
  /**
   * Every code repository this plan drives (1:N). Each entry is a repository path or a wildcard
   * such as `services/*` (the folder in front of the wildcard owns `.trailspec/`). The first entry
   * is the primary one; when omitted, `codeDir` is the only repository.
   */
  codeDirs?: string[];
  targets?: SkillTarget[];
  customTools?: CustomTool[];
  adapter?: AdapterName;
  initGit?: boolean;
  /** Roles handed to the user's own agents right after setup (same as `trailspec roles use`). */
  roles?: Record<string, RoleRoute>;
  /** Extra paths the planner agent may edit (`guard.allow`, same as `trailspec guard allow`). */
  guardAllow?: string[];
}

export interface DualInitResult {
  planResult: InitResult;
  codeResult: InitResult;
  gitInitialized: {
    plan: boolean;
    code: boolean;
  };
  brownfieldDetected: boolean;
}

export type InitCwdCategory = 'empty' | 'code' | 'docs';

export type InteractiveSetupMode =
  | 'new-project'
  | 'brownfield'
  | 'control-plane-here'
  | 'custom';

export interface InitContextDetection {
  cwd: string;
  dirName: string;
  cwdCategory: InitCwdCategory;
  isEmpty: boolean;
  hasCode: boolean;
  hasDocs: boolean;
  isGitRepo: boolean;
  detectedStack: StackDetectionResult;
  suggestedPlanDir: string;
  suggestedCodeDir: string;
}

export interface InteractiveInitOptions {
  cwd?: string;
  targets?: SkillTarget[];
  customTools?: CustomTool[];
  adapter?: AdapterName;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  runBootstrap?: (opts: BootstrapOptions) => Promise<BootstrapResult>;
  runMigratePlan?: (opts: MigratePlanOptions) => Promise<MigratePlanResult>;
}

export interface InteractiveInitResult {
  mode: InteractiveSetupMode;
  dualResult: DualInitResult;
  bootstrapResult?: BootstrapResult;
  migratePlanResult?: MigratePlanResult;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EXTRA_CODE_MANIFESTS = new Set([
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'requirements.txt',
  'tsconfig.json',
  'Makefile',
  'CMakeLists.txt',
  'pubspec.yaml',
  'mix.exs',
]);

const CODE_DIRECTORIES = new Set([
  'src',
  'app',
  'lib',
  'cmd',
  'pkg',
  'internal',
  'services',
  'components',
  'pages',
  'api',
  'tests',
  '__tests__',
]);

const CODE_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.go',
  '.py',
  '.rs',
  '.rb',
  '.java',
  '.kt',
  '.cs',
  '.cpp',
  '.c',
  '.php',
  '.swift',
  '.dart',
]);

function isDirectoryEffectivelyEmpty(dir: string): boolean {
  if (!fs.existsSync(dir)) return true;
  const ignored = new Set(['.git', '.trailspec', '.DS_Store', 'Thumbs.db']);
  const entries = fs.readdirSync(dir).filter((name) => !ignored.has(name));
  return entries.length === 0;
}

function hasCodeSignals(cwd: string, stack: StackDetectionResult): boolean {
  if (stack.manifests.length > 0) return true;
  if (!fs.existsSync(cwd)) return false;

  const entries = fs.readdirSync(cwd, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory() && CODE_DIRECTORIES.has(entry.name)) {
      return true;
    }
    if (entry.isFile()) {
      if (EXTRA_CODE_MANIFESTS.has(entry.name)) return true;
      if (/\.(sln|csproj)$/i.test(entry.name)) return true;
      const ext = path.extname(entry.name).toLowerCase();
      if (CODE_FILE_EXTENSIONS.has(ext)) return true;
    }
  }
  return false;
}

function deriveBaseProjectName(dirName: string): string {
  if (dirName.endsWith('-plan') && dirName.length > 5) {
    return dirName.slice(0, -5);
  }
  if (dirName.endsWith('-code') && dirName.length > 5) {
    return dirName.slice(0, -5);
  }
  return dirName;
}

function sanitizeProjectSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'meu-produto';
}

export function detectInitContext(targetDir?: string): InitContextDetection {
  const cwd = path.resolve(targetDir ?? process.cwd());
  const dirName = path.basename(cwd);
  const baseName = deriveBaseProjectName(dirName);
  const detectedStack = detectStack(cwd);
  const isEmpty = isDirectoryEffectivelyEmpty(cwd);

  let cwdCategory: InitCwdCategory;
  if (isEmpty) {
    cwdCategory = 'empty';
  } else if (hasCodeSignals(cwd, detectedStack)) {
    cwdCategory = 'code';
  } else {
    cwdCategory = 'docs';
  }

  const hasCode = cwdCategory === 'code';
  const hasDocs = cwdCategory === 'docs';
  const isGitRepo = fs.existsSync(cwd) ? isGitRepository(cwd) : false;
  const suggestedPlanDir = path.resolve(cwd, '..', `${baseName}-plan`);
  const suggestedCodeDir = path.resolve(cwd, '..', `${baseName}-code`);

  return {
    cwd,
    dirName,
    cwdCategory,
    isEmpty,
    hasCode,
    hasDocs,
    isGitRepo,
    detectedStack,
    suggestedPlanDir,
    suggestedCodeDir,
  };
}

function buildExecutionPlaneBlock(
  planRepo: string | undefined,
  stack: StackDetectionResult,
  lang: ContentLang
): string {
  const testHint =
    stack.suggestedTestCommands.length > 0
      ? stack.suggestedTestCommands.join(' | ')
      : pick(lang, { pt: 'definir comando de teste', en: 'define the test command' });
  const lintHint =
    stack.suggestedLintCommands.length > 0
      ? stack.suggestedLintCommands.join(' | ')
      : pick(lang, { pt: 'definir comando de lint', en: 'define the lint command' });

  return [
    '## Trailspec Execution Plane',
    '',
    `- **Control Plane:** \`${planRepo ?? pick(lang, { pt: '(não vinculado)', en: '(not linked)' })}\``,
    `- **${pick(lang, { pt: 'Stack detectada', en: 'Detected stack' })}:** ${stack.languages.length > 0 ? stack.languages.join(', ') : pick(lang, { pt: 'não identificada', en: 'not identified' })}`,
    `- **${pick(lang, { pt: 'Comandos sugeridos (test)', en: 'Suggested commands (test)' })}:** \`${testHint}\``,
    `- **${pick(lang, { pt: 'Comandos sugeridos (lint/check)', en: 'Suggested commands (lint/check)' })}:** \`${lintHint}\``,
    pick(lang, {
      pt: '- **Isolamento de Contexto:** Leia apenas `AGENTS.md`, `.trailspec/current-task.yaml` e os `allowed_files` da fase ativa.',
      en: '- **Context Isolation:** Read only `AGENTS.md`, `.trailspec/current-task.yaml` and the `allowed_files` of the active phase.',
    }),
    pick(lang, {
      pt: '- **Circuit Breaker:** Em falhas de gate, leia `.trailspec/last-error.log` usando a skill `sentinel` (máx. 3 tentativas).',
      en: '- **Circuit Breaker:** On gate failures, read `.trailspec/last-error.log` using the `sentinel` skill (max 3 attempts).',
    }),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Core init logic
// ---------------------------------------------------------------------------

/** Configures one plane and remembers the repository so `trailspec update --all` can find it. */
export function executeInit(options: InitOptions): InitResult {
  const result = initPlane(options);
  registerRepo(result.targetDir);
  return result;
}

function initPlane(options: InitOptions): InitResult {
  const targetDir = path.resolve(options.targetDir ?? process.cwd());
  const targets: SkillTarget[] = options.targets ?? DEFAULT_TARGETS;
  const fileActions: Record<string, string> = {};

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  if (options.role === 'control-plane') {
    const legacyPlanFiles = detectLegacyPlanFiles(targetDir);
    const { fileActions: baseActions, installedSkills } = ensureControlPlaneBase(
      targetDir,
      {
        ...(options.codeRepo ? { codeRepo: options.codeRepo } : {}),
        targets,
        ...(options.customTools ? { customTools: options.customTools } : {}),
        ...(options.adapter ? { adapter: options.adapter } : {}),
      }
    );

    return {
      role: 'control-plane',
      targetDir,
      installedSkills,
      fileActions: baseActions,
      ...(legacyPlanFiles.length > 0 ? { legacyPlanFiles } : {}),
    };
  }

  // Execution Plane (Non-Destructive)
  const detectedStack = detectStack(targetDir);
  const resolvedPlanRepo = options.planRepo
    ? path.relative(targetDir, path.resolve(options.planRepo)) || '.'
    : undefined;
  const lang = resolveContentLang(targetDir);
  const block = buildExecutionPlaneBlock(resolvedPlanRepo, detectedStack, lang);

  for (const fileName of instructionFilesForTargets(targets)) {
    fileActions[fileName] = appendTrailspecBlockNonDestructive(
      path.join(targetDir, fileName),
      block,
      `# ${fileName}`
    );
  }
  fileActions['.gitignore'] = ensureGitignoreEntry(targetDir, '.trailspec/');

  const changelogCreated = createFileIfMissing(
    path.join(targetDir, 'docs', 'arch-changelog.md'),
    [
      '# Architecture Changelog',
      '',
      pick(lang, { pt: 'Registro vivo de entregas técnicas validadas pelo Trailspec.', en: 'Living record of technical deliveries validated by Trailspec.' }),
      '',
    ].join('\n')
  );
  fileActions['docs/arch-changelog.md'] = changelogCreated ? 'created' : 'preserved';

  const priorConfig = readTrailspecConfig(targetDir);
  const priorGuard = priorConfig?.guard;
  const config: TrailspecConfig = {
    version: '1.0',
    role: 'execution-plane',
    content_language: lang,
    ...(priorGuard !== undefined ? { guard: priorGuard } : {}),
    ...(priorConfig?.roles ? { roles: priorConfig.roles } : {}),
    targets,
    ...(options.customTools?.length ? { custom_tools: options.customTools } : {}),
    ...(options.planRepo ? { plan_repo: path.resolve(options.planRepo) } : {}),
    ...(options.adapter ? { default_adapter: options.adapter } : {}),
    ...(defaultAdapterModels(options.adapter)
      ? {
          adapters: {
            [options.adapter as AdapterName]: { models: defaultAdapterModels(options.adapter)! },
          } as NonNullable<TrailspecConfig['adapters']>,
        }
      : {}),
  };
  writeTrailspecConfig(targetDir, config);
  fileActions['.trailspec/config.yaml'] = 'written';

  // While a story runs, the code agent stays inside this repository (core/workspace-guard.ts).
  Object.assign(fileActions, ensureHooks(targetDir, targets, { guardOnly: true }));

  const installedSkills = [
    ...installSkillsForRole(targetDir, 'execution-plane', targets, lang),
    ...installCommandsForRole(targetDir, 'execution-plane', targets, lang),
  ];
  if (options.customTools?.length) {
    Object.assign(
      fileActions,
      installCustomTools(targetDir, 'execution-plane', options.customTools, block)
    );
  }
  return {
    role: 'execution-plane',
    targetDir,
    installedSkills,
    fileActions,
    detectedStack,
  };
}

export function executeDualInit(options: DualInitOptions): DualInitResult {
  const planDir = path.resolve(options.planDir);
  const entries = (options.codeDirs && options.codeDirs.length > 0 ? options.codeDirs : [options.codeDir]).map((e) => path.resolve(e));
  // A wildcard first entry: the folder before the `*` is the primary Execution Plane.
  const codeDir = isWildcardEntry(entries[0]!) ? wildcardRoot(entries[0]!) : entries[0]!;

  if (planDir === codeDir) {
    throw new Error(
      t(`Control Plane e Execution Plane devem estar em diretórios separados (recebido: {planDir}).`, { planDir: planDir })
    );
  }

  const planWasEmptyOrNew = isDirectoryEffectivelyEmpty(planDir);
  const codeWasEmptyOrNew = isDirectoryEffectivelyEmpty(codeDir);
  const brownfieldDetected = !codeWasEmptyOrNew;

  fs.mkdirSync(planDir, { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });

  const shouldInitPlanGit = options.initGit ?? planWasEmptyOrNew;
  const shouldInitCodeGit = options.initGit ?? codeWasEmptyOrNew;

  const gitInitPlan = shouldInitPlanGit ? ensureGitRepository(planDir) : false;
  const gitInitCode = shouldInitCodeGit ? ensureGitRepository(codeDir) : false;

  const planResult = executeInit({
    role: 'control-plane',
    targetDir: planDir,
    codeRepo: codeDir,
    ...(options.targets ? { targets: options.targets } : {}),
    ...(options.customTools ? { customTools: options.customTools } : {}),
    ...(options.adapter ? { adapter: options.adapter } : {}),
  });

  const codeResult = executeInit({
    role: 'execution-plane',
    targetDir: codeDir,
    planRepo: planDir,
    ...(options.targets ? { targets: options.targets } : {}),
    ...(options.customTools ? { customTools: options.customTools } : {}),
    ...(options.adapter ? { adapter: options.adapter } : {}),
  });

  // 1:N — the remaining repositories (and wildcards) join the plan; each gets its own setup.
  const extra = entries.filter((e) => e !== codeDir);
  if (extra.length > 0) {
    for (const entry of extra.filter((e) => !isWildcardEntry(e))) {
      const isNew = isDirectoryEffectivelyEmpty(entry);
      fs.mkdirSync(entry, { recursive: true });
      if (options.initGit ?? isNew) ensureGitRepository(entry);
    }
    executeRepos({ action: 'add', paths: extra, cwd: planDir });
    // `services/*` replaces its own root as the link.
    if (!entries.includes(codeDir)) executeRepos({ action: 'remove', paths: [codeDir], cwd: planDir });
  }

  if (options.guardAllow && options.guardAllow.length > 0) {
    executeGuard({ action: 'allow', paths: options.guardAllow, cwd: planDir });
  }

  for (const [role, route] of Object.entries(options.roles ?? {})) {
    executeRoles({ action: 'use', role, agent: route.agent, ...(route.kind ? { kind: route.kind } : {}), cwd: planDir });
  }

  return {
    planResult,
    codeResult,
    gitInitialized: {
      plan: gitInitPlan,
      code: gitInitCode,
    },
    brownfieldDetected,
  };
}

// ---------------------------------------------------------------------------
// Legacy interactive init (stdin/stdout injectable — used by tests)
// ---------------------------------------------------------------------------

function writeLine(out: NodeJS.WritableStream, message = ''): void {
  out.write(`${message}\n`);
}

function parseModeChoice(
  answer: string,
  defaultMode: 'a' | 'b' | 'c' | 'd'
): InteractiveSetupMode {
  const normalized = answer.trim().toLowerCase() || defaultMode;
  if (normalized === 'a' || normalized === '1') return 'new-project';
  if (normalized === 'b' || normalized === '2') return 'brownfield';
  if (normalized === 'c' || normalized === '3') return 'custom';
  if (normalized === 'd' || normalized === '4') return 'control-plane-here';
  throw new Error(t(`Opção de setup inválida: "{answer}". Escolha a, b, c ou d.`, { answer: answer }));
}

function createPromptSession(
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream
): { ask: (questionText: string) => Promise<string>; close: () => void } {
  const isTTY = Boolean((stdin as { isTTY?: boolean }).isTTY);
  const rl = readline.createInterface({ input: stdin, terminal: isTTY });
  const bufferedLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let closed = false;

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(line);
    } else {
      bufferedLines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      waiter?.('');
    }
  });

  return {
    async ask(questionText: string): Promise<string> {
      stdout.write(questionText);
      if (bufferedLines.length > 0) {
        return bufferedLines.shift() ?? '';
      }
      if (closed) {
        return '';
      }
      return new Promise<string>((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      rl.close();
    },
  };
}

export async function executeInteractiveInit(
  options: InteractiveInitOptions = {}
): Promise<InteractiveInitResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const context = detectInitContext(cwd);

  const prompt = createPromptSession(stdin, stdout);
  try {
    writeLine(stdout, '');
    writeLine(stdout, '=== Trailspec Interactive Onboarding (@eldorlabs/trailspec) ===');
    if (context.cwdCategory === 'code') {
      const stackText =
        context.detectedStack.languages.length > 0
          ? context.detectedStack.languages.join(', ')
          : t('arquivos/pastas de código detectados');
      writeLine(stdout, t(`Contexto detectado: repositório de código em {cwd} ({stackText}).`, { cwd: cwd, stackText: stackText }));
    } else if (context.cwdCategory === 'docs') {
      writeLine(
        stdout,
        t(`Contexto detectado: repositório de documentação/planejamento em {cwd}.`, { cwd: cwd })
      );
    } else {
      writeLine(stdout, t(`Contexto detectado: diretório limpo em {cwd}.`, { cwd: cwd }));
    }
    writeLine(stdout, '');
    writeLine(stdout, 'Escolha o modo de setup:');
    writeLine(
      stdout,
      t('  a) Criar novo projeto completo aqui - cria <nome>-plan e <nome>-code com Git e skills')
    );
    writeLine(
      stdout,
      t(`  b) Usar este diretório como Execution Plane (Código) - conecta a {suggestedPlanDir}`, { suggestedPlanDir: context.suggestedPlanDir })
    );
    writeLine(
      stdout,
      '  c) Caminhos Customizados - informar manualmente Control Plane e Execution Plane'
    );
    writeLine(
      stdout,
      t(`  d) Usar este diretório como Control Plane (Planejamento) - conecta a {suggestedCodeDir}`, { suggestedCodeDir: context.suggestedCodeDir })
    );

    const defaultOption: 'a' | 'b' | 'd' =
      context.cwdCategory === 'code'
        ? 'b'
        : context.cwdCategory === 'docs'
          ? 'd'
          : 'a';
    const rawChoice = await prompt.ask(t(`Modo [a/b/c/d] (padrão: {defaultOption}): `, { defaultOption: defaultOption }));
    const mode = parseModeChoice(rawChoice, defaultOption);

    if (mode === 'new-project') {
      const defaultName = context.isEmpty ? context.dirName : 'meu-produto';
      const rawName = await prompt.ask(t(`Nome do projeto (padrão: {defaultName}): `, { defaultName: defaultName }));
      const projectName = sanitizeProjectSlug(rawName || defaultName);
      const baseDir = context.isEmpty ? path.dirname(cwd) : cwd;
      const planDir = path.join(baseDir, `${projectName}-plan`);
      const codeDir = path.join(baseDir, `${projectName}-code`);

      const dualResult = executeDualInit({
        planDir,
        codeDir,
        initGit: true,
        ...(options.targets ? { targets: options.targets } : {}),
        ...(options.customTools ? { customTools: options.customTools } : {}),
        ...(options.adapter ? { adapter: options.adapter } : {}),
      });

      writeLine(stdout, t(`[trailspec init] Projeto "{projectName}" criado:`, { projectName: projectName }));
      writeLine(stdout, `  Control Plane:   ${dualResult.planResult.targetDir}`);
      writeLine(stdout, `  Execution Plane: ${dualResult.codeResult.targetDir}`);

      return { mode, dualResult };
    }

    if (mode === 'brownfield') {
      const rawPlanDir = await prompt.ask(
        t(`Caminho do Control Plane (padrão: {suggestedPlanDir}): `, { suggestedPlanDir: context.suggestedPlanDir })
      );
      const planDir = path.resolve(cwd, rawPlanDir.trim() || context.suggestedPlanDir);
      const codeDir = cwd;

      const dualResult = executeDualInit({
        planDir,
        codeDir,
        ...(options.targets ? { targets: options.targets } : {}),
        ...(options.customTools ? { customTools: options.customTools } : {}),
        ...(options.adapter ? { adapter: options.adapter } : {}),
      });

      writeLine(stdout, t('[trailspec init] Brownfield conectado de forma não-destrutiva:'));
      writeLine(stdout, `  Control Plane:   ${dualResult.planResult.targetDir}`);
      writeLine(stdout, `  Execution Plane: ${dualResult.codeResult.targetDir}`);

      const runBootAnswer = await prompt.ask(
        t('Deseja executar `trailspec bootstrap` agora para mapear o código existente? [s/N]: ')
      );
      const wantsBootstrap = ['s', 'sim', 'y', 'yes'].includes(
        runBootAnswer.trim().toLowerCase()
      );

      if (wantsBootstrap) {
        let adapterChoice = options.adapter;
        if (!adapterChoice) {
          const rawAdapter = await prompt.ask(
            t('Adaptador CLI para o Cartographer [gemini/claude/opencode/ide-manual] (padrão: gemini): ')
          );
          const candidate = (rawAdapter.trim().toLowerCase() || 'gemini') as AdapterName;
          if (
            candidate !== 'gemini' &&
            candidate !== 'agy' &&
            candidate !== 'claude' &&
            candidate !== 'opencode' &&
            candidate !== 'ide-manual'
          ) {
            throw new Error(t(`Adaptador inválido: "{candidate}".`, { candidate: candidate }));
          }
          adapterChoice = candidate;
        }
        const bootstrapFn = options.runBootstrap ?? executeBootstrap;
        const bootstrapResult = await bootstrapFn({
          codeRepo: codeDir,
          planRepo: planDir,
          adapter: adapterChoice,
        });
        if (bootstrapResult.ideHandoff) {
          writeLine(
            stdout,
            `[trailspec bootstrap] Modo Antigravity IDE: tarefa preparada em ${bootstrapResult.bootstrapTaskPath ?? path.join(codeDir, '.trailspec', 'bootstrap-task.md')}.`
          );
        }
        writeLine(
          stdout,
          `[trailspec bootstrap] Gerados ${bootstrapResult.constitutionPath} e ${bootstrapResult.architectureMapPath}.`
        );
        return { mode, dualResult, bootstrapResult };
      }

      return { mode, dualResult };
    }

    if (mode === 'control-plane-here') {
      const planDir = cwd;
      const rawCodeDir = await prompt.ask(
        t(`Caminho do Execution Plane / Código (padrão: {suggestedCodeDir}): `, { suggestedCodeDir: context.suggestedCodeDir })
      );
      const codeDir = path.resolve(cwd, rawCodeDir.trim() || context.suggestedCodeDir);

      const dualResult = executeDualInit({
        planDir,
        codeDir,
        ...(options.targets ? { targets: options.targets } : {}),
        ...(options.customTools ? { customTools: options.customTools } : {}),
        ...(options.adapter ? { adapter: options.adapter } : {}),
      });

      writeLine(stdout, t('[trailspec init] Control Plane conectado neste diretório:'));
      writeLine(stdout, `  Control Plane:   ${dualResult.planResult.targetDir}`);
      writeLine(stdout, `  Execution Plane: ${dualResult.codeResult.targetDir}`);

      const legacyPlanFiles = dualResult.planResult.legacyPlanFiles ?? [];
      if (legacyPlanFiles.length > 0) {
        const preview = legacyPlanFiles.slice(0, 3).join(', ');
        const wantsMigrate = await prompt.ask(
          t(`Detectados {legacyPlanFiles} arquivo(s) fora do padrão Trailspec no Control Plane ({preview}). Deseja executar \`trailspec migrate-plan\` agora? [s/N]: `, { legacyPlanFiles: legacyPlanFiles.length, preview: preview })
        );
        if (['s', 'sim', 'y', 'yes'].includes(wantsMigrate.trim().toLowerCase())) {
          const migrateFn = options.runMigratePlan ?? executeMigratePlan;
          const migratePlanResult = await migrateFn({
            planRepo: planDir,
            adapter: options.adapter ?? 'gemini',
          });
          writeLine(
            stdout,
            t(`[trailspec migrate-plan] Concluído ({legacyFiles} arquivo(s) inventariado(s), {indexedCount} documento(s) indexado(s)).`, { legacyFiles: migratePlanResult.legacyFiles.length, indexedCount: migratePlanResult.indexResult.indexedCount })
          );
          return { mode, dualResult, migratePlanResult };
        }
      }

      return { mode, dualResult };
    }

    // mode === 'custom'
    const rawPlanCustom = await prompt.ask(
      t(`Caminho do Control Plane (padrão: {suggestedPlanDir}): `, { suggestedPlanDir: context.suggestedPlanDir })
    );
    const rawCodeCustom = await prompt.ask(
      t(`Caminho do Execution Plane (padrão: {cwd}): `, { cwd: cwd })
    );
    const planDir = path.resolve(cwd, rawPlanCustom.trim() || context.suggestedPlanDir);
    const codeDir = path.resolve(cwd, rawCodeCustom.trim() || cwd);

    const dualResult = executeDualInit({
      planDir,
      codeDir,
      ...(options.targets ? { targets: options.targets } : {}),
      ...(options.customTools ? { customTools: options.customTools } : {}),
      ...(options.adapter ? { adapter: options.adapter } : {}),
    });

    writeLine(stdout, t('[trailspec init] Repositórios configurados:'));
    writeLine(stdout, `  Control Plane:   ${dualResult.planResult.targetDir}`);
    writeLine(stdout, `  Execution Plane: ${dualResult.codeResult.targetDir}`);

    const legacyPlanFiles = dualResult.planResult.legacyPlanFiles ?? [];
    if (legacyPlanFiles.length > 0) {
      const preview = legacyPlanFiles.slice(0, 3).join(', ');
      const wantsMigrate = await prompt.ask(
        t(`Detectados {legacyPlanFiles} arquivo(s) fora do padrão Trailspec no Control Plane ({preview}). Deseja executar \`trailspec migrate-plan\` agora? [s/N]: `, { legacyPlanFiles: legacyPlanFiles.length, preview: preview })
      );
      if (['s', 'sim', 'y', 'yes'].includes(wantsMigrate.trim().toLowerCase())) {
        const migrateFn = options.runMigratePlan ?? executeMigratePlan;
        const migratePlanResult = await migrateFn({
          planRepo: planDir,
          adapter: options.adapter ?? 'gemini',
        });
        writeLine(
          stdout,
          t(`[trailspec migrate-plan] Concluído ({legacyFiles} arquivo(s) inventariado(s), {indexedCount} documento(s) indexado(s)).`, { legacyFiles: migratePlanResult.legacyFiles.length, indexedCount: migratePlanResult.indexResult.indexedCount })
        );
        return { mode, dualResult, migratePlanResult };
      }
    }

    return { mode, dualResult };
  } finally {
    prompt.close();
  }
}

// ---------------------------------------------------------------------------
// Clack TUI — rich interactive experience (real TTY only, called from cli.ts)
// ---------------------------------------------------------------------------

function splitList(raw: string): string[] {
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

function isCancelled(val: unknown): boolean {
  return val === PROMPT_CANCEL || clack.isCancel(val);
}

export interface SetupModeChoice {
  value: InteractiveSetupMode;
  label: string;
  hint: string;
}

/**
 * Keeps each select option on a single terminal line. A wrapped option makes @clack
 * miscount lines when it re-renders, leaving duplicated options on screen.
 */
export function fitSelectOptions<T extends { label?: string; hint?: string }>(options: T[]): T[] {
  const columns = process.stdout.columns ?? 80;
  // "│  ● " prefix (5) + " (" and ")" around the hint (3) + safety margin
  const budget = Math.max(20, columns - 12);
  return options.map((option) => {
    const label = option.label ?? '';
    let hint = option.hint;
    if (hint) {
      const room = budget - label.length - 3;
      hint = room >= 8 ? (hint.length > room ? `${hint.slice(0, room - 1)}…` : hint) : undefined;
    }
    const fitted = label.length > budget ? `${label.slice(0, budget - 1)}…` : label;
    const { hint: _drop, ...rest } = option;
    return { ...rest, label: fitted, ...(hint ? { hint } : {}) } as T;
  });
}

/**
 * Builds the mode choices ordered by relevance for the detected `cwd` category,
 * ensuring the best fit is always first and pre-selected.
 */
export function buildSetupModeChoices(
  context: InitContextDetection
): { choices: SetupModeChoice[]; defaultMode: InteractiveSetupMode } {
  const newProjectChoice: SetupModeChoice = {
    value: 'new-project',
    label: 'Criar novo projeto completo aqui',
    hint: 'cria <nome>-plan e <nome>-code',
  };
  const codeHereChoice: SetupModeChoice = {
    value: 'brownfield',
    label: t('Usar este diretório como Execution Plane (Código)'),
    hint: `conecta a ${path.relative(context.cwd, context.suggestedPlanDir) || '../<nome>-plan'}`,
  };
  const docsHereChoice: SetupModeChoice = {
    value: 'control-plane-here',
    label: t('Usar este diretório como Control Plane (Planejamento)'),
    hint: `conecta a ${path.relative(context.cwd, context.suggestedCodeDir) || '../<nome>-code'}`,
  };
  const customChoice: SetupModeChoice = {
    value: 'custom',
    label: 'Caminhos Customizados',
    hint: 'informar os dois caminhos',
  };

  if (context.cwdCategory === 'code') {
    return {
      defaultMode: 'brownfield',
      choices: [codeHereChoice, docsHereChoice, newProjectChoice, customChoice],
    };
  }

  if (context.cwdCategory === 'docs') {
    return {
      defaultMode: 'control-plane-here',
      choices: [docsHereChoice, codeHereChoice, newProjectChoice, customChoice],
    };
  }

  return {
    defaultMode: 'new-project',
    choices: [newProjectChoice, codeHereChoice, docsHereChoice, customChoice],
  };
}

/** How known CLI families are driven. Forks inherit this; binary and folders are their own. */
export const CLI_PRESETS: Record<
  'opencode' | 'gemini',
  { label: string; hint: string; args: string[]; model_flag: string; instruction_file: string }
> = {
  opencode: {
    label: 'Fork do OpenCode',
    hint: t('executa com "run" · modelo com -m'),
    args: ['run'],
    model_flag: '-m',
    instruction_file: 'AGENTS.md',
  },
  gemini: {
    label: 'Fork do Gemini CLI',
    hint: t('executa com -p · modelo com -m'),
    args: ['-p'],
    model_flag: '-m',
    instruction_file: 'GEMINI.md',
  },
};

/** Builds a custom tool from a preset; name, binary and folders come from the user. */
export function customToolFromPreset(
  preset: keyof typeof CLI_PRESETS,
  input: { label: string; command?: string; skillsDir?: string; instructionFile?: string }
): CustomTool {
  const p = CLI_PRESETS[preset];
  const id = slugifyToolId(input.label);
  return {
    id,
    label: input.label,
    based_on: preset,
    command: input.command || id,
    args: [...p.args],
    model_flag: p.model_flag,
    skills_dir: input.skillsDir || `.${id}/skills`,
    instruction_file: input.instructionFile || p.instruction_file,
  };
}

/** Splits "-p --yes" style text into arguments (double quotes group words). */
export function parseArgs(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '').filter(Boolean);
}

export function slugifyToolId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Asks the user how to drive a CLI that Trailspec does not know ("Outros"). */
async function promptCustomTools(): Promise<CustomTool[]> {
  const tools: CustomTool[] = [];
  const ask = async (config: Parameters<typeof clack.text>[0]): Promise<string> => {
    const value = await clack.text(config);
    if (isCancelled(value)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    return String(value ?? '').trim();
  };

  clack.note(
    [
      t('Informe como o Trailspec deve executar essa CLI de forma não interativa.'),
      t('O prompt é enviado pela entrada padrão (stdin); os argumentos abaixo são só flags fixas.'),
      'Exemplo: comando "agy", argumentos "-p".',
    ].join('\n'),
    'Outra CLI'
  );

  for (;;) {
    const label = await ask({
      message: 'Nome da ferramenta',
      placeholder: 'Minha CLI',
      validate: (v) => (slugifyToolId(v ?? '') ? undefined : t('Informe um nome.')),
    });
    const id = slugifyToolId(label);

    const patternRaw = await selectPrompt({
      message: t('Essa CLI é um fork de qual padrão?'),
      options: [
        { value: 'opencode', label: CLI_PRESETS.opencode.label, hint: CLI_PRESETS.opencode.hint },
        { value: 'gemini', label: CLI_PRESETS.gemini.label, hint: CLI_PRESETS.gemini.hint },
        { value: 'custom', label: t('Outro padrão'), hint: 'eu informo os argumentos' },
      ],
      initialValue: 'opencode',
    });
    if (isCancelled(patternRaw)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    if (patternRaw !== 'custom') {
      const preset = patternRaw as keyof typeof CLI_PRESETS;
      const binary = await ask({
        message: t('Binário (como você a invoca no terminal)'),
        placeholder: id,
        defaultValue: id,
      });
      const dir = await ask({
        message: t('Pasta das skills'),
        placeholder: `.${id}/skills`,
        defaultValue: `.${id}/skills`,
      });
      const instruction = await ask({
        message: t('Arquivo de instruções do agente'),
        placeholder: CLI_PRESETS[preset].instruction_file,
        defaultValue: CLI_PRESETS[preset].instruction_file,
      });
      if (!isBinaryAvailable(binary)) {
        clack.log.warn(t(`"{binary}" não foi encontrado no PATH agora; confirme o comando depois.`, { binary: binary }));
      }
      tools.push(
        customToolFromPreset(preset, {
          label,
          command: binary,
          skillsDir: dir.replace(/\\/g, '/'),
          instructionFile: instruction,
        })
      );
      const another = await clack.confirm({ message: 'Adicionar outra CLI?', initialValue: false });
      if (isCancelled(another)) {
        clack.cancel(t('Operação cancelada.'));
        process.exit(0);
      }
      if (!another) break;
      continue;
    }

    const command = await ask({
      message: t('Comando (executável no PATH)'),
      placeholder: id,
      defaultValue: id,
    });
    const args = await ask({
      message: t('Argumentos para execução não interativa (opcional)'),
      placeholder: '-p',
      defaultValue: '',
    });
    const modelFlag = await ask({
      message: t('Flag para escolher o modelo (opcional, ex: --model)'),
      placeholder: t('(nenhuma)'),
      defaultValue: '',
    });
    const skillsDir = await ask({
      message: t('Pasta das skills'),
      placeholder: `.${id}/skills`,
      defaultValue: `.${id}/skills`,
    });
    const instructionFile = await ask({
      message: t('Arquivo de instruções do agente'),
      placeholder: 'AGENTS.md',
      defaultValue: 'AGENTS.md',
    });

    if (!isBinaryAvailable(command)) {
      clack.log.warn(t(`"{command}" não foi encontrado no PATH agora; confirme o comando depois.`, { command: command }));
    }
    tools.push({
      id,
      label,
      command,
      args: parseArgs(args),
      ...(modelFlag ? { model_flag: modelFlag } : {}),
      skills_dir: skillsDir.replace(/\\/g, '/'),
      instruction_file: instructionFile,
    });

    const more = await clack.confirm({ message: 'Adicionar outra CLI?', initialValue: false });
    if (isCancelled(more)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    if (!more) break;
  }
  return tools;
}

/**
 * Full @clack/prompts interactive setup.
 * Called by cli.ts when no flags are provided and stdout is a TTY.
 * Never called by automated tests (they use executeInteractiveInit instead).
 */
export async function executeClackInit(options: {
  cwd?: string;
  adapter?: AdapterName;
  targets?: SkillTarget[];
}): Promise<void> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const context = detectInitContext(cwd);

  if (colorLevel() > 0) {
    console.log(['', logoBlock(VERSION, t('Planejamento separado da execução, versionado no Git.')), ''].join('\n'));
  }
  clack.intro(`${markGlyph(0)}  Trailspec — ${t('Onboarding Interativo')}`);

  // -------------------------------------------------------------------------
  // 1. Mode selection
  // -------------------------------------------------------------------------
  let contextNote: string;
  if (context.cwdCategory === 'code') {
    contextNote = t(`Repositório de código detectado em {cwd} ({v})`, { cwd: cwd, v: context.detectedStack.languages.join(', ') || t('arquivos/pastas de código') });
  } else if (context.cwdCategory === 'docs') {
    contextNote = t(`Repositório de documentação/planejamento detectado em {cwd}`, { cwd: cwd });
  } else {
    contextNote = t(`Pasta limpa detectada em {cwd}`, { cwd: cwd });
  }

  const { choices: modeChoices, defaultMode } = buildSetupModeChoices(context);

  // Hints are printed once in the note (never redrawn). Long option lines that wrap make
  // @clack miscount rows when it re-renders and leave duplicated options on screen.
  const connectionLines = modeChoices
    .filter((c) => c.hint)
    .map((c) => `• ${c.label}: ${c.hint}`);
  clack.note([contextNote, '', ...connectionLines].join('\n'), 'Contexto');

  const modeRaw = await selectPrompt({
    message: 'Modo de setup',
    options: modeChoices.map(({ value, label }) => ({ value, label })),
    initialValue: defaultMode,
  });
  if (isCancelled(modeRaw)) {
    clack.cancel(t('Operação cancelada.'));
    process.exit(0);
  }
  const mode = modeRaw as InteractiveSetupMode;

  // -------------------------------------------------------------------------
  // 2. Tool selection (multiselect)
  // -------------------------------------------------------------------------
  // Nothing pre-marked: the user opts in. Installed runtimes are only flagged in the label.
  const preselected: SkillTarget[] = options.targets ?? [];
  // Every driver (built-in or added by a fork) shows up here; any of its binaries counts as installed.
  const knownDrivers = listDrivers(options.cwd);
  const runtimeLabel = (driver: (typeof knownDrivers)[number]): string => {
    const found = driver.binaries.find((bin) => isBinaryAvailable(bin));
    return `${driver.label} ${found ? `· instalado (${found})` : t('· não encontrado')}`;
  };
  const toolsRaw = await multiselectPrompt({
    message: t('Quais ferramentas você utiliza? (espaço marca, enter confirma)'),
    options: fitSelectOptions([
      ...knownDrivers.map((driver) => ({ value: driver.id, label: runtimeLabel(driver), hint: driver.hint })),
      {
        value: 'other',
        label: 'Outros · informar outra CLI',
        hint: t('você define comando, argumentos e pastas'),
      },
    ]),
    initialValues: preselected,
    required: true,
  });
  if (isCancelled(toolsRaw)) {
    clack.cancel(t('Operação cancelada.'));
    process.exit(0);
  }
  const knownIds = new Set(knownDrivers.map((driver) => driver.id));
  const selectedTargets: SkillTarget[] = (toolsRaw as string[]).filter((v) => knownIds.has(v));

  const customTools: CustomTool[] = (toolsRaw as string[]).includes('other')
    ? await promptCustomTools()
    : [];

  // Primary adapter selection (built-in tools + registered custom CLIs)
  let primaryAdapter: AdapterName | undefined = options.adapter;
  if (!primaryAdapter) {
    const adapterChoices: Array<{ value: AdapterName; label: string; hint?: string }> = [];

    // Executors come from the drivers, in menu order; the suggested one is the first whose CLI is installed.
    let installedChoice: AdapterName | undefined;
    for (const driver of driversFor(selectedTargets, options.cwd)) {
      const executor = driver.executor?.((bin) => isBinaryAvailable(bin));
      if (!executor) continue;
      adapterChoices.push({ value: executor.adapter as AdapterName, label: executor.label, hint: executor.hint });
      if (!installedChoice && driver.binaries.some((bin) => isBinaryAvailable(bin))) installedChoice = executor.adapter as AdapterName;
    }
    for (const tool of customTools) {
      adapterChoices.push({
        value: `custom:${tool.id}`,
        label: `${tool.label} (${tool.command})`,
        hint: `executa via ${tool.command} ${tool.args.join(' ')}`.trim(),
      });
    }

    if (adapterChoices.length === 1 && adapterChoices[0]) {
      primaryAdapter = adapterChoices[0].value;
    } else if (adapterChoices.length > 1) {
      const selectedAdapterRaw = await selectPrompt({
        message: t('Executor padrão (bootstrap e run)?'),
        options: fitSelectOptions(adapterChoices),
        initialValue: installedChoice ?? adapterChoices[0]?.value,
      });
      if (isCancelled(selectedAdapterRaw)) {
        clack.cancel(t('Operação cancelada.'));
        process.exit(0);
      }
      primaryAdapter = selectedAdapterRaw as AdapterName;
    }
  }

  // -------------------------------------------------------------------------
  // 3. Mode-specific prompts
  // -------------------------------------------------------------------------
  let planDir: string;
  let codeDir: string;

  if (mode === 'new-project') {
    const defaultName = context.isEmpty ? context.dirName : 'meu-produto';

    const projectNameRaw = await clack.text({
      message: 'Nome do projeto',
      placeholder: defaultName,
      defaultValue: defaultName,
      validate: (v) => {
        const slug = sanitizeProjectSlug(v || defaultName);
        if (!slug) return t('O nome do projeto não pode ficar em branco.');
      },
    });
    if (isCancelled(projectNameRaw)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    const projectName = sanitizeProjectSlug((projectNameRaw as string) || defaultName);

    // Ask WHERE to create: inside cwd or as siblings
    const locationRaw = await selectPrompt({
      message: 'Onde criar as pastas?',
      options: fitSelectOptions([
        {
          value: 'inside',
          label: t('Dentro do diretório atual'),
          hint: `./${projectName}-plan e ./${projectName}-code`,
        },
        {
          value: 'siblings',
          label: t('Como pastas irmãs'),
          hint: `../${projectName}-plan e ../${projectName}-code`,
        },
      ]),
      initialValue: 'inside',
    });
    if (isCancelled(locationRaw)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }

    const baseDir = locationRaw === 'inside' ? cwd : path.dirname(cwd);
    planDir = path.join(baseDir, `${projectName}-plan`);
    codeDir = path.join(baseDir, `${projectName}-code`);
  } else if (mode === 'brownfield') {
    const suggestedRelPlan = path.relative(cwd, context.suggestedPlanDir);

    const rawPlan = await clack.text({
      message: t('Caminho do Control Plane (repositório de planejamento)'),
      placeholder: suggestedRelPlan,
      defaultValue: suggestedRelPlan,
    });
    if (isCancelled(rawPlan)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    planDir = path.resolve(cwd, (rawPlan as string).trim() || context.suggestedPlanDir);
    codeDir = cwd; // current dir IS the execution plane
  } else if (mode === 'control-plane-here') {
    const suggestedRelCode = path.relative(cwd, context.suggestedCodeDir);

    const rawCode = await clack.text({
      message: t('Caminho do Execution Plane (repositório de código)'),
      placeholder: suggestedRelCode,
      defaultValue: suggestedRelCode,
    });
    if (isCancelled(rawCode)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    planDir = cwd; // current dir IS the control plane
    codeDir = path.resolve(cwd, (rawCode as string).trim() || context.suggestedCodeDir);
  } else {
    // custom
    const rawPlan = await clack.text({
      message: t('Caminho do Control Plane'),
      placeholder: path.relative(cwd, context.suggestedPlanDir),
      defaultValue: path.relative(cwd, context.suggestedPlanDir),
    });
    if (isCancelled(rawPlan)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    planDir = path.resolve(cwd, (rawPlan as string).trim() || context.suggestedPlanDir);

    const rawCode = await clack.text({
      message: t('Caminho do Execution Plane'),
      placeholder: '.',
      defaultValue: '.',
    });
    if (isCancelled(rawCode)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    codeDir = path.resolve(cwd, (rawCode as string).trim() || cwd);
  }

  // -------------------------------------------------------------------------
  // 3b. 1:N — more code repositories (or a wildcard) and extra editable paths
  // -------------------------------------------------------------------------
  const codeDirs: string[] = [codeDir];
  const moreRepos = await clack.confirm({
    message: t('Este plano dirige mais de um repositório de código (ex.: microsserviços)?'),
    initialValue: false,
  });
  if (isCancelled(moreRepos)) {
    clack.cancel(t('Operação cancelada.'));
    process.exit(0);
  }
  if (moreRepos === true) {
    const rawMore = await clack.text({
      message: t('Outros repositórios ou curingas, separados por vírgula'),
      placeholder: 'services/*, ../billing-api',
    });
    if (isCancelled(rawMore)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }
    codeDirs.push(...splitList(rawMore as string).map((p) => path.resolve(cwd, p)));
  }
  const rawAllow = await clack.text({
    message: t('Pastas extras que o agente de planejamento pode editar (opcional, separadas por vírgula)'),
    placeholder: '../shared, docs/**',
    defaultValue: '',
  });
  if (isCancelled(rawAllow)) {
    clack.cancel(t('Operação cancelada.'));
    process.exit(0);
  }
  const guardAllow = splitList(rawAllow as string);

  // -------------------------------------------------------------------------
  // 4. Execute dual init with spinner
  // -------------------------------------------------------------------------
  const spinner = clack.spinner();
  spinner.start(t('Configurando repositórios…'));

  let dualResult: DualInitResult;
  try {
    dualResult = executeDualInit({
      planDir,
      codeDir,
      ...(codeDirs.length > 1 ? { codeDirs } : {}),
      ...(guardAllow.length > 0 ? { guardAllow } : {}),
      targets: selectedTargets,
      ...(customTools.length > 0 ? { customTools } : {}),
      ...(primaryAdapter ? { adapter: primaryAdapter } : {}),
      initGit: mode === 'new-project',
    });
    spinner.stop(t('Repositórios configurados.'));
  } catch (err) {
    spinner.stop(t('Erro ao configurar repositórios.'));
    clack.cancel(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // -------------------------------------------------------------------------
  // 5. Summary note
  // -------------------------------------------------------------------------
  const toolLabels = [
    ...driversFor(selectedTargets, options.cwd).map((driver) => driver.label),
    ...customTools.map((t) => t.label),
  ];

  clack.note(
    [
      `Control Plane:   ${dualResult.planResult.targetDir}`,
      `Execution Plane: ${dualResult.codeResult.targetDir}`,
      `Ferramentas:     ${toolLabels.join(', ')}`,
      t(`Executor padrão: {v}`, { v: primaryAdapter ?? t('(não definido)') }),
      dualResult.brownfieldDetected
        ? t('⚠  Projeto existente detectado — arquivos originais preservados (modo não-destrutivo).')
        : t('✓  Repositórios Git inicializados.'),
      dualResult.codeResult.detectedStack && dualResult.codeResult.detectedStack.manifests.length > 0
        ? `Stack: ${dualResult.codeResult.detectedStack.languages.join(', ')} (${dualResult.codeResult.detectedStack.manifests.join(', ')})`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
    t('Setup concluído')
  );

  const codeNotice = executionPlaneNotice(dualResult.codeResult);
  if (codeNotice) clack.note(codeNotice, t('Repositório de código'));

  await offerClackRoleRouting(planDir, codeDir);

  // -------------------------------------------------------------------------
  // 6. Bootstrap offer (whenever Execution Plane already contains code)
  // -------------------------------------------------------------------------
  if (mode === 'brownfield' || dualResult.brownfieldDetected) {
    const wantsBootstrap = await clack.confirm({
      message: t('Deseja executar `trailspec bootstrap` agora para mapear o código existente?'),
      initialValue: false,
    });
    if (isCancelled(wantsBootstrap)) {
      clack.cancel(t('Operação cancelada.'));
      process.exit(0);
    }

    if (wantsBootstrap) {
      const bootSpinner = clack.spinner();
      bootSpinner.start('Executando trailspec bootstrap (Cartographer)…');
      try {
        const boot = await executeBootstrap({
          codeRepo: codeDir,
          planRepo: planDir,
          adapter: primaryAdapter ?? 'gemini',
        });
        bootSpinner.stop(t('Bootstrap concluído.'));
        if (boot.ideHandoff) {
          clack.note(
            t(`CLI "{v}" não encontrado no terminal.\n`, { v: primaryAdapter ?? 'gemini' }) +
            `Modo Antigravity IDE ativado!\n` +
            t(`Arquivo de tarefa gerado: {v}\n\n`, { v: boot.bootstrapTaskPath ?? path.join(codeDir, '.trailspec', 'bootstrap-task.md') }) +
            t(`Execute a skill Cartographer diretamente no chat do Antigravity IDE para mapear o sistema.`),
            'Modo Antigravity IDE'
          );
        } else {
          clack.note(
            `constitution.md → ${boot.constitutionPath}\narchitecture-map.md → ${boot.architectureMapPath}`,
            t('Arquivos gerados')
          );
        }
      } catch (err) {
        bootSpinner.stop(t('Erro no bootstrap.'));
        clack.log.warn(t(`Bootstrap falhou: {v}`, { v: err instanceof Error ? err.message : String(err) }));
        clack.log.info(t('Você pode executar `trailspec bootstrap` manualmente depois.'));
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. Legacy plan migration offer (whenever Control Plane has pre-existing files)
  // -------------------------------------------------------------------------
  const legacyPlanFiles = dualResult.planResult.legacyPlanFiles ?? [];
  if (legacyPlanFiles.length > 0) {
    await offerClackMigratePlan(planDir, legacyPlanFiles, primaryAdapter ?? 'gemini');
  }

  clack.outro(t('Trailspec pronto! Próximo passo: crie sua primeira história em stories/.'));
}

/**
 * First configuration: when the person already has agents of their own (workspace or user folder),
 * offer to use them in place of the default Trailspec roles. Skipped silently when none exist.
 */
async function offerClackRoleRouting(planDir: string, codeDir: string): Promise<void> {
  const seen = new Set<string>();
  const detected: DetectedAgent[] = [];
  for (const agent of [...detectWorkspaceAgents(planDir), ...detectWorkspaceAgents(codeDir)]) {
    const key = `${agent.kind}:${agent.name}`;
    if (!seen.has(key)) {
      seen.add(key);
      detected.push(agent);
    }
  }
  if (detected.length === 0) return;

  const wants = await clack.confirm({
    message: t('Encontrei {count} agente(s) seu(s) neste workspace. Quer usá-los no lugar dos agentes padrão do Trailspec (refinamento, execução, revisão)?', { count: detected.length }),
    initialValue: false,
  });
  if (isCancelled(wants) || !wants) return;

  const rolesRaw = await multiselectPrompt({
    message: t('Quais papéis passam a usar um agente seu? (os outros ficam com o padrão)'),
    options: ROUTABLE_ROLES.map((role) => ({ value: role, label: role })),
    required: false,
  });
  if (rolesRaw === PROMPT_CANCEL) return;

  for (const role of rolesRaw) {
    const choice = await selectPrompt({
      message: t('Agente para o papel {role}:', { role }),
      options: detected.map((agent) => ({ value: agent.name, label: `${agent.name} (${agent.kind})`, hint: agent.description?.slice(0, 80) })),
    });
    if (choice === PROMPT_CANCEL) return;
    try {
      executeRoles({ action: 'use', role, agent: choice, cwd: planDir });
      clack.log.success(`${role} → ${choice}`);
    } catch (err) {
      clack.log.warn(err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Shared Clack confirmation prompt when a Control Plane directory already
 * contains non-Trailspec documentation files.
 */
export async function offerClackMigratePlan(
  planDir: string,
  legacyPlanFiles: string[],
  adapter: AdapterName = 'gemini'
): Promise<MigratePlanResult | null> {
  if (legacyPlanFiles.length === 0) return null;

  const sample = legacyPlanFiles.slice(0, 5).map((f) => `- ${f}`).join('\n');
  const suffix =
    legacyPlanFiles.length > 5
      ? t(`\n... (+{v} arquivo(s))`, { v: legacyPlanFiles.length - 5 })
      : '';

  clack.note(
    t(`Foram detectados {legacyPlanFiles} arquivo(s) fora do padrão Trailspec no Control Plane:\n{sample}{suffix}`, { legacyPlanFiles: legacyPlanFiles.length, sample: sample, suffix: suffix }),
    t('Documentação legada detectada')
  );

  const wantsMigrate = await clack.confirm({
    message:
      t('Deseja executar `trailspec migrate-plan` imediatamente para adequar a documentação existente?'),
    initialValue: true,
  });
  if (isCancelled(wantsMigrate)) {
    clack.cancel(t('Operação cancelada.'));
    process.exit(0);
  }

  if (!wantsMigrate) {
    return null;
  }

  const migrateSpinner = clack.spinner();
  migrateSpinner.start('Executando trailspec migrate-plan (Migrador de Planejamento)…');
  try {
    const mig = await executeMigratePlan({
      planRepo: planDir,
      adapter,
    });
    migrateSpinner.stop(t('Migração de planejamento concluída.'));
    if (mig.ideHandoff) {
      clack.note(
        `Modo Antigravity IDE ativado!\n` +
          t(`Inventário preparado em: {migrationTaskPath}\n\n`, { migrationTaskPath: mig.migrationTaskPath }) +
          t(`Execute a skill "pathfinder" no chat do Antigravity IDE para consolidar os documentos sem apagar os originais.`),
        'Modo Antigravity IDE'
      );
    } else {
      clack.note(
        t(`Arquivos inventariados: {legacyFiles}\n`, { legacyFiles: mig.legacyFiles.length }) +
          t(`Relatório: {migrationReportPath}\n`, { migrationReportPath: mig.migrationReportPath }) +
          t(`Índice FTS5: {indexedCount} documento(s) indexado(s).`, { indexedCount: mig.indexResult.indexedCount }),
        t('Migração concluída')
      );
      if (mig.materialized) {
        try {
          await runMigrateCleanupFlow({
            planRepo: planDir,
            interactiveOnly: true,
            log: (m) => clack.log.info(m),
          });
        } catch (cleanupErr) {
          clack.log.warn(
            t(`Limpeza não executada: {v}`, { v: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) })
          );
        }
      }
    }
    return mig;
  } catch (err) {
    migrateSpinner.stop(t('Erro no migrate-plan.'));
    clack.log.warn(
      t(`Migração falhou: {v}`, { v: err instanceof Error ? err.message : String(err) })
    );
    clack.log.info(t('Você pode executar `trailspec migrate-plan` manualmente depois.'));
    return null;
  }
}
