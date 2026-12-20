import fs from 'node:fs';
import path from 'node:path';
import { codeRepoEntries, codeRepoList, isWildcardEntry, linkTo, wildcardRoot } from '../core/code-repos.js';
import { t } from '../core/i18n.js';
import { registerRepo } from '../core/registry.js';
import { readTrailspecConfig, writeTrailspecConfig } from '../core/template-installer.js';
import type { TrailspecConfig } from '../core/types.js';
import { executeInit } from './init.js';

export type ReposAction = 'add' | 'remove' | 'list';

export interface ReposOptions {
  action: ReposAction;
  paths?: string[];
  cwd?: string;
}

export interface ReposResult {
  planRepo: string;
  repos: string[];
  changed: string[];
  /** Repositories that had no Trailspec config and were set up as Execution Plane. */
  initialized: string[];
  /** Wildcard entries and the project folders each one matches today. */
  wildcards: Array<{ entry: string; root: string; matches: string[] }>;
}

function findPlanRepo(start: string): string | undefined {
  let current = path.resolve(start);
  for (;;) {
    if (readTrailspecConfig(current)?.role === 'control-plane') return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** `trailspec repos add|remove|list`: the code repositories one planning repository drives (1:N). */
export function executeRepos(options: ReposOptions): ReposResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const planRepo = findPlanRepo(cwd);
  if (!planRepo) throw new Error(t('Rode a partir do repositório de planejamento (Control Plane).'));
  const config = readTrailspecConfig(planRepo) as TrailspecConfig;
  // A wildcard keeps its `*`: path.resolve only normalizes the separators.
  const requested = (options.paths ?? []).map((p) => path.resolve(cwd, p));
  if (options.action !== 'list' && requested.length === 0) throw new Error(t('Informe pelo menos um repositório de código.'));

  let repos = codeRepoList(config).map((r) => path.resolve(planRepo, r));
  const changed: string[] = [];
  const initialized: string[] = [];

  if (options.action === 'add') {
    for (const entry of requested) {
      // `programas/*`: the folder in front of the wildcard is the Execution Plane, not each match.
      const dir = isWildcardEntry(entry) ? wildcardRoot(entry) : entry;
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error(t(`Repositório de código não encontrado: {dir}`, { dir }));
      }
      if (repos.includes(entry)) continue;
      repos.push(entry);
      changed.push(entry);
      if (!readTrailspecConfig(dir)) {
        executeInit({
          role: 'execution-plane',
          targetDir: dir,
          planRepo,
          ...(config.targets ? { targets: config.targets } : {}),
          ...(config.default_adapter ? { adapter: config.default_adapter } : {}),
        });
        initialized.push(entry);
      }
      registerRepo(dir);
    }
  } else if (options.action === 'remove') {
    for (const dir of requested) {
      if (repos.includes(dir)) changed.push(dir);
    }
    repos = repos.filter((r) => !requested.includes(r));
  }

  if (options.action !== 'list' && changed.length > 0) {
    const next: TrailspecConfig = { ...config };
    delete next.code_repo;
    delete next.code_repos;
    // The first repository stays in `code_repo` so older Trailspec versions still see a link.
    // Links are stored relative to the plan (`../api`, `../services/*`), so they survive other clones.
    const stored = repos.map((r) => linkTo(planRepo, r));
    if (stored[0]) next.code_repo = stored[0];
    if (stored.length > 1) next.code_repos = stored;
    writeTrailspecConfig(planRepo, next);
  }
  const wildcards = codeRepoEntries(planRepo, { code_repos: repos })
    .filter((e) => e.wildcard)
    .map((e) => ({ entry: e.entry, root: e.root, matches: e.matches }));
  return { planRepo, repos, changed, initialized, wildcards };
}
