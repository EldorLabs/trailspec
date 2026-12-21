import { resolveLink } from '../core/code-repos.js';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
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
  type WorkingTreeSnapshot,
} from '../core/git-ops.js';
import { orderPhasesTopologically, parseAndValidateHandoff } from '../core/handoff-validator.js';
import { t } from '../core/i18n.js';
import { createInitialLedger, getLedgerPath, loadLedger, saveLedger, verifyLedgerEvidences } from '../core/ledger.js';
import { rebuildIndex } from '../core/memory-index.js';
import { registry } from '../core/extension-registry.js';
import { appendEvent } from '../core/events.js';
import { resolveStoryDir } from '../core/story-stage.js';
import { isMultiRepo, pendingCrossRepoDeps, pickTarget, repoResultFile, resolveTargetsAbsolute, sliceHandoff } from '../core/targets.js';
import { readTrailspecConfig } from '../core/template-installer.js';
import type { ExecutionLedger, HandoffContract, PhaseSpec } from '../core/types.js';
import {
  buildResultContract,
  cleanupEphemeralTrailspecFiles,
  ensureArchChangelogUpdated,
  ensureArchitectureMapUpdated,
  findControlPlaneRoot,
  resolveTargetRepoPath,
  writeCurrentTaskProjection,
} from './run.js';

/**
 * Interactive execution: the agent session the person already has open is the executor, and these
 * commands are its deterministic tools (no model is called here). Same ledger, scope check, gates
 * and circuit breaker as `trailspec run`, but one step at a time and visible in the conversation.
 *
 *   phase start [story]  -> opens the next pending phase and prints its brief
 *   phase check          -> scope check + acceptance commands + secops, updates the ledger
 *   phase finish         -> documentation, result.yaml and cleanup once every phase passed
 */

export interface PhaseOutcome {
  /** Text for the agent (and the person) to read. */
  text: string;
  /** 0 ok · 1 not done yet, fix and retry · 2 stop and ask the person (circuit breaker). */
  exitCode: 0 | 1 | 2;
}

interface Located {
  storyDir: string;
  planRepo: string;
  /** Single-repo view: for a multi-repo story, only the phases and branches of `targetName`. */
  handoff: HandoffContract;
  /** The handoff as written (all targets and phases). */
  full: HandoffContract;
  targetRepo: string;
}

const SNAPSHOT_FILE = 'phase-snapshot.json';

function snapshotPath(targetRepo: string): string {
  return path.join(targetRepo, '.trailspec', SNAPSHOT_FILE);
}

function saveSnapshot(targetRepo: string, phaseId: string, snapshot: WorkingTreeSnapshot): void {
  fs.mkdirSync(path.dirname(snapshotPath(targetRepo)), { recursive: true });
  fs.writeFileSync(snapshotPath(targetRepo), JSON.stringify({ phase_id: phaseId, files: [...snapshot.files] }), 'utf8');
}

function loadSnapshot(targetRepo: string, phaseId: string): WorkingTreeSnapshot | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(snapshotPath(targetRepo), 'utf8')) as { phase_id: string; files: [string, string][] };
    return data.phase_id === phaseId ? { files: new Map(data.files) } : undefined;
  } catch {
    return undefined;
  }
}

/** Walks up from `startDir` to the repository that holds `.trailspec/state.json`. */
function findStateRepo(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(getLedgerPath(current))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function locateFromLedger(ledger: ExecutionLedger): Located {
  const storyDir = ledger.story_path;
  const full = parseAndValidateHandoff(path.join(storyDir, 'handoff.yaml'));
  const target = isMultiRepo(full) ? full.targets!.find((tg) => tg.name === ledger.target_name) : undefined;
  const handoff = target ? sliceHandoff(full, target) : full;
  return { storyDir, planRepo: findControlPlaneRoot(storyDir), handoff, full, targetRepo: ledger.target_repo };
}

/** Nearest `.trailspec/config.yaml` from `start` upwards (a project folder inside a wildcard root has none of its own). */
export function nearestConfig(start: string): { dir: string; config: NonNullable<ReturnType<typeof readTrailspecConfig>> } | undefined {
  let current = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    const config = readTrailspecConfig(current);
    if (config) return { dir: current, config };
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/** Control Plane of `cwd`: the plan itself, or the one a code repository links to. */
export function planRepoFrom(cwd: string, explicit?: string): string | undefined {
  if (explicit) return path.resolve(cwd, explicit);
  const near = nearestConfig(cwd);
  const config = near?.config;
  if (config?.role === 'control-plane') return near!.dir;
  return config?.plan_repo ? resolveLink(near!.dir, config.plan_repo) : undefined;
}

/** A story folder from a path, a folder name or a short id (`001`), looked up from `cwd`. */
export function resolveStoryFromCwd(storyPath: string, cwd: string, planRepo?: string): string {
  const plan = planRepoFrom(cwd, planRepo);
  return resolveStoryDir(storyPath, plan ?? cwd, cwd);
}

export function locateFromStory(storyPath: string, cwd: string, repoName?: string): Located {
  const near = nearestConfig(cwd);
  const config = near?.config;
  const planCandidates = [config?.role === 'control-plane' ? near!.dir : config?.plan_repo ? resolveLink(near!.dir, config.plan_repo) : undefined, cwd].filter((p): p is string => Boolean(p));
  let storyDir: string | undefined;
  for (const plan of planCandidates) {
    try {
      storyDir = resolveStoryDir(storyPath, plan, cwd);
      break;
    } catch {
      /* try the next candidate */
    }
  }
  if (!storyDir) {
    throw new Error(t(`História não encontrada: {storyPath}. Rode a partir do repositório de código (com plan_repo no config) ou informe o caminho completo.`, { storyPath }));
  }
  const full = parseAndValidateHandoff(path.join(storyDir, 'handoff.yaml'));
  const planRepo = findControlPlaneRoot(storyDir);
  let handoff = full;
  let targetRepo: string;
  if (isMultiRepo(full)) {
    const target = pickTarget(full, { repoName, cwd, resolvePath: (raw) => resolveTargetRepoPath(storyDir!, planRepo, raw) });
    handoff = sliceHandoff(full, target);
    targetRepo = target.absPath;
    if (handoff.phases.length === 0) {
      throw new Error(t(`Nenhuma fase do handoff roda no repositório "{repo}".`, { repo: target.name }));
    }
  } else {
    targetRepo = resolveTargetRepoPath(storyDir, planRepo, full.target_repo);
  }
  if (!fs.existsSync(targetRepo) || !isGitRepository(targetRepo)) {
    throw new Error(t(`target_repo inválido ou não é repositório Git: {targetRepo}`, { targetRepo }));
  }
  return { storyDir, planRepo, handoff, full, targetRepo };
}

/** True when `phaseId` of another repository of this story is already approved in that repo's ledger. */
function passedInRepo(located: Located, repoName: string, phaseId: string): boolean {
  const target = resolveTargetsAbsolute(located.full, (raw) => resolveTargetRepoPath(located.storyDir, located.planRepo, raw)).find((tg) => tg.name === repoName);
  if (!target) return false;
  const other = loadLedger(target.absPath);
  return other?.story_id === located.full.story_id && other.phases.find((p) => p.id === phaseId)?.status === 'passed';
}

/** Once every repository of a multi-repo story has its result, `result.yaml` summarizes them all. */
function writeAggregateResult(storyDir: string, full: HandoffContract, completedAt: string | null): string | null {
  const names = (full.targets ?? []).map((tg) => tg.name);
  if (!names.every((name) => fs.existsSync(path.join(storyDir, repoResultFile(name))))) return null;
  const aggregate = {
    version: full.version,
    story_id: full.story_id,
    status: 'completed',
    completed_at: completedAt ?? new Date().toISOString(),
    summary: full.context_slice.summary.trim(),
    repos: names.map((name) => ({ name, result: repoResultFile(name) })),
  };
  const file = path.join(storyDir, 'result.yaml');
  fs.writeFileSync(file, yaml.dump(aggregate, { noRefs: true }), 'utf8');
  return file;
}

function orderedPhases(handoff: HandoffContract): PhaseSpec[] {
  return orderPhasesTopologically(handoff.phases);
}

function brief(handoff: HandoffContract, phase: PhaseSpec, attempt: number, total: number, index: number): string {
  const list = (items: string[]): string => (items.length > 0 ? items.map((f) => `  - ${f}`).join('\n') : `  ${t('(nenhum)')}`);
  return [
    t(`FASE {n}/{total}: {id} — {name}`, { n: index + 1, total, id: phase.id, name: phase.name }),
    t(`História: {story} · branch {branch} · papel: {role}`, { story: handoff.story_id, branch: handoff.feature_branch, role: phase.agent_role }),
    '',
    ...(handoff.scope === 'files'
      ? [t('Escopo ESTRITO. Arquivos que você PODE alterar (allowed_files):'), list(phase.allowed_files)]
      : [
          t('Escopo: todo o repositório desta história ({repo}). Nada fora dele pode ser alterado, e os arquivos somente leitura abaixo ficam intactos.', { repo: handoff.target_repo }),
          t('Arquivos esperados (foco, não é limite):'),
          list(phase.allowed_files),
        ]),
    t('Somente leitura:'),
    list(phase.read_only_files ?? []),
    '',
    t('Instruções:'),
    phase.instructions.trim(),
    '',
    t('Critérios de aceite (rodados por `trailspec phase check`):'),
    list(phase.acceptance_commands),
    '',
    attempt > 0
      ? t(`Tentativa {attempt}/{max}. Leia a falha anterior em .trailspec/last-error.log.`, { attempt: attempt + 1, max: handoff.quality_gates.max_retries + 1 })
      : t('Implemente só esta fase. Quando terminar, rode `trailspec phase check`.'),
  ].join('\n');
}

export interface PhaseStartOptions {
  storyPath?: string;
  cwd?: string;
  /** The person looked at a halted phase (e.g. fixed the handoff) and wants to try again. */
  continueHalted?: boolean;
  /** Multi-repo stories: which repository to work on (default: the one `cwd` is inside). */
  repo?: string;
}

/** Phase events go to the plan's log so the monitor sees every repository of a story. */
function emitPhase(located: Pick<Located, 'planRepo' | 'storyDir' | 'handoff' | 'targetRepo'>, id: string, status: 'running' | 'done' | 'failed', extra: { attempt?: number; max?: number; note?: string } = {}): void {
  appendEvent(located.planRepo, {
    story: path.basename(located.storyDir),
    target: id,
    status,
    repo: located.handoff.target_name ?? path.basename(located.targetRepo),
    ...extra,
  });
}

export function startPhase(options: PhaseStartOptions = {}): PhaseOutcome {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  let located: Located;
  let ledger: ExecutionLedger | null = null;

  const stateRepo = findStateRepo(cwd);
  const existing = stateRepo ? loadLedger(stateRepo) : null;
  if (options.storyPath) {
    located = locateFromStory(options.storyPath, cwd, options.repo);
  } else if (existing) {
    located = locateFromLedger(existing);
  } else {
    return { exitCode: 1, text: t('Informe a história: `trailspec phase start stories/NNN-nome`.') };
  }

  const { handoff, targetRepo, storyDir } = located;
  ledger = loadLedger(targetRepo);
  if (ledger && ledger.story_id !== handoff.story_id && ledger.status !== 'completed') {
    return {
      exitCode: 1,
      text: t(`Já existe uma execução em andamento da história {story}. Conclua com \`trailspec phase finish\` ou, se for abandoná-la, apague .trailspec/state.json.`, { story: ledger.story_id }),
    };
  }

  const phases = orderedPhases(handoff);

  // Multi-repo: the next phase may wait for a phase that runs in another repository. Checked before
  // anything is created here (branch, ledger), so waiting leaves no trace.
  if (isMultiRepo(located.full)) {
    const done = new Set(ledger && ledger.story_id === handoff.story_id ? ledger.phases.filter((p) => p.status === 'passed').map((p) => p.id) : []);
    const next = phases.find((p) => !done.has(p.id));
    const fullNext = next ? located.full.phases.find((p) => p.id === next.id) : undefined;
    const waiting = fullNext ? pendingCrossRepoDeps(located.full, fullNext, storyDir, (repo, id) => passedInRepo(located, repo, id)) : [];
    if (next && waiting.length > 0) {
      return {
        exitCode: 1,
        text: t(`A fase {id} espera por: {list}. Conclua isso primeiro (na sessão do outro repositório) e rode \`trailspec phase start\` de novo.`, {
          id: next.id,
          list: waiting.map((w) => `${w.phaseId} (${w.repo})`).join(', '),
        }),
      };
    }
  }

  const fresh = createInitialLedger(handoff, phases, storyDir, targetRepo);
  if (!ledger || ledger.story_id !== handoff.story_id) {
    ensureFeatureBranch(targetRepo, handoff.base_branch, handoff.feature_branch);
    ledger = fresh;
  } else {
    // Resuming: keep what already passed, pick up phases the handoff gained or lost since.
    ensureFeatureBranch(targetRepo, handoff.base_branch, handoff.feature_branch);
    ledger.phases = fresh.phases.map((fp) => ledger!.phases.find((p) => p.id === fp.id) ?? fp);
    ledger.status = 'running';
    ledger.halt_reason = null;
  }

  const index = phases.findIndex((p) => ledger!.phases.find((l) => l.id === p.id)?.status !== 'passed');
  if (index === -1) {
    saveLedger(targetRepo, ledger);
    return { exitCode: 0, text: t('Todas as fases foram aprovadas. Próximo passo: revisão (skill warden) e `trailspec phase finish --review APPROVED`.') };
  }
  const phase = phases[index]!;
  const state = ledger.phases.find((p) => p.id === phase.id)!;

  if (state.status === 'halted') {
    if (!options.continueHalted) {
      return {
        exitCode: 2,
        text: t(`A fase {id} foi parada pelo circuit breaker. NÃO continue sozinho: explique ao usuário o que falhou (veja .trailspec/last-error.log). Quando ele decidir como seguir (por exemplo, corrigir o handoff), rode \`trailspec phase start --continue\`.`, { id: phase.id }),
      };
    }
    state.status = 'pending';
    state.retries_used = 0;
    state.last_error_signature = null;
    state.consecutive_same_error_count = 0;
  }

  const resumed = state.status === 'in_progress' ? loadSnapshot(targetRepo, phase.id) : undefined;
  saveSnapshot(targetRepo, phase.id, resumed ?? captureWorkingTreeSnapshot(targetRepo));
  state.status = 'in_progress';
  saveLedger(targetRepo, ledger);
  writeCurrentTaskProjection(targetRepo, handoff, phase);
  emitPhase(located, phase.id, 'running', { attempt: state.retries_used + 1, max: handoff.quality_gates.max_retries + 1 });

  return { exitCode: 0, text: brief(handoff, phase, state.retries_used, phases.length, index) };
}

export async function checkPhase(options: { cwd?: string } = {}): Promise<PhaseOutcome> {
  const repo = findStateRepo(options.cwd ?? process.cwd());
  const ledger = repo ? loadLedger(repo) : null;
  if (!repo || !ledger) return { exitCode: 1, text: t('Nenhuma execução em andamento. Rode `trailspec phase start <história>` primeiro.') };
  const located = locateFromLedger(ledger);
  const { handoff, targetRepo } = located;
  const state = ledger.phases.find((p) => p.status === 'in_progress');
  const phase = handoff.phases.find((p) => p.id === state?.id);
  if (!state || !phase) return { exitCode: 1, text: t('Nenhuma fase aberta. Rode `trailspec phase start`.') };

  const before = loadSnapshot(targetRepo, phase.id) ?? { files: new Map<string, string>() };
  const changed = diffWorkingTreeSnapshots(targetRepo, before);
  const scope = verifyPhaseScopeFor(handoff.scope, changed, phase);
  state.files_changed = changed;
  state.scope_check = { passed: scope.passed, changed_files: changed, violations: scope.violations };
  saveLedger(targetRepo, ledger);
  if (!scope.passed) {
    return {
      exitCode: 1,
      text: [
        handoff.scope === 'files'
          ? t(`ESCOPO VIOLADO na fase {id}: arquivos alterados fora de allowed_files:`, { id: phase.id })
          : t(`ESCOPO VIOLADO na fase {id}: arquivos SOMENTE LEITURA foram alterados:`, { id: phase.id }),
        ...scope.violations.map((v) => `  - ${v}`),
        t('Desfaça essas alterações (ou, se forem realmente necessárias, avise o usuário: o handoff precisa mudar). Depois rode `trailspec phase check` de novo.'),
      ].join('\n'),
    };
  }

  const max = handoff.quality_gates.max_retries;
  return runGates(ledger, state, phase, handoff, targetRepo, max, located);
}

async function runGates(
  ledger: ExecutionLedger,
  state: ExecutionLedger['phases'][number],
  phase: PhaseSpec,
  handoff: HandoffContract,
  targetRepo: string,
  max: number,
  located: Located
): Promise<PhaseOutcome> {
  const gate = await runQualityGateCommands(phase.acceptance_commands, handoff.quality_gates.secops_check_command, targetRepo);
  if (gate.passed) {
    // Extra gates registered by extensions (`addGateCheck`) run after the built-in ones; the first failure counts as the gate failing.
    for (const check of registry.gateChecks()) {
      let result: { passed: boolean; output?: string | undefined };
      try {
        result = await check.run({ repo: targetRepo, phase, handoff });
      } catch (err) {
        result = { passed: false, output: `Gate check "${check.name}" crashed: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (!result.passed) {
        gate.passed = false;
        gate.failedCommand = check.name;
        gate.compactedError = (result.output ?? `Gate check "${check.name}" failed.`).split(/\r?\n/).slice(-40).join('\n');
        break;
      }
    }
  }
  state.acceptance_results = gate.acceptanceResults;
  state.secops_result = gate.secopsResult;

  if (gate.passed) {
    state.status = 'passed';
    fs.rmSync(snapshotPath(targetRepo), { force: true });
    saveLedger(targetRepo, ledger);
    emitPhase(located, phase.id, 'done', { attempt: state.retries_used + 1, max: max + 1 });
    const remaining = ledger.phases.filter((p) => p.status !== 'passed').length;
    return {
      exitCode: 0,
      text: [
        t(`FASE {id} APROVADA: escopo e critérios de aceite passaram.`, { id: phase.id }),
        ...gate.acceptanceResults.map((r) => `  ✓ ${r.command}`),
        remaining > 0
          ? t(`Faltam {n} fase(s). Rode \`trailspec phase start\` para a próxima.`, { n: remaining })
          : t('Todas as fases foram aprovadas. Próximo passo: revisão (skill warden) e `trailspec phase finish --review APPROVED`.'),
      ].join('\n'),
    };
  }

  const compacted = gate.compactedError ?? t('(erro desconhecido)');
  writeLastErrorLog(targetRepo, gate.failedCommand ?? 'quality_gate', compacted);
  const evaluation = evaluateCircuitBreakerFailure(state, compacted, max);
  state.last_error_signature = evaluation.signature;
  state.consecutive_same_error_count = evaluation.consecutiveSameErrorCount;

  const failureText = [
    t(`FALHOU: {command}`, { command: gate.failedCommand ?? 'quality_gate' }),
    compacted,
  ].join('\n');

  if (evaluation.action !== 'retry') {
    state.status = 'halted';
    ledger.status = 'escalated';
    ledger.halt_reason = evaluation.reason;
    saveLedger(targetRepo, ledger);
    emitPhase(located, phase.id, 'failed', { attempt: state.retries_used + 1, max: max + 1, note: evaluation.reason });
    return {
      exitCode: 2,
      text: [
        failureText,
        '',
        t(`PARE. {reason}`, { reason: evaluation.reason }),
        t('Não tente contornar nem alterar o handoff. Explique ao usuário o que falhou e peça a decisão dele. Para retomar depois: `trailspec phase start --continue`.'),
      ].join('\n'),
    };
  }

  state.retries_used += 1;
  saveLedger(targetRepo, ledger);
  emitPhase(located, phase.id, 'failed', { attempt: state.retries_used, max: max + 1, note: gate.failedCommand ?? 'quality_gate' });
  return {
    exitCode: 1,
    text: [
      failureText,
      '',
      t(`Tentativa {n}/{max}. Corrija e rode \`trailspec phase check\` de novo. Se a causa estiver fora do escopo da fase, pare e fale com o usuário.`, { n: state.retries_used, max }),
    ].join('\n'),
  };
}

export interface PhaseFinishOptions {
  cwd?: string;
  /** Verdict of the code review (skill warden, read-only) when the handoff requires one. */
  review?: string;
}

export function finishStory(options: PhaseFinishOptions = {}): PhaseOutcome {
  const repo = findStateRepo(options.cwd ?? process.cwd());
  const ledger = repo ? loadLedger(repo) : null;
  if (!repo || !ledger) return { exitCode: 1, text: t('Nenhuma execução em andamento. Rode `trailspec phase start <história>` primeiro.') };
  const { handoff, full, targetRepo, storyDir, planRepo } = locateFromLedger(ledger);

  const open = ledger.phases.filter((p) => p.status !== 'passed');
  if (open.length > 0) {
    return { exitCode: 1, text: t(`Ainda há fase(s) sem aprovação: {ids}. Conclua com \`trailspec phase start\` e \`trailspec phase check\`.`, { ids: open.map((p) => p.id).join(', ') }) };
  }

  if (handoff.quality_gates.code_review) {
    const verdict = (options.review ?? '').toUpperCase();
    if (verdict !== 'APPROVED' && verdict !== 'CHANGES_REQUESTED') {
      return {
        exitCode: 1,
        text: t('O handoff exige code review. Rode a skill warden (somente leitura) sobre o diff e informe o veredito: `trailspec phase finish --review APPROVED` ou `--review CHANGES_REQUESTED`.'),
      };
    }
    ledger.code_review = verdict;
    if (verdict === 'CHANGES_REQUESTED') {
      saveLedger(targetRepo, ledger);
      return { exitCode: 1, text: t('Review pediu mudanças. Corrija com o usuário, faça nova revisão e rode `trailspec phase finish --review APPROVED`.') };
    }
  }

  ledger.documentation_updated = ensureArchChangelogUpdated(targetRepo, handoff, ledger);
  ledger.completed_at = new Date().toISOString();
  let resultYamlPath: string | null = null;
  if (handoff.documentation.sync_back_to_plan) {
    ledger.architecture_map_updated = ensureArchitectureMapUpdated(planRepo, handoff, ledger);
    resultYamlPath = path.join(storyDir, handoff.target_name ? repoResultFile(handoff.target_name) : 'result.yaml');
    fs.writeFileSync(resultYamlPath, yaml.dump(buildResultContract(handoff, ledger), { noRefs: true }), 'utf8');
    ledger.result_yaml_written = true;
    if (handoff.target_name) resultYamlPath = writeAggregateResult(storyDir, full, ledger.completed_at) ?? resultYamlPath;
  }
  ledger.status = 'completed';
  saveLedger(targetRepo, ledger);

  const evidence = verifyLedgerEvidences(ledger, handoff);
  if (!evidence.valid) {
    return { exitCode: 1, text: t(`Evidências obrigatórias ausentes em state.json:\n- {missing}`, { missing: evidence.missing.join('\n- ') }) };
  }
  appendEvent(planRepo, { story: path.basename(storyDir), target: 'docs', status: 'done', repo: handoff.target_name ?? path.basename(targetRepo) });
  cleanupEphemeralTrailspecFiles(targetRepo);
  fs.rmSync(snapshotPath(targetRepo), { force: true });
  try {
    rebuildIndex(planRepo);
  } catch {
    /* the index is rebuilt on the next query */
  }
  return {
    exitCode: 0,
    text: [
      t(`História {story} concluída na branch {branch}.`, { story: handoff.story_id, branch: handoff.feature_branch }),
      resultYamlPath ? t(`result.yaml gravado em {path}.`, { path: resultYamlPath }) : '',
      t('Nada foi commitado nem enviado: o usuário decide commits, push e PR.'),
    ].filter(Boolean).join('\n'),
  };
}

export function phaseStatus(options: { cwd?: string } = {}): PhaseOutcome {
  const repo = findStateRepo(options.cwd ?? process.cwd());
  const ledger = repo ? loadLedger(repo) : null;
  if (!ledger) return { exitCode: 0, text: t('Nenhuma execução em andamento.') };
  const icon: Record<string, string> = { passed: '✓', in_progress: '▶', halted: '✗', failed: '✗', pending: '·' };
  return {
    exitCode: 0,
    text: [
      t(`História {story} · {status} · branch {branch}`, { story: ledger.story_id, status: ledger.status, branch: ledger.feature_branch }) +
        (ledger.target_name ? ` · repo ${ledger.target_name}` : ''),
      ...ledger.phases.map((p) => `  ${icon[p.status] ?? '·'} ${p.id} — ${p.name} [${p.status}${p.retries_used ? `, ${p.retries_used} tentativa(s)` : ''}]`),
      ledger.halt_reason ? t(`Parada: {reason}`, { reason: ledger.halt_reason }) : '',
    ].filter(Boolean).join('\n'),
  };
}
