import fs from 'node:fs';
import path from 'node:path';
import { t } from './i18n.js';
import { isInside } from './guard.js';
import type { HandoffContract, PhaseSpec, TargetSpec } from './types.js';

/**
 * Multi-repo stories (1:N). A handoff may list several `targets`; each phase says which one it
 * runs in (`repo`). Everything that executes work (ledger, scope, gates, branches) keeps working
 * on ONE repository, so a multi-repo handoff is cut into one single-repo "slice" per target.
 */

export function isMultiRepo(handoff: HandoffContract): boolean {
  return (handoff.targets?.length ?? 0) > 0;
}

export interface ResolveTargetOptions {
  /** Explicit `--repo <name>`. */
  repoName?: string | undefined;
  /** Where the command runs: a code session inside one target picks it. */
  cwd?: string | undefined;
  /** Turns the `path` written in the handoff into an absolute path. */
  resolvePath: (raw: string) => string;
}

export function resolveTargetsAbsolute(handoff: HandoffContract, resolvePath: (raw: string) => string): Array<TargetSpec & { absPath: string }> {
  return (handoff.targets ?? []).map((target) => ({ ...target, absPath: resolvePath(target.path) }));
}

/** Chooses which target a command works on; throws a helpful error when it cannot tell. */
export function pickTarget(handoff: HandoffContract, options: ResolveTargetOptions): TargetSpec & { absPath: string } {
  const all = resolveTargetsAbsolute(handoff, options.resolvePath);
  const names = all.map((target) => target.name).join(', ');
  if (options.repoName) {
    const found = all.find((target) => target.name === options.repoName);
    if (!found) throw new Error(t(`Repositório "{repo}" não existe nesta história. Disponíveis: {names}.`, { repo: options.repoName, names }));
    return found;
  }
  if (options.cwd) {
    const cwd = path.resolve(options.cwd);
    // The deepest match wins when one target lives inside another.
    const inside = all.filter((target) => isInside(cwd, target.absPath)).sort((a, b) => b.absPath.length - a.absPath.length);
    if (inside[0]) return inside[0];
  }
  if (all.length === 1) return all[0]!;
  throw new Error(t(`Esta história altera mais de um repositório ({names}). Rode a partir do repositório de código desejado ou informe --repo <nome>.`, { names }));
}

/** The single-repo view of a multi-repo handoff: only this target's phases, its branches and path. */
export function sliceHandoff(handoff: HandoffContract, target: TargetSpec): HandoffContract {
  const mine = handoff.phases.filter((phase) => (phase.repo ?? handoff.targets?.[0]?.name) === target.name);
  const ids = new Set(mine.map((phase) => phase.id));
  const phases: PhaseSpec[] = mine.map((phase) => {
    // Dependencies on other repositories are enforced by `phase start`, not by the local ordering.
    const { depends_on, ...rest } = phase;
    const local = (depends_on ?? []).filter((dep) => ids.has(dep));
    return { ...rest, ...(local.length > 0 ? { depends_on: local } : {}) };
  });
  const { targets: _targets, ...base } = handoff;
  void _targets;
  return {
    ...base,
    target_repo: target.path,
    base_branch: target.base_branch ?? handoff.base_branch,
    feature_branch: target.feature_branch ?? handoff.feature_branch,
    target_name: target.name,
    phases,
  };
}

export function repoResultFile(name: string): string {
  return `result.${name}.yaml`;
}

/**
 * Cross-repo ordering: the phases of OTHER repositories that this phase depends on and that are
 * not done yet. A phase counts as done when its repo's ledger shows it passed, or when that repo
 * already finished the story (its per-repo result file exists).
 */
export function pendingCrossRepoDeps(
  full: HandoffContract,
  phase: PhaseSpec,
  storyDir: string,
  isPassedInRepo: (repoName: string, phaseId: string) => boolean
): Array<{ phaseId: string; repo: string }> {
  const pending: Array<{ phaseId: string; repo: string }> = [];
  for (const depId of phase.depends_on ?? []) {
    const dep = full.phases.find((p) => p.id === depId);
    const depRepo = dep?.repo;
    if (!dep || !depRepo || depRepo === phase.repo) continue;
    if (fs.existsSync(path.join(storyDir, repoResultFile(depRepo)))) continue;
    if (!isPassedInRepo(depRepo, depId)) pending.push({ phaseId: depId, repo: depRepo });
  }
  return pending;
}
