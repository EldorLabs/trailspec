import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import type {
  AcceptanceCriterion,
  ExecEffort,
  HandoffContract,
  PhaseSpec,
  ScopeMode,
  TargetSpec,
} from './types.js';
import { t } from './i18n.js';

export class HandoffValidationError extends Error {
  public readonly issues: string[];

  constructor(issues: string[]) {
    super(t(`Validação do handoff.yaml falhou:\n- {issues}`, { issues: issues.join('\n- ') }));
    this.name = 'HandoffValidationError';
    this.issues = issues;
  }
}

export function normalizeRepoRelativePath(filePath: string): string {
  const posix = filePath.replace(/\\/g, '/').trim();
  const stripped = posix.replace(/^\.\//, '').replace(/\/+$/, '');
  return stripped;
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function resolveHandoffPath(storyOrHandoffPath: string): {
  storyDir: string;
  handoffFile: string;
} {
  const resolved = path.resolve(storyOrHandoffPath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    return {
      storyDir: resolved,
      handoffFile: path.join(resolved, 'handoff.yaml'),
    };
  }
  return {
    storyDir: path.dirname(resolved),
    handoffFile: resolved,
  };
}

export function parseAndValidateHandoff(handoffFilePath: string): HandoffContract {
  if (!fs.existsSync(handoffFilePath)) {
    throw new HandoffValidationError([
      t(`Arquivo handoff.yaml não encontrado em: {handoffFilePath}`, { handoffFilePath: handoffFilePath }),
    ]);
  }

  const rawContent = fs.readFileSync(handoffFilePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new HandoffValidationError([t(`YAML inválido: {message}`, { message: message })]);
  }

  return validateHandoffObject(parsed);
}

export function validateHandoffObject(data: unknown): HandoffContract {
  const issues: string[] = [];

  if (!isRecord(data)) {
    throw new HandoffValidationError(['O documento raiz deve ser um objeto YAML.']);
  }

  if (!isNonEmptyString(data.version)) {
    issues.push(t('Campo obrigatório "version" ausente ou vazio.'));
  }
  if (!isNonEmptyString(data.story_id)) {
    issues.push(t('Campo obrigatório "story_id" ausente ou vazio.'));
  }
  const targets: TargetSpec[] = [];
  if (data.targets !== undefined) {
    if (!Array.isArray(data.targets) || data.targets.length === 0) {
      issues.push(t('Campo "targets" deve ser uma lista não vazia de repositórios (name e path).'));
    } else {
      const names = new Set<string>();
      for (const [idx, raw] of data.targets.entries()) {
        if (!isRecord(raw) || !isNonEmptyString(raw.name) || !isNonEmptyString(raw.path)) {
          issues.push(t(`targets[{idx}] deve conter "name" e "path".`, { idx }));
          continue;
        }
        const name = raw.name.trim();
        if (/[*?]/.test(raw.path)) {
          issues.push(t(`targets[{idx}].path não aceita curingas: liste cada repositório. O curinga vale em code_repos (config do plano).`, { idx }));
          continue;
        }
        if (names.has(name)) {
          issues.push(t(`Nome de repositório duplicado em targets: "{name}".`, { name }));
          continue;
        }
        names.add(name);
        const target: TargetSpec = { name, path: raw.path.trim() };
        if (isNonEmptyString(raw.base_branch)) target.base_branch = raw.base_branch.trim();
        if (isNonEmptyString(raw.feature_branch)) target.feature_branch = raw.feature_branch.trim();
        targets.push(target);
      }
    }
  }
  if (!isNonEmptyString(data.target_repo) && targets.length === 0 && data.targets === undefined) {
    issues.push(t('Campo obrigatório "target_repo" ausente ou vazio.'));
  }
  if (!isNonEmptyString(data.base_branch)) {
    issues.push(t('Campo obrigatório "base_branch" ausente ou vazio.'));
  }
  if (!isNonEmptyString(data.feature_branch)) {
    issues.push(t('Campo obrigatório "feature_branch" ausente ou vazio.'));
  }

  let scopeMode: ScopeMode = 'workspace';
  if (data.scope !== undefined) {
    if (data.scope !== 'workspace' && data.scope !== 'files') {
      issues.push(t('Campo "scope" inválido: use "workspace" (padrão) ou "files".'));
    } else {
      scopeMode = data.scope;
    }
  }

  const rawSlice = data.context_slice;
  if (!isRecord(rawSlice)) {
    issues.push(t('Campo obrigatório "context_slice" deve ser um objeto.'));
  } else {
    if (!isNonEmptyString(rawSlice.summary)) {
      issues.push(t('Campo obrigatório "context_slice.summary" ausente ou vazio.'));
    }
    if (!isStringArray(rawSlice.architectural_constraints)) {
      issues.push(
        t('Campo obrigatório "context_slice.architectural_constraints" deve ser uma lista de strings.')
      );
    }
    if (
      rawSlice.out_of_scope !== undefined &&
      !isStringArray(rawSlice.out_of_scope)
    ) {
      issues.push('"context_slice.out_of_scope" deve ser uma lista de strings.');
    }
    if (rawSlice.acceptance_criteria !== undefined) {
      if (!Array.isArray(rawSlice.acceptance_criteria)) {
        issues.push('"context_slice.acceptance_criteria" deve ser uma lista.');
      } else {
        for (const [idx, item] of rawSlice.acceptance_criteria.entries()) {
          if (
            !isRecord(item) ||
            !isNonEmptyString(item.id) ||
            !isNonEmptyString(item.description)
          ) {
            issues.push(
              `"context_slice.acceptance_criteria[${idx}]" deve conter "id" e "description".`
            );
          }
        }
      }
    }
  }

  const phases: PhaseSpec[] = [];
  if (!Array.isArray(data.phases) || data.phases.length === 0) {
    issues.push(t('Campo obrigatório "phases" deve ser uma lista não vazia.'));
  } else {
    const seenIds = new Set<string>();
    const fileOwnerPhase = new Map<string, string>();

    for (const [idx, rawPhase] of data.phases.entries()) {
      if (!isRecord(rawPhase)) {
        issues.push(`phases[${idx}] deve ser um objeto.`);
        continue;
      }

      const phaseId = isNonEmptyString(rawPhase.id) ? rawPhase.id.trim() : `phases[${idx}]`;
      if (!isNonEmptyString(rawPhase.id)) {
        issues.push(t(`phases[{idx}].id é obrigatório.`, { idx: idx }));
      } else if (seenIds.has(phaseId)) {
        issues.push(`ID de fase duplicado: "${phaseId}".`);
      } else {
        seenIds.add(phaseId);
      }

      if (!isNonEmptyString(rawPhase.name)) {
        issues.push(t(`phases[{idx}].name é obrigatório.`, { idx: idx }));
      }
      let phaseRepo: string | undefined;
      if (targets.length > 0) {
        if (isNonEmptyString(rawPhase.repo)) {
          phaseRepo = rawPhase.repo.trim();
          if (!targets.some((target) => target.name === phaseRepo)) {
            issues.push(t(`phases[{idx}].repo "{repo}" não existe em targets.`, { idx, repo: phaseRepo }));
          }
        } else if (targets.length === 1) {
          phaseRepo = targets[0]!.name;
        } else {
          issues.push(t(`phases[{idx}].repo é obrigatório quando há mais de um repositório em targets.`, { idx }));
        }
      } else if (rawPhase.repo !== undefined) {
        issues.push(t(`phases[{idx}].repo só vale quando o handoff declara "targets".`, { idx }));
      }
      if (!isNonEmptyString(rawPhase.agent_role)) {
        issues.push(t(`phases[{idx}].agent_role é obrigatório.`, { idx: idx }));
      }
      if (!isNonEmptyString(rawPhase.file_affinity_group)) {
        issues.push(t(`phases[{idx}].file_affinity_group é obrigatório.`, { idx: idx }));
      }
      if (!isNonEmptyString(rawPhase.instructions)) {
        issues.push(t(`phases[{idx}].instructions é obrigatório.`, { idx: idx }));
      }

      let execEffort: ExecEffort = 'needs-judgment';
      if (rawPhase.exec_effort !== undefined) {
        if (
          rawPhase.exec_effort !== 'mechanical' &&
          rawPhase.exec_effort !== 'standard' &&
          rawPhase.exec_effort !== 'needs-judgment'
        ) {
          issues.push(
            t(`phases[{idx}].exec_effort inválido: "{String}". Use "mechanical", "standard" ou "needs-judgment".`, { idx: idx, String: String(rawPhase.exec_effort) })
          );
        } else {
          execEffort = rawPhase.exec_effort;
        }
      }

      const hasAllowedFiles = rawPhase.allowed_files !== undefined;
      if (!isStringArray(rawPhase.allowed_files) && (scopeMode === 'files' || hasAllowedFiles)) {
        issues.push(t(`phases[{idx}].allowed_files deve ser uma lista não vazia.`, { idx: idx }));
      } else if (scopeMode === 'files' && (rawPhase.allowed_files as string[]).length === 0) {
        issues.push(t(`phases[{idx}].allowed_files deve ser uma lista não vazia.`, { idx: idx }));
      } else if (isStringArray(rawPhase.allowed_files)) {
        for (const rawFile of rawPhase.allowed_files) {
          const normalized = normalizeRepoRelativePath(rawFile);
          if (!normalized || normalized.startsWith('..')) {
            issues.push(
              t(`phases[{idx}].allowed_files contém caminho inválido: "{rawFile}".`, { idx: idx, rawFile: rawFile })
            );
            continue;
          }
          // The same relative path in two different repositories is two different files.
          const ownerKey = `${phaseRepo ?? ''}::${normalized}`;
          const existingOwner = fileOwnerPhase.get(ownerKey);
          if (scopeMode === 'workspace') continue; // File-Affinity only matters when scope is strict
          if (existingOwner && existingOwner !== phaseId) {
            issues.push(
              t(`Violação de File-Affinity: arquivo "{normalized}" aparece em fases distintas ("{existingOwner}" e "{phaseId}").`, { normalized: normalized, existingOwner: existingOwner, phaseId: phaseId })
            );
          } else {
            fileOwnerPhase.set(ownerKey, phaseId);
          }
        }
      }

      if (
        rawPhase.read_only_files !== undefined &&
        !isStringArray(rawPhase.read_only_files)
      ) {
        issues.push(`phases[${idx}].read_only_files deve ser uma lista de strings.`);
      }

      if (rawPhase.depends_on !== undefined && !isStringArray(rawPhase.depends_on)) {
        issues.push(`phases[${idx}].depends_on deve ser uma lista de strings.`);
      }

      if (!isStringArray(rawPhase.acceptance_commands)) {
        issues.push(`phases[${idx}].acceptance_commands deve ser uma lista de strings.`);
      }

      if (issues.length === 0) {
        const phase: PhaseSpec = {
          id: phaseId,
          name: (rawPhase.name as string).trim(),
          agent_role: (rawPhase.agent_role as string).trim(),
          exec_effort: execEffort,
          file_affinity_group: (rawPhase.file_affinity_group as string).trim(),
          allowed_files: ((rawPhase.allowed_files as string[] | undefined) ?? []).map(normalizeRepoRelativePath),
          instructions: rawPhase.instructions as string,
          acceptance_commands: rawPhase.acceptance_commands as string[],
        };
        if (rawPhase.depends_on !== undefined) {
          phase.depends_on = rawPhase.depends_on as string[];
        }
        if (phaseRepo !== undefined) phase.repo = phaseRepo;
        if (isNonEmptyString(rawPhase.parallel_group)) {
          phase.parallel_group = rawPhase.parallel_group.trim();
        }
        if (rawPhase.read_only_files !== undefined) {
          phase.read_only_files = (rawPhase.read_only_files as string[]).map(
            normalizeRepoRelativePath
          );
        }
        phases.push(phase);
      }
    }

    // Validate depends_on references and detect cycles
    if (issues.length === 0) {
      for (const phase of phases) {
        for (const dep of phase.depends_on ?? []) {
          if (!seenIds.has(dep)) {
            issues.push(`Fase "${phase.id}" depende de fase inexistente "${dep}".`);
          }
          if (dep === phase.id) {
            issues.push(t(`Fase "{id}" não pode depender de si mesma.`, { id: phase.id }));
          }
        }
      }
      if (issues.length === 0) {
        try {
          orderPhasesTopologically(phases);
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  const rawGates = data.quality_gates;
  if (!isRecord(rawGates)) {
    issues.push(t('Campo obrigatório "quality_gates" deve ser um objeto.'));
  } else {
    if (typeof rawGates.code_review !== 'boolean') {
      issues.push(t('Campo obrigatório "quality_gates.code_review" deve ser booleano.'));
    }
    if (
      rawGates.secops_check_command !== undefined &&
      typeof rawGates.secops_check_command !== 'string'
    ) {
      issues.push('"quality_gates.secops_check_command" deve ser uma string.');
    }
    if (
      typeof rawGates.max_retries !== 'number' ||
      !Number.isInteger(rawGates.max_retries) ||
      rawGates.max_retries < 1 ||
      rawGates.max_retries > 3
    ) {
      issues.push(
        t('"quality_gates.max_retries" deve ser um inteiro entre 1 e 3 (limite determinístico do Circuit Breaker).')
      );
    }
  }

  const rawDocs = data.documentation;
  if (!isRecord(rawDocs)) {
    issues.push(t('Campo obrigatório "documentation" deve ser um objeto.'));
  } else {
    if (!isStringArray(rawDocs.update_files)) {
      issues.push(t('Campo obrigatório "documentation.update_files" deve ser uma lista de strings.'));
    }
    if (typeof rawDocs.sync_back_to_plan !== 'boolean') {
      issues.push(t('Campo obrigatório "documentation.sync_back_to_plan" deve ser booleano.'));
    }
  }

  if (issues.length > 0) {
    throw new HandoffValidationError(issues);
  }

  const sliceObj = rawSlice as Record<string, unknown>;
  const contextSlice: HandoffContract['context_slice'] = {
    summary: sliceObj.summary as string,
    architectural_constraints: sliceObj.architectural_constraints as string[],
  };
  if (sliceObj.acceptance_criteria !== undefined) {
    contextSlice.acceptance_criteria = sliceObj.acceptance_criteria as AcceptanceCriterion[];
  }
  if (sliceObj.out_of_scope !== undefined) {
    contextSlice.out_of_scope = sliceObj.out_of_scope as string[];
  }

  const gatesObj = rawGates as Record<string, unknown>;
  const qualityGates: HandoffContract['quality_gates'] = {
    code_review: gatesObj.code_review as boolean,
    max_retries: gatesObj.max_retries as number,
  };
  if (isNonEmptyString(gatesObj.secops_check_command)) {
    qualityGates.secops_check_command = gatesObj.secops_check_command.trim();
  }

  const docsObj = rawDocs as Record<string, unknown>;
  return {
    version: (data.version as string).trim(),
    scope: scopeMode,
    story_id: (data.story_id as string).trim(),
    target_repo: isNonEmptyString(data.target_repo) ? data.target_repo.trim() : (targets[0]?.path ?? ''),
    ...(targets.length > 0 ? { targets } : {}),
    base_branch: (data.base_branch as string).trim(),
    feature_branch: (data.feature_branch as string).trim(),
    context_slice: contextSlice,
    phases,
    quality_gates: qualityGates,
    documentation: {
      update_files: (docsObj.update_files as string[]).map(normalizeRepoRelativePath),
      sync_back_to_plan: docsObj.sync_back_to_plan as boolean,
    },
  };
}

export function orderPhasesTopologically(phases: PhaseSpec[]): PhaseSpec[] {
  const byId = new Map<string, PhaseSpec>(phases.map((p) => [p.id, p]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: PhaseSpec[] = [];

  function visit(phaseId: string): void {
    if (visited.has(phaseId)) return;
    if (visiting.has(phaseId)) {
      throw new Error(t(`Ciclo de dependências detectado envolvendo a fase "{phaseId}".`, { phaseId: phaseId }));
    }
    visiting.add(phaseId);
    const phase = byId.get(phaseId);
    if (phase) {
      for (const dep of phase.depends_on ?? []) {
        visit(dep);
      }
      visiting.delete(phaseId);
      visited.add(phaseId);
      ordered.push(phase);
    }
  }

  for (const phase of phases) {
    visit(phase.id);
  }

  return ordered;
}
