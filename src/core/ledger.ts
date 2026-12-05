import fs from 'node:fs';
import path from 'node:path';
import { resolveModelTier } from './agent-adapter.js';
import type {
  ExecutionLedger,
  HandoffContract,
  PhaseSpec,
} from './types.js';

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
      missing.push(`Fase "${phase.id}" não concluída (status: ${phase.status}).`);
    }
    if (!phase.scope_check || !phase.scope_check.passed) {
      missing.push(`Scope Check da fase "${phase.id}" não aprovado.`);
    }
    for (const cmd of phase.acceptance_results) {
      if (cmd.status !== 'PASS') {
        missing.push(`Acceptance command falhou na fase "${phase.id}": ${cmd.command}`);
      }
    }
    if (handoff.quality_gates.secops_check_command) {
      if (!phase.secops_result || phase.secops_result.status !== 'PASS') {
        missing.push(`SecOps check não aprovado na fase "${phase.id}".`);
      }
    }
  }

  if (handoff.quality_gates.code_review && ledger.code_review !== 'APPROVED') {
    missing.push(`Code review obrigatório não aprovado (status: ${ledger.code_review}).`);
  }

  if (handoff.documentation.update_files.length > 0 && ledger.documentation_updated.length === 0) {
    missing.push('Documentação técnica obrigatória não registrada.');
  }

  if (handoff.documentation.sync_back_to_plan) {
    if (!ledger.result_yaml_written) {
      missing.push('result.yaml não registrado no Control Plane.');
    }
    if (!ledger.architecture_map_updated) {
      missing.push('architecture-map.md não atualizado no Control Plane.');
    }
  }

  return {
    valid: missing.length === 0,
    missing,
  };
}
