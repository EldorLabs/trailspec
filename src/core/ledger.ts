import fs from 'node:fs';
import path from 'node:path';
import { resolveModelTier } from './agent-adapter.js';
import type {
  ExecutionLedger,
  HandoffContract,
  PhaseSpec,
} from './types.js';
import { t } from './i18n.js';

export function getLedgerPath(targetRepo: string): string {
  return path.join(targetRepo, '.trailspec', 'state.json');
}

export function createInitialLedger(
  handoff: HandoffContract,
  orderedPhases: PhaseSpec[],
  storyPath: string,
  resolvedTargetRepo: string
): ExecutionLedger {
  const now = new Date().toISOString();
  return {
    version: handoff.version,
    story_id: handoff.story_id,
    story_path: storyPath,
    target_repo: resolvedTargetRepo,
    ...(handoff.target_name ? { target_name: handoff.target_name } : {}),
    base_branch: handoff.base_branch,
    feature_branch: handoff.feature_branch,
    status: 'running',
    started_at: now,
    updated_at: now,
    completed_at: null,
    halt_reason: null,
    phases: orderedPhases.map((phase) => {
      const execEffort = phase.exec_effort ?? 'needs-judgment';
      return {
        id: phase.id,
        name: phase.name,
        agent_role: phase.agent_role,
        exec_effort: execEffort,
        model_tier: resolveModelTier(execEffort),
        status: 'pending',
        retries_used: 0,
        last_error_signature: null,
        consecutive_same_error_count: 0,
        scope_check: null,
        acceptance_results: [],
        secops_result: null,
        files_changed: [],
      };
    }),
    code_review: handoff.quality_gates.code_review ? 'PENDING' : 'SKIPPED',
    documentation_updated: [],
    result_yaml_written: false,
    architecture_map_updated: false,
  };
}

export function saveLedger(targetRepo: string, ledger: ExecutionLedger): string {
  const ledgerPath = getLedgerPath(targetRepo);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  ledger.updated_at = new Date().toISOString();
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  return ledgerPath;
}

export function loadLedger(targetRepo: string): ExecutionLedger | null {
  const ledgerPath = getLedgerPath(targetRepo);
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as ExecutionLedger;
}

export function verifyLedgerEvidences(
  ledger: ExecutionLedger,
  handoff: HandoffContract
): { valid: boolean; missing: string[] } {
  const missing: string[] = [];

  for (const phase of ledger.phases) {
    if (phase.status !== 'passed') {
      missing.push(t(`Fase "{id}" não concluída (status: {status}).`, { id: phase.id, status: phase.status }));
    }
    if (!phase.scope_check || !phase.scope_check.passed) {
      missing.push(t(`Scope Check da fase "{id}" não aprovado.`, { id: phase.id }));
    }
    for (const cmd of phase.acceptance_results) {
      if (cmd.status !== 'PASS') {
        missing.push(t(`Acceptance command falhou na fase "{id}": {command}`, { id: phase.id, command: cmd.command }));
      }
    }
    if (handoff.quality_gates.secops_check_command) {
      if (!phase.secops_result || phase.secops_result.status !== 'PASS') {
        missing.push(t(`SecOps check não aprovado na fase "{id}".`, { id: phase.id }));
      }
    }
  }

  if (handoff.quality_gates.code_review && ledger.code_review !== 'APPROVED') {
    missing.push(t(`Code review obrigatório não aprovado (status: {code_review}).`, { code_review: ledger.code_review }));
  }

  if (handoff.documentation.update_files.length > 0 && ledger.documentation_updated.length === 0) {
    missing.push(t('Documentação técnica obrigatória não registrada.'));
  }

  if (handoff.documentation.sync_back_to_plan) {
    if (!ledger.result_yaml_written) {
      missing.push(t('result.yaml não registrado no Control Plane.'));
    }
    if (!ledger.architecture_map_updated) {
      missing.push(t('architecture-map.md não atualizado no Control Plane.'));
    }
  }

  return {
    valid: missing.length === 0,
    missing,
  };
}
