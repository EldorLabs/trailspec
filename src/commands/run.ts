import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { withAgentSpinner } from '../core/progress.js';
import {
  CliAgentExecutor,
  resolveAdapterName,
  resolveConfiguredModel,
  resolveModelTier,
  type AgentExecutor,
} from '../core/agent-adapter.js';
import {
  evaluateCircuitBreakerFailure,
  runQualityGateCommands,
  writeLastErrorLog,
} from '../core/circuit-breaker.js';
import {
  captureWorkingTreeSnapshot,
  diffWorkingTreeSnapshots,
  ensureFeatureBranch,
  isGitRepository,
  verifyPhaseScopeFor,
} from '../core/git-ops.js';
import {
  orderPhasesTopologically,
  parseAndValidateHandoff,
  resolveHandoffPath,
} from '../core/handoff-validator.js';
import {
  createInitialLedger,
  saveLedger,
  verifyLedgerEvidences,
} from '../core/ledger.js';
import { rebuildIndex } from '../core/memory-index.js';
import { readTrailspecConfig, skillPath } from '../core/template-installer.js';
import type {
  AdapterName,
  CurrentTaskProjection,
  ExecutionLedger,
  HandoffContract,
  PhaseSpec,
  ResultContract,
} from '../core/types.js';
import { isMultiRepo } from '../core/targets.js';
import { t } from '../core/i18n.js';

export interface RunOptions {
  storyPath: string;
  adapter?: AdapterName | string;
  /** Overrides the model from .trailspec/config.yaml for every agent call */
  model?: string;
  executor?: AgentExecutor;
  verbose?: boolean;
}

export interface RunResult {
  storyId: string;
  targetRepo: string;
  planRepo: string;
  featureBranch: string;
  resultYamlPath: string | null;
  ledger: ExecutionLedger;
}

export class ScopeViolationError extends Error {
  public readonly violations: string[];

  constructor(phaseId: string, violations: string[]) {
    super(
      t(`Violação de escopo na fase "{phaseId}". Arquivos alterados fora de allowed_files: {violations}`, { phaseId: phaseId, violations: violations.join(', ') })
    );
    this.name = 'ScopeViolationError';
    this.violations = violations;
  }
}

export class CircuitBreakerError extends Error {
  public readonly mode: 'abort_stall' | 'abort_max_retries';

  constructor(message: string, mode: 'abort_stall' | 'abort_max_retries') {
    super(message);
    this.name = 'CircuitBreakerError';
    this.mode = mode;
  }
}

export function findControlPlaneRoot(storyDir: string): string {
  let current = path.resolve(storyDir);
  for (let i = 0; i < 6; i++) {
    if (
      fs.existsSync(path.join(current, 'constitution.md')) ||
      fs.existsSync(path.join(current, 'architecture-map.md')) ||
      fs.existsSync(path.join(current, '.trailspec', 'config.yaml'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(storyDir, '..', '..');
}

export function resolveTargetRepoPath(
  storyDir: string,
  planRepo: string,
  targetRepoField: string
): string {
  if (path.isAbsolute(targetRepoField)) {
    return path.resolve(targetRepoField);
  }
  const fromPlanRoot = path.resolve(planRepo, targetRepoField);
  if (fs.existsSync(fromPlanRoot)) {
    return fromPlanRoot;
  }
  const fromStoryDir = path.resolve(storyDir, targetRepoField);
  if (fs.existsSync(fromStoryDir)) {
    return fromStoryDir;
  }
  return fromPlanRoot;
}

export function writeCurrentTaskProjection(
  targetRepo: string,
  handoff: HandoffContract,
  phase: PhaseSpec
): string {
  const projection: CurrentTaskProjection = {
    version: handoff.version,
    story_id: handoff.story_id,
    feature_branch: handoff.feature_branch,
    scope: handoff.scope ?? 'workspace',
    context_slice: handoff.context_slice,
    phase: {
      id: phase.id,
      name: phase.name,
      agent_role: phase.agent_role,
      exec_effort: phase.exec_effort ?? 'needs-judgment',
      file_affinity_group: phase.file_affinity_group,
      allowed_files: phase.allowed_files,
      read_only_files: phase.read_only_files ?? [],
      instructions: phase.instructions,
      acceptance_commands: phase.acceptance_commands,
    },
    quality_gates: handoff.quality_gates,
  };

  const filePath = path.join(targetRepo, '.trailspec', 'current-task.yaml');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, yaml.dump(projection, { noRefs: true }), 'utf8');
  return filePath;
}

export function ensureArchChangelogUpdated(
  targetRepo: string,
  handoff: HandoffContract,
  ledger: ExecutionLedger
): string[] {
  const updatedFiles: string[] = [];
  const changedList = Array.from(
    new Set(ledger.phases.flatMap((p) => p.files_changed))
  );

  for (const relPath of handoff.documentation.update_files) {
    const fullPath = path.join(targetRepo, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const existing = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
    if (!existing.includes(handoff.story_id)) {
      const entry = [
        `## ${new Date().toISOString().slice(0, 10)} — ${handoff.story_id} (\`${handoff.feature_branch}\`)`,
        '',
        `- **Resumo:** ${handoff.context_slice.summary.trim().split(/\r?\n/)[0] ?? handoff.story_id}`,
        `- **Arquivos alterados:** ${changedList.length > 0 ? changedList.map((f) => `\`${f}\``).join(', ') : 'nenhum'}`,
        '',
      ].join('\n');
      const header = existing ? '' : '# Architecture Changelog\n\n';
      fs.writeFileSync(fullPath, `${header}${existing}${existing.endsWith('\n') || !existing ? '' : '\n'}${entry}`, 'utf8');
    }
    updatedFiles.push(relPath);
  }
  return updatedFiles;
}

export function ensureArchitectureMapUpdated(
  planRepo: string,
  handoff: HandoffContract,
  ledger: ExecutionLedger
): boolean {
  const archMapPath = path.join(planRepo, 'architecture-map.md');
  const existing = fs.existsSync(archMapPath)
    ? fs.readFileSync(archMapPath, 'utf8')
    : '# Architecture Map (L1)\n\n';
  // Multi-repo stories add one entry per repository.
  const heading = `### Entrega ${handoff.story_id}${handoff.target_name ? ` (${handoff.target_name})` : ''}`;
  if (!existing.includes(handoff.target_name ? heading : handoff.story_id)) {
    const files = Array.from(new Set(ledger.phases.flatMap((p) => p.files_changed)));
    const entry = [
      '',
      heading,
      `- **Branch:** \`${handoff.feature_branch}\``,
      `- **Componentes/Arquivos:** ${files.map((f) => `\`${f}\``).join(', ') || 'nenhum'}`,
      '',
    ].join('\n');
    fs.writeFileSync(
      archMapPath,
      `${existing}${existing.endsWith('\n') ? '' : '\n'}${entry}`,
      'utf8'
    );
  }
  return true;
}

export function buildResultContract(
  handoff: HandoffContract,
  ledger: ExecutionLedger
): ResultContract {
  const allAcceptance = ledger.phases.flatMap((p) =>
    p.acceptance_results.map((r) => ({
      command: r.command,
      status: r.status,
    }))
  );
  const secopsPassed = ledger.phases.every(
    (p) => !handoff.quality_gates.secops_check_command || p.secops_result?.status === 'PASS'
  );

  return {
    version: handoff.version,
    story_id: handoff.story_id,
    feature_branch: handoff.feature_branch,
    status: 'completed',
    completed_at: ledger.completed_at ?? new Date().toISOString(),
    summary: handoff.context_slice.summary.trim(),
    phases_completed: ledger.phases.map((p) => ({
      id: p.id,
      file_affinity_group:
        handoff.phases.find((hp) => hp.id === p.id)?.file_affinity_group ?? 'default',
      exec_effort: p.exec_effort,
      retries_used: p.retries_used,
      files_changed: p.files_changed,
    })),
    verification: {
      code_review: ledger.code_review === 'PENDING' ? 'SKIPPED' : ledger.code_review,
      secops_check: handoff.quality_gates.secops_check_command
        ? secopsPassed
          ? 'PASS'
          : 'FAIL'
        : 'SKIPPED',
      acceptance_commands: allAcceptance,
    },
    documentation_updated: ledger.documentation_updated,
    control_plane_sync: {
      architecture_map_updated: ledger.architecture_map_updated,
      architecture_map_notes: `Sincronizado automaticamente ao concluir ${handoff.story_id}.`,
    },
  };
}

export function cleanupEphemeralTrailspecFiles(targetRepo: string): void {
  const trailspecDir = path.join(targetRepo, '.trailspec');
  if (!fs.existsSync(trailspecDir)) return;

  for (const ephemeral of ['current-task.yaml', 'last-error.log', 'state.json']) {
    const filePath = path.join(trailspecDir, ephemeral);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  const remaining = fs.readdirSync(trailspecDir);
  if (remaining.length === 0) {
    fs.rmdirSync(trailspecDir);
  }
}

export async function executeRun(options: RunOptions): Promise<RunResult> {
  // 1. Validação & File-Affinity
  const { storyDir, handoffFile } = resolveHandoffPath(options.storyPath);
  const handoff = parseAndValidateHandoff(handoffFile);
  if (isMultiRepo(handoff)) {
    throw new Error(t('Esta história altera mais de um repositório (targets). A execução sem supervisão ainda não cobre isso: use `trailspec phase start <história>` a partir de cada repositório de código.'));
  }
  const planRepo = findControlPlaneRoot(storyDir);
  const targetRepo = resolveTargetRepoPath(storyDir, planRepo, handoff.target_repo);

  if (!fs.existsSync(targetRepo) || !isGitRepository(targetRepo)) {
    throw new Error(t(`target_repo inválido ou não é repositório Git: {targetRepo}`, { targetRepo: targetRepo }));
  }

  const targetConfig = readTrailspecConfig(targetRepo);
  const planConfig = readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, targetConfig ?? planConfig);
  const executor = options.executor ?? new CliAgentExecutor();
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');

  // 2. Preparação & Ledger (state.json)
  ensureFeatureBranch(targetRepo, handoff.base_branch, handoff.feature_branch);
  const orderedPhases = orderPhasesTopologically(handoff.phases);
  const ledger = createInitialLedger(handoff, orderedPhases, storyDir, targetRepo);
  saveLedger(targetRepo, ledger);

  // 3. Execução Isolada por Fase + Scope Check + Circuit Breaker Inteligente
  for (const phase of orderedPhases) {
    const phaseLedger = ledger.phases.find((p) => p.id === phase.id);
    if (!phaseLedger) {
      throw new Error(t(`Estado interno inconsistente para fase "{id}".`, { id: phase.id }));
    }

    phaseLedger.status = 'in_progress';
    saveLedger(targetRepo, ledger);

    writeCurrentTaskProjection(targetRepo, handoff, phase);
    const beforeSnapshot = captureWorkingTreeSnapshot(targetRepo);

    const execEffort = phase.exec_effort ?? 'needs-judgment';
    const modelTier = resolveModelTier(execEffort);
    const model = resolveConfiguredModel(adapter, execEffort, targetConfig, options.model);

    const builderPrompt = [
      `Execute a skill ${phase.agent_role} (${skillPath(targetRepo, phase.agent_role)}) usando .trailspec/current-task.yaml`,
      handoff.scope === 'files'
        ? `para a fase ${phase.id} (${phase.name}) respeitando estritamente allowed_files.`
        : `para a fase ${phase.id} (${phase.name}) dentro do repositório, sem alterar read_only_files.`,
    ].join(' ');

    const builderRes = await withAgentSpinner(`${phase.agent_role} (${phase.id})`, verbose, (onProgress) => executor.execute({
      ...(onProgress ? { onProgress } : {}),
      adapter,
      role: phase.agent_role,
      cwd: targetRepo,
      execEffort,
      modelTier,
      ...(model ? { model } : {}),
      prompt: builderPrompt,
      readOnly: false,
      storyId: handoff.story_id,
      phaseId: phase.id,
      allowedFiles: phase.allowed_files,
      planRepo,
      ...(verbose ? { verbose: true } : {}),
    }), model);

    if (builderRes.exitCode !== 0) {
      phaseLedger.status = 'failed';
      ledger.status = 'failed';
      ledger.halt_reason = t(`Agente {agent_role} falhou na fase {id} (exit {exitCode}).`, { agent_role: phase.agent_role, id: phase.id, exitCode: builderRes.exitCode });
      saveLedger(targetRepo, ledger);
      throw new Error(ledger.halt_reason);
    }

    if (builderRes.ideHandoff) {
      phaseLedger.status = 'pending';
      saveLedger(targetRepo, ledger);
      return {
        storyId: handoff.story_id,
        targetRepo,
        planRepo,
        featureBranch: handoff.feature_branch,
        resultYamlPath: null,
        ledger,
      };
    }

    // Scope Check após fase
    const changedFiles = diffWorkingTreeSnapshots(targetRepo, beforeSnapshot);
    const scope = verifyPhaseScopeFor(handoff.scope, changedFiles, phase);
    phaseLedger.files_changed = changedFiles;
    phaseLedger.scope_check = {
      passed: scope.passed,
      changed_files: changedFiles,
      violations: scope.violations,
    };
    saveLedger(targetRepo, ledger);

    if (!scope.passed) {
      phaseLedger.status = 'halted';
      ledger.status = 'failed';
      ledger.halt_reason = t(`Scope Check falhou na fase "{id}": {violations}`, { id: phase.id, violations: scope.violations.join(', ') });
      saveLedger(targetRepo, ledger);
      throw new ScopeViolationError(phase.id, scope.violations);
    }

    // Quality Gates & Circuit Breaker Inteligente
    while (true) {
      const gateResult = await runQualityGateCommands(
        phase.acceptance_commands,
        handoff.quality_gates.secops_check_command,
        targetRepo
      );
      phaseLedger.acceptance_results = gateResult.acceptanceResults;
      phaseLedger.secops_result = gateResult.secopsResult;
      saveLedger(targetRepo, ledger);

      if (gateResult.passed) {
        phaseLedger.status = 'passed';
        saveLedger(targetRepo, ledger);
        break;
      }

      const compactedError = gateResult.compactedError ?? t('(erro desconhecido)');
      writeLastErrorLog(
        targetRepo,
        gateResult.failedCommand ?? 'quality_gate',
        compactedError
      );

      const evaluation = evaluateCircuitBreakerFailure(
        phaseLedger,
        compactedError,
        handoff.quality_gates.max_retries
      );
      phaseLedger.last_error_signature = evaluation.signature;
      phaseLedger.consecutive_same_error_count = evaluation.consecutiveSameErrorCount;

      if (evaluation.action !== 'retry') {
        phaseLedger.status = 'halted';
        ledger.status = 'escalated';
        ledger.halt_reason = evaluation.reason;
        saveLedger(targetRepo, ledger);
        throw new CircuitBreakerError(evaluation.reason, evaluation.action);
      }

      phaseLedger.retries_used += 1;
      saveLedger(targetRepo, ledger);

      const fixerModel = resolveConfiguredModel(adapter, execEffort, targetConfig, options.model);
      const fixerPrompt = [
        `Execute a skill sentinel (${skillPath(targetRepo, 'sentinel')}) lendo apenas .trailspec/last-error.log e .trailspec/current-task.yaml`,
        `(tentativa ${phaseLedger.retries_used}/${handoff.quality_gates.max_retries}).`,
      ].join(' ');

      const fixerRes = await withAgentSpinner(`sentinel (${phase.id})`, verbose, (onProgress) => executor.execute({
        ...(onProgress ? { onProgress } : {}),
        adapter,
        role: 'sentinel',
        cwd: targetRepo,
        execEffort,
        modelTier,
        ...(fixerModel ? { model: fixerModel } : {}),
        prompt: fixerPrompt,
        readOnly: false,
        storyId: handoff.story_id,
        phaseId: phase.id,
        attempt: phaseLedger.retries_used,
        allowedFiles: phase.allowed_files,
        planRepo,
        ...(verbose ? { verbose: true } : {}),
      }), fixerModel);

      if (fixerRes.exitCode !== 0) {
        phaseLedger.status = 'halted';
        ledger.status = 'failed';
        ledger.halt_reason = t(`Agente sentinel falhou (exit {exitCode}).`, { exitCode: fixerRes.exitCode });
        saveLedger(targetRepo, ledger);
        throw new Error(ledger.halt_reason);
      }

      const postFixChanged = diffWorkingTreeSnapshots(targetRepo, beforeSnapshot);
      const postFixScope = verifyPhaseScopeFor(handoff.scope, postFixChanged, phase);
      phaseLedger.files_changed = postFixChanged;
      phaseLedger.scope_check = {
        passed: postFixScope.passed,
        changed_files: postFixChanged,
        violations: postFixScope.violations,
      };
      saveLedger(targetRepo, ledger);

      if (!postFixScope.passed) {
        phaseLedger.status = 'halted';
        ledger.status = 'failed';
        ledger.halt_reason = t(`Scope Check falhou após sentinel na fase "{id}": {violations}`, { id: phase.id, violations: postFixScope.violations.join(', ') });
        saveLedger(targetRepo, ledger);
        throw new ScopeViolationError(phase.id, postFixScope.violations);
      }
    }
  }

  // 4. Encerramento & Sync Back
  if (handoff.quality_gates.code_review) {
    const reviewModel = resolveConfiguredModel(adapter, 'needs-judgment', targetConfig, options.model);
    const reviewRes = await withAgentSpinner('warden', verbose, (onProgress) => executor.execute({
      ...(onProgress ? { onProgress } : {}),
      adapter,
      role: 'warden',
      cwd: targetRepo,
      execEffort: 'needs-judgment',
      modelTier: resolveModelTier('needs-judgment'),
      ...(reviewModel ? { model: reviewModel } : {}),
      prompt:
        `Execute a skill warden (${skillPath(targetRepo, 'warden')}) em modo read-only usando AGENTS.md e .trailspec/current-task.yaml.`,
      readOnly: true,
      storyId: handoff.story_id,
      planRepo,
      ...(verbose ? { verbose: true } : {}),
    }), reviewModel);

    const requestedChanges =
      reviewRes.exitCode !== 0 ||
      /CHANGES_REQUESTED/i.test(reviewRes.stdout);
    if (requestedChanges) {
      ledger.code_review = 'CHANGES_REQUESTED';
      ledger.status = 'failed';
      ledger.halt_reason = t(`Code Review reprovado para {story_id}.`, { story_id: handoff.story_id });
      saveLedger(targetRepo, ledger);
      throw new Error(ledger.halt_reason);
    }

    ledger.code_review = 'APPROVED';
    saveLedger(targetRepo, ledger);
  }

  const docModel = resolveConfiguredModel(adapter, 'mechanical', targetConfig, options.model);
  const docRes = await withAgentSpinner('chronicler', verbose, (onProgress) => executor.execute({
    ...(onProgress ? { onProgress } : {}),
    adapter,
    role: 'chronicler',
    cwd: targetRepo,
    execEffort: 'mechanical',
    modelTier: resolveModelTier('mechanical'),
    ...(docModel ? { model: docModel } : {}),
    prompt:
      `Execute a skill chronicler (${skillPath(targetRepo, 'chronicler')}) atualizando docs/arch-changelog.md e preparando sync back.`,
    readOnly: false,
    storyId: handoff.story_id,
    planRepo,
    ...(verbose ? { verbose: true } : {}),
  }), docModel);

  if (docRes.exitCode !== 0) {
    ledger.status = 'failed';
    ledger.halt_reason = t(`Agente chronicler falhou (exit {exitCode}).`, { exitCode: docRes.exitCode });
    saveLedger(targetRepo, ledger);
    throw new Error(ledger.halt_reason);
  }

  ledger.documentation_updated = ensureArchChangelogUpdated(targetRepo, handoff, ledger);
  ledger.completed_at = new Date().toISOString();

  let resultYamlPath: string | null = null;
  if (handoff.documentation.sync_back_to_plan) {
    ledger.architecture_map_updated = ensureArchitectureMapUpdated(
      planRepo,
      handoff,
      ledger
    );
    resultYamlPath = path.join(storyDir, 'result.yaml');
    const resultContract = buildResultContract(handoff, ledger);
    fs.writeFileSync(resultYamlPath, yaml.dump(resultContract, { noRefs: true }), 'utf8');
    ledger.result_yaml_written = true;
  }

  ledger.status = 'completed';
  saveLedger(targetRepo, ledger);

  const evidenceCheck = verifyLedgerEvidences(ledger, handoff);
  if (!evidenceCheck.valid) {
    throw new Error(
      t(`Evidências obrigatórias ausentes em state.json:\n- {missing}`, { missing: evidenceCheck.missing.join('\n- ') })
    );
  }

  cleanupEphemeralTrailspecFiles(targetRepo);

  // Mantém o índice FTS5 do Control Plane sincronizado após o encerramento/documentação
  rebuildIndex(planRepo);

  return {
    storyId: handoff.story_id,
    targetRepo,
    planRepo,
    featureBranch: handoff.feature_branch,
    resultYamlPath,
    ledger,
  };
}
