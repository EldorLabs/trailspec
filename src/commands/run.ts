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
