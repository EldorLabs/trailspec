import fs from 'node:fs';
import path from 'node:path';
import { codeRepoList } from '../core/code-repos.js';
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
  const requested = (options.paths ?? []).map((p) => path.resolve(cwd, p));
  if (options.action !== 'list' && requested.length === 0) throw new Error(t('Informe pelo menos um repositório de código.'));

  let repos = codeRepoList(config).map((r) => path.resolve(planRepo, r));
  const changed: string[] = [];
  const initialized: string[] = [];

  if (options.action === 'add') {
    for (const dir of requested) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error(t(`Repositório de código não encontrado: {dir}`, { dir }));
      }
      if (repos.includes(dir)) continue;
      repos.push(dir);
      changed.push(dir);
      if (!readTrailspecConfig(dir)) {
        executeInit({
          role: 'execution-plane',
          targetDir: dir,
          planRepo,
          ...(config.targets ? { targets: config.targets } : {}),
          ...(config.default_adapter ? { adapter: config.default_adapter } : {}),
        });
        initialized.push(dir);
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
    if (repos[0]) next.code_repo = repos[0];
    if (repos.length > 1) next.code_repos = repos;
    writeTrailspecConfig(planRepo, next);
  }
  return { planRepo, repos, changed, initialized };
}
