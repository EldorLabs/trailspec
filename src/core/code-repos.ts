import path from 'node:path';
import type { TrailspecConfig } from './types.js';

/**
 * The code repositories a planning repository drives (1:N). `code_repo` is the original single
 * link; `code_repos` is the list. Both are read, so older configs keep working.
 */
export function codeRepoList(config: Pick<TrailspecConfig, 'code_repo' | 'code_repos'> | null | undefined): string[] {
  const out: string[] = [];
  for (const entry of [...(config?.code_repos ?? []), ...(config?.code_repo ? [config.code_repo] : [])]) {
    if (typeof entry === 'string' && entry.trim() !== '' && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/** Same list as absolute paths (relative entries resolve against the planning repository). */
export function codeRepoPaths(planRepo: string, config: Pick<TrailspecConfig, 'code_repo' | 'code_repos'> | null | undefined): string[] {
  const out: string[] = [];
  for (const entry of codeRepoList(config)) {
    const abs = path.resolve(planRepo, entry);
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}
