import fs from 'node:fs';
import path from 'node:path';
import {
  CliAgentExecutor,
  resolveAdapterName,
  resolveConfiguredModel,
  resolveModelTier,
  formatUsage,
  sumUsage,
  type AgentExecutionResult,
  type AgentExecutor,
  type AgentUsage,
} from '../core/agent-adapter.js';
import {
  rebuildIndex,
  resolveControlPlaneRepo,
  type MemoryIndexResult,
} from '../core/memory-index.js';
import { driverRootDirs } from '../core/agent-drivers.js';
import { buildMigrationManifest } from '../core/migration-manifest.js';
import { materializeMigrationPlan } from '../core/migration-materializer.js';
import {
  migrationPlanPath,
  validateMigrationPlan,
  writePlanSkeleton,
  type MigrationPlan,
} from '../core/migration-plan.js';
import { promotePhase } from '../core/migration-promote.js';
import {
  buildMigrationUnits,
  copyUnitFiles,
  loadMigrationState,
  newMigrationState,
  saveMigrationState,
  type MigrationState,
} from '../core/migration-units.js';
import { createPipelineSpinner } from '../core/progress.js';
import {
  ensureControlPlaneBase,
  readTrailspecConfig,
  skillPath,
} from '../core/template-installer.js';
import type { AdapterName } from '../core/types.js';
import { createZip, extractZip, verifyZip } from '../core/zip.js';
import { t } from '../core/i18n.js';
import { pick, resolveContentLang } from '../core/content-lang.js';

export interface PlanInventoryEntry {
  relativePath: string;
  sizeBytes: number;
  category: 'legacy' | 'canonical';
}

export interface MigratePlanOptions {
  planRepo?: string;
  cwd?: string;
  adapter?: AdapterName | string;
  /** Overrides the model from .trailspec/config.yaml */
  model?: string;
  executor?: AgentExecutor;
  verbose?: boolean;
  /** Ignore saved state and any existing migration-plan.yaml; run the agent again. */
  restart?: boolean;
  /** Disable deterministic promotion of executed phases that already follow the Spec standard. */
  noPromote?: boolean;
}

export interface MaterializedSummary {
  manifestPath: string;
  planPath: string;
  manifestChars: number;
  /** 0 = full detail; higher = manifest was condensed to fit the size budget. */
  detailLevel: number;
  attempts: number;
  /** Tokens/cost spent by the agent across attempts (when reported by the CLI). */
  usage?: AgentUsage;
  /** True when a valid migration-plan.yaml already existed (no agent call). */
  reusedPlan: boolean;
  adrs: number;
  stories: number;
  conflicts: number;
  promotedPhases: number;
  filesPreserved: number;
  consolidatedFiles: number;
  decisionSources: number;
  decisionSourcesWithoutAdr: number;
}

export interface MigratePlanResult {
  planRepo: string;
  migrationTaskPath: string;
  migrationReportPath: string;
  inventoriedFiles: PlanInventoryEntry[];
  legacyFiles: string[];
  adapter: AdapterName;
  ideHandoff?: boolean;
  indexResult: MemoryIndexResult;
  logPath?: string;
  materialized?: MaterializedSummary;
}

const IGNORED_DIRS = new Set([
  '.git',
  '.trailspec',
  // Folders every known CLI owns (skills, commands, hooks): never legacy documentation.
  ...driverRootDirs(),
  '.agents',
  'node_modules',
  'dist',
  'dist-test',
]);

const IGNORED_FILES = new Set(['.gitkeep', '.DS_Store', 'Thumbs.db']);

const CANONICAL_ROOT_FILES = new Set([
  'constitution.md',
  'architecture-map.md',
  'AGENTS.md',
  'GEMINI.md',
  'CLAUDE.md',
  '.gitignore',
  'migration-report.md',
  'migration-curadoria.md',
  'migration-coverage.md',
]);

function normalizePosix(relPath: string): string {
  return relPath.replace(/\\/g, '/');
}

function isCanonicalPlanPath(relPosix: string): boolean {
  if (CANONICAL_ROOT_FILES.has(relPosix)) return true;
  if (relPosix.startsWith('memory-bank/')) return true;
  if (relPosix.startsWith('stories/')) return true;
  return false;
}

/**
 * Inventories all non-tooling files inside a Control Plane directory,
 * separating legacy files (outside canonical Trailspec structure) from canonical ones.
 */
export function collectPlanInventory(planRepoDir: string): PlanInventoryEntry[] {
  const root = path.resolve(planRepoDir);
  if (!fs.existsSync(root)) return [];

  const entries: PlanInventoryEntry[] = [];

  function walk(currentDir: string): void {
    const items = fs.readdirSync(currentDir, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of items) {
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        walk(path.join(currentDir, item.name));
      } else if (item.isFile()) {
        if (IGNORED_FILES.has(item.name)) continue;
        const absPath = path.join(currentDir, item.name);
        const relPosix = normalizePosix(path.relative(root, absPath));
        const stat = fs.statSync(absPath);
        entries.push({
          relativePath: relPosix,
          sizeBytes: stat.size,
          category: isCanonicalPlanPath(relPosix) ? 'canonical' : 'legacy',
        });
      }
    }
  }

  walk(root);
  return entries;
}

/**
 * Returns relative paths of files outside the canonical Trailspec Control Plane layout
 * (e.g. legacy PRDs, docs/, notes, .txt, .yaml files).
 */
export function detectLegacyPlanFiles(planRepoDir: string): string[] {
  return collectPlanInventory(planRepoDir)
    .filter((entry) => entry.category === 'legacy')
    .map((entry) => entry.relativePath);
}

function resolveTargetPlanRepo(options: MigratePlanOptions): string {
  if (options.planRepo) {
    const resolved = path.resolve(options.planRepo);
    if (!fs.existsSync(resolved)) {
      throw new Error(t(`Repositório Control Plane não encontrado: {resolved}`, { resolved: resolved }));
    }
    return resolved;
  }

  try {
    return resolveControlPlaneRepo(undefined, options.cwd);
  } catch {
    return path.resolve(options.cwd ?? process.cwd());
  }
}

function buildMigrationTaskMarkdown(
  planRepo: string,
  inventory: PlanInventoryEntry[]
): string {
  const legacyEntries = inventory.filter((e) => e.category === 'legacy');
  const canonicalEntries = inventory.filter((e) => e.category === 'canonical');

  const lines: string[] = [
    '# Trailspec Migrate Plan — Contrato De/Para',
    '',
    `- **Control Plane:** \`${planRepo}\``,
    `- **Gerado em:** ${new Date().toISOString()}`,
    `- **Total de arquivos legados:** ${legacyEntries.length}`,
    `- **Arquivos canônicos existentes:** ${canonicalEntries.length}`,
    '',
    '## Arquitetura em 3 etapas',
    '',
    '1. **Coleta determinística (CLI):** `.trailspec/migration-manifest.yaml` — documentos com cabeçalhos e primeiras linhas; assets/binários/dados apenas agregados por diretório.',
    '2. **Contrato De/Para (IA):** preencher SOMENTE `.trailspec/migration-plan.yaml` (esqueleto com schema). A IA **não** cria arquivos Markdown.',
    '3. **Materialização determinística (CLI):** valida o plano e gera `constitution.md`, `architecture-map.md`, `memory-bank/decisions/00N-*.md`, `stories/00N-*/spec-negocio.md` e `migration-report.md`; depois reindexa a memória (FTS5).',
    '',
    '## Arquivos Legados Encontrados (todos preservados em `legacy/`; nada é apagado)',
    '',
  ];

  if (legacyEntries.length === 0) {
    lines.push('- *(Nenhum arquivo fora do padrão Trailspec encontrado.)*');
  } else {
    for (const item of legacyEntries) {
      lines.push(`- \`${item.relativePath}\` (${item.sizeBytes} bytes)`);
    }
  }

  lines.push(
    '',
    '## Arquivos Canônicos Já Presentes',
    '',
    ...(canonicalEntries.length > 0
      ? canonicalEntries.map((item) => `- \`${item.relativePath}\` (${item.sizeBytes} bytes)`)
      : ['- *(Nenhum arquivo canônico pré-existente)*']),
    '',
    '## Prompt Sugerido (Modo Antigravity IDE)',
    '',
    '```',
    'Execute a skill pathfinder (.agent/skills/pathfinder.md) no modo Contrato De/Para.',
    'Leia .trailspec/migration-manifest.yaml e preencha SOMENTE .trailspec/migration-plan.yaml (não crie .md). Depois rode `trailspec migrate-plan` novamente: o CLI valida e materializa os artefatos.',
    '```',
    ''
  );

  return lines.join('\n');
}

const MAX_PLAN_ATTEMPTS = 3;

function buildPlanPrompt(planRepo: string, documents: number, errors: string[]): string {
  const lang = resolveContentLang(planRepo);
  const lines = pick(lang, {
    pt: [
      `Execute a skill pathfinder (${skillPath(planRepo, 'pathfinder')}) no modo CONTRATO DE/PARA.`,
      `1. Leia .trailspec/migration-manifest.yaml (mapa de ${documents} documento(s) com cabeçalhos e primeiras linhas; assets/binários só agregados por diretório).`,
      '2. Preencha SOMENTE .trailspec/migration-plan.yaml (o esqueleto com schema e instruções já existe). Edite o arquivo; não crie outros.',
      '3. NÃO crie arquivos Markdown e NÃO rode scripts de geração: o CLI valida o contrato e materializa tudo.',
      '4. Leia integralmente apenas os arquivos-chave: documentos com `decision_candidate: true` quando o manifesto não bastar e os necessários para resolver contradições de versão.',
      '5. `source_files` só aceita caminhos presentes em documents[].path do manifesto; caminhos inexistentes invalidam o plano.',
      '6. Fases (`phases[]` do manifesto): com `promoted: true` já existe story completa — NÃO crie story para elas, mas extraia suas decisões como ADRs; fases pendentes ou sem promoção -> crie stories (pendentes: status ready ou blocked).',
      '7. Em contradições entre documentos prevalece o mais recente: registre em `conflicts` (version_a, version_b, adopted, suggested_action). Zero invenção: marque [NÃO VERIFICADO] / [PENDENTE CURADORIA].',
      '8. Priorize NÃO PERDER decisões: toda escolha registrada nos documentos ("decidimos", "ficou definido", alternativas descartadas) vira um item em `decisions`.',
    ],
    en: [
      `Run the pathfinder skill (${skillPath(planRepo, 'pathfinder')}) in FROM/TO CONTRACT mode.`,
      `1. Read .trailspec/migration-manifest.yaml (map of ${documents} document(s) with headings and first lines; assets/binaries only aggregated by directory).`,
      '2. Fill in ONLY .trailspec/migration-plan.yaml (the skeleton with schema and instructions already exists). Edit that file; do not create others.',
      '3. DO NOT create Markdown files and DO NOT run generation scripts: the CLI validates the contract and materializes everything.',
      '4. Fully read only the key files: documents with `decision_candidate: true` when the manifest is not enough, and those needed to resolve version contradictions.',
      '5. `source_files` only accepts paths present in the manifest\'s documents[].path; nonexistent paths invalidate the plan.',
      '6. Phases (`phases[]` in the manifest): with `promoted: true` a complete story already exists — DO NOT create a story for them, but extract their decisions as ADRs; pending or non-promoted phases -> create stories (pending ones: status ready or blocked).',
      '7. In contradictions between documents the most recent prevails: record them in `conflicts` (version_a, version_b, adopted, suggested_action). Zero invention: mark [NOT VERIFIED] / [PENDING CURATION].',
      '8. Prioritize NOT LOSING decisions: every choice recorded in the documents ("we decided", "it was settled", discarded alternatives) becomes an item in `decisions`.',
    ],
  });
  if (errors.length > 0) {
    lines.push(
      '',
      pick(lang, {
        pt: 'A tentativa anterior foi REJEITADA pelo validador. Corrija TODOS os erros abaixo no mesmo arquivo .trailspec/migration-plan.yaml:',
        en: 'The previous attempt was REJECTED by the validator. Fix ALL the errors below in the same file .trailspec/migration-plan.yaml:',
      }),
      ...errors.slice(0, 40).map((e) => `- ${e}`)
    );
  }
  return lines.join('\n');
}

export async function executeMigratePlan(
  options: MigratePlanOptions = {}
): Promise<MigratePlanResult> {
  const planRepo = resolveTargetPlanRepo(options);
  const existingConfig = readTrailspecConfig(planRepo);

  const explicitAdapter = options.adapter
    ? resolveAdapterName(options.adapter, existingConfig)
    : undefined;

  // 0. Garante estrutura base do Control Plane de forma não-destrutiva
  ensureControlPlaneBase(planRepo, {
    ...(explicitAdapter ? { adapter: explicitAdapter } : {}),
    preserveExistingConfig: true,
  });

  const updatedConfig = readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, updatedConfig ?? existingConfig);
  const executor = options.executor ?? new CliAgentExecutor();
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');
  const spinner = createPipelineSpinner(verbose);
  const startedAt = Date.now();

  const inventory = collectPlanInventory(planRepo);
  const legacy = inventory.filter((entry) => entry.category === 'legacy');
  const legacyFiles = legacy.map((entry) => entry.relativePath);
  const units = buildMigrationUnits(legacy);

  const priorState = loadMigrationState(planRepo);
  if (priorState?.cleaned && legacyFiles.length === 0) {
    throw new Error(
      t('Este Control Plane já foi migrado e limpo (.trailspec/backup.zip). Para desfazer use `trailspec migrate-plan --rollback`.')
    );
  }
  const state: MigrationState =
    (!options.restart && priorState) || newMigrationState();
  const planPath = migrationPlanPath(planRepo);
  if (options.restart) {
    state.consolidated = false;
    fs.rmSync(planPath, { force: true });
  }

  // ---- Etapa 1: coleta determinística (preservação + promoção + manifesto) ----
  spinner.step(t(`Etapa 1/3 — coletando {legacy} arquivo(s) legado(s)…`, { legacy: legacy.length }));
  let preserved = 0;
  for (const unit of units) {
    copyUnitFiles(planRepo, unit);
    preserved += unit.files.length;
    state.units[unit.id] = { status: 'done', files: unit.files.length, mode: 'copy' };
  }
  const promotedIds = new Set<string>();
  if (!options.noPromote) {
    for (const unit of units) {
      if (promotePhase(planRepo, unit)) {
        promotedIds.add(unit.id);
        state.units[unit.id]!.mode = 'deterministic';
      }
    }
  }
  saveMigrationState(planRepo, state);

  const phaseInfos = units
    .filter((u) => u.kind === 'phase')
    .map((u) => ({
      id: u.id,
      status: u.phaseStatus ?? 'executed',
      promoted: promotedIds.has(u.id),
      story_id: u.storyId ?? '',
    }));
  const phaseByPath = new Map<string, string>();
  for (const unit of units) {
    if (unit.kind === 'phase') for (const f of unit.files) phaseByPath.set(f.from, unit.id);
  }
  const { manifest, manifestPath, yamlChars } = buildMigrationManifest(
    planRepo,
    legacy,
    phaseInfos,
    phaseByPath
  );
  const knownPaths = new Set(manifest.documents.map((d) => d.path));

  const migrationTaskPath = path.join(planRepo, '.trailspec', 'migration-task.md');
  fs.writeFileSync(migrationTaskPath, buildMigrationTaskMarkdown(planRepo, inventory), 'utf8');

  // ---- Etapa 2: contrato De/Para preenchido pela IA ----
  let plan: MigrationPlan | undefined;
  let errors: string[] = [];
  let attempts = 0;
  let reusedPlan = false;
  let lastLogPath: string | undefined;
  let ideHandoff = false;
  const usages: Array<AgentUsage | undefined> = [];

  if (fs.existsSync(planPath)) {
    const check = validateMigrationPlan(fs.readFileSync(planPath, 'utf8'), knownPaths);
    if (check.plan) {
      plan = check.plan;
      reusedPlan = true;
    } else if (!/^\s*purpose:\s*""/m.test(fs.readFileSync(planPath, 'utf8'))) {
      errors = check.errors; // plano parcial/inválido: a IA corrige em vez de recomeçar
    } else {
      writePlanSkeleton(planRepo);
    }
  } else {
    writePlanSkeleton(planRepo);
  }

  const model = resolveConfiguredModel(adapter, 'standard', updatedConfig, options.model);
  while (!plan && attempts < MAX_PLAN_ATTEMPTS && !ideHandoff) {
    attempts++;
    spinner.step(
      t(`Etapa 2/3 — IA preenchendo o contrato De/Para (tentativa {attempts}/{MAX_PLAN_ATTEMPTS})…`, { attempts: attempts, MAX_PLAN_ATTEMPTS: MAX_PLAN_ATTEMPTS })
    );
    let result: AgentExecutionResult;
    try {
      result = await executor.execute({
        ...(spinner.onProgress ? { onProgress: spinner.onProgress } : {}),
        adapter,
        role: 'pathfinder',
        cwd: planRepo,
        execEffort: 'standard',
        modelTier: resolveModelTier('standard'),
        ...(model ? { model } : {}),
        prompt: buildPlanPrompt(planRepo, manifest.documents.length, errors),
        readOnly: false,
        storyId: 'migrate-plan',
        phaseId: `plano-${attempts}`,
        planRepo,
        ...(verbose ? { verbose: true } : {}),
      });
    } catch (error) {
      spinner.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (result.logPath) lastLogPath = result.logPath;
    usages.push(result.usage);
    if (result.ideHandoff) {
      ideHandoff = true;
      break;
    }
    if (result.exitCode !== 0) {
      spinner.fail(t(`agente falhou (exit {exitCode})`, { exitCode: result.exitCode }));
      throw new Error(
        t(`Agente pathfinder falhou durante migrate-plan (exit {exitCode}): {v}`, { exitCode: result.exitCode, v: result.stderr || result.stdout })
      );
    }
    const check = fs.existsSync(planPath)
      ? validateMigrationPlan(fs.readFileSync(planPath, 'utf8'), knownPaths)
      : { errors: [t('.trailspec/migration-plan.yaml não foi gerado.')] };
    if ('plan' in check && check.plan) plan = check.plan;
    else errors = check.errors;
  }

  if (ideHandoff) {
    spinner.succeed(t('Modo IDE: preencha .trailspec/migration-plan.yaml e rode `trailspec migrate-plan` novamente.'));
    const indexResult = rebuildIndex(planRepo);
    return {
      planRepo,
      migrationTaskPath,
      migrationReportPath: path.join(planRepo, 'migration-report.md'),
      inventoriedFiles: inventory,
      legacyFiles,
      adapter,
      ideHandoff: true,
      indexResult,
      ...(lastLogPath ? { logPath: lastLogPath } : {}),
    };
  }

  if (!plan) {
    spinner.fail(t('contrato De/Para inválido'));
    throw new Error(
      t(`migration-plan.yaml inválido após {attempts} tentativa(s) (arquivo mantido em {planPath} para ajuste manual; rode novamente para a IA corrigir):\n{errors}`, { attempts: attempts, planPath: planPath, errors: errors
        .slice(0, 15)
        .map((e) => `- ${e}`)
        .join('\n') })
    );
  }

  // ---- Etapa 3: materialização determinística + índice ----
  spinner.step(t('Etapa 3/3 — materializando constitution, architecture-map, ADRs, stories e relatório…'));
  const materialized = materializeMigrationPlan(plan, {
    planRepo,
    units,
    promotedUnitIds: promotedIds,
    storyBase: units.some((u) => u.kind === 'phase') ? 100 : 1,
  });
  state.consolidated = true;
  saveMigrationState(planRepo, state);

  spinner.step(t('Etapa 3/3 — indexando memória (FTS5)…'));
  const indexResult = rebuildIndex(planRepo);

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  const totalUsage = sumUsage(usages);
  spinner.succeed(
    t(`Migração concluída em {seconds}s · {adrs} ADR(s), {stories} story(ies), {size} fase(s) promovida(s) · {indexedCount} doc(s) indexado(s){v}{v2}`, { seconds: seconds, adrs: materialized.adrs.length, stories: materialized.stories.length, size: promotedIds.size, indexedCount: indexResult.indexedCount, v: reusedPlan ? t(' · plano reaproveitado (sem agente)') : '', v2: totalUsage ? ` · IA: ${formatUsage(totalUsage)}` : '' })
  );

  return {
    planRepo,
    migrationTaskPath,
    migrationReportPath: materialized.reportPath,
    inventoriedFiles: inventory,
    legacyFiles,
    adapter,
    indexResult,
    ...(lastLogPath ? { logPath: lastLogPath } : {}),
    materialized: {
      manifestPath,
      planPath,
      manifestChars: yamlChars,
      detailLevel: manifest.summary.detail_level,
      attempts,
      reusedPlan,
      ...(totalUsage ? { usage: totalUsage } : {}),
      adrs: materialized.adrs.length,
      stories: materialized.stories.length,
      conflicts: materialized.conflicts,
      promotedPhases: promotedIds.size,
      filesPreserved: preserved,
      consolidatedFiles: materialized.consolidatedFiles,
      decisionSources: materialized.decisionSources,
      decisionSourcesWithoutAdr: materialized.decisionSourcesWithoutAdr,
    },
  };
}

// ---------------------------------------------------------------------------
// Cleanup (zip backup + remove originals) and rollback
// ---------------------------------------------------------------------------

export interface CleanupOptions {
  planRepo?: string;
  cwd?: string;
  /** Called with the summary before anything is deleted. Return false to abort. */
  confirm?: (summary: { files: number; bytes: number; zipPath: string }) => Promise<boolean>;
}

export interface CleanupResult {
  planRepo: string;
  zipPath: string;
  filesArchived: number;
  filesRemoved: number;
  aborted: boolean;
}

export function backupZipPath(planRepo: string): string {
  return path.join(planRepo, '.trailspec', 'backup.zip');
}

export async function executeMigrateCleanup(options: CleanupOptions = {}): Promise<CleanupResult> {
  const planRepo = resolveTargetPlanRepo(options);
  const state = loadMigrationState(planRepo);
  const zipPath = backupZipPath(planRepo);

  if (!state) {
    throw new Error(
      t('Nenhuma migração por fases encontrada (.trailspec/migration-state.json). Rode `trailspec migrate-plan` primeiro.')
    );
  }
  const pending = Object.entries(state.units).filter(([, u]) => u.status !== 'done');
  if (pending.length > 0 || !state.consolidated) {
    throw new Error(
      t(`Migração incompleta — limpeza bloqueada. Unidades não concluídas: {v}{v2}. Rode \`trailspec migrate-plan\` novamente para retomar.`, { v: pending.map(([id]) => id).join(', ') || t('(nenhuma)'), v2: state.consolidated ? '' : t('; materialização do plano pendente') })
    );
  }

  const legacy = collectPlanInventory(planRepo).filter((e) => e.category === 'legacy');
  const units = buildMigrationUnits(legacy);
  const files = units.flatMap((u) => u.files);
  if (files.length === 0) {
    return { planRepo, zipPath, filesArchived: 0, filesRemoved: 0, aborted: false };
  }

  // Safety: every original must already have an identical copy inside the Trailspec tree.
  const missing = files.filter((f) => {
    const dest = path.join(planRepo, f.to);
    return !fs.existsSync(dest) || fs.statSync(dest).size !== f.sizeBytes;
  });
  if (missing.length > 0) {
    throw new Error(
      t(`Limpeza bloqueada: {missing} arquivo(s) sem cópia íntegra no padrão Trailspec (ex.: {missing2}). Rode \`trailspec migrate-plan\` novamente.`, { missing: missing.length, missing2: missing
        .slice(0, 3)
        .map((m) => m.from)
        .join(', ') })
    );
  }

  // Decisions guard: every legacy text document must already be searchable in the index.
  const index = rebuildIndex(planRepo);
  const indexed = new Set(index.indexedFiles);
  const notIndexed = files.filter((f) => /\.(md|txt|ya?ml)$/i.test(f.to) && !indexed.has(f.to));
  if (notIndexed.length > 0) {
    throw new Error(
      t(`Limpeza bloqueada: {notIndexed} documento(s) legado(s) não estão no índice de memória (ex.: {notIndexed2}).`, { notIndexed: notIndexed.length, notIndexed2: notIndexed
        .slice(0, 3)
        .map((m) => m.from)
        .join(', ') })
    );
  }

  const bytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (options.confirm && !(await options.confirm({ files: files.length, bytes, zipPath }))) {
    return { planRepo, zipPath, filesArchived: 0, filesRemoved: 0, aborted: true };
  }

  // Build the backup under a temp name, verify it, only then replace and delete originals.
  const tmpZip = `${zipPath}.tmp`;
  await createZip(
    tmpZip,
    files.map((f) => ({ name: f.from, absPath: path.join(planRepo, f.from) }))
  );
  const entries = await verifyZip(tmpZip);
  const names = new Set(entries.map((e) => e.name));
  if (entries.length !== files.length || files.some((f) => !names.has(f.from))) {
    fs.rmSync(tmpZip, { force: true });
    throw new Error(t('Backup inválido (contagem de entradas divergente). Nenhum arquivo foi removido.'));
  }
  fs.renameSync(tmpZip, zipPath);

  let removed = 0;
  const dirs = new Set<string>();
  for (const f of files) {
    const abs = path.join(planRepo, f.from);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
      removed++;
    }
    dirs.add(path.dirname(abs));
  }
  // Remove directories left empty (deepest first), never above the repo root.
  const root = path.resolve(planRepo);
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    let current = dir;
    while (current !== root && current.startsWith(root + path.sep)) {
      if (fs.existsSync(current) && fs.readdirSync(current).length === 0) {
        fs.rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    }
  }

  state.cleaned = true;
  state.backupZip = path.relative(planRepo, zipPath).replace(/\\/g, '/');
  saveMigrationState(planRepo, state);
  return { planRepo, zipPath, filesArchived: files.length, filesRemoved: removed, aborted: false };
}

export interface RollbackResult {
  planRepo: string;
  zipPath: string;
  filesRestored: number;
}

/** Restores the original legacy tree from `.trailspec/backup.zip` (keeps the Trailspec structure). */
export async function executeMigrateRollback(
  options: { planRepo?: string; cwd?: string } = {}
): Promise<RollbackResult> {
  const planRepo = resolveTargetPlanRepo(options);
  const zipPath = backupZipPath(planRepo);
  if (!fs.existsSync(zipPath)) {
    throw new Error(t(`Backup não encontrado: {zipPath}`, { zipPath: zipPath }));
  }
  await verifyZip(zipPath);
  const restored = await extractZip(zipPath, planRepo);
  const state = loadMigrationState(planRepo);
  if (state) {
    state.cleaned = false;
    saveMigrationState(planRepo, state);
  }
  return { planRepo, zipPath, filesRestored: restored.length };
}
