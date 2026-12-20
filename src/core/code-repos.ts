import fs from 'node:fs';
import path from 'node:path';
import type { TrailspecConfig } from './types.js';

/**
 * The code repositories a planning repository drives (1:N). `code_repo` is the original single
 * link; `code_repos` is the list. Both are read, so older configs keep working.
 *
 * An entry may use a wildcard (`programas/*`). Then the folder in front of the wildcard
 * (`programas`) is the Execution Plane root: it owns the `.trailspec/`, and everything inside it
 * may be changed while a story runs. The folders that match are the projects inside that root.
 */

type CodeRepoConfig = Pick<TrailspecConfig, 'code_repo' | 'code_repos'>;

/**
 * Links between the two planes live in the versioned `.trailspec/config.yaml`, so they are written
 * relative to the repository that holds the config (`../meu-produto-plan`): the same link works on
 * every clone and machine. Absolute values written by older versions still resolve.
 */
export function linkTo(fromDir: string, target: string): string {
  const rel = path.relative(path.resolve(fromDir), path.resolve(target));
  // Another drive (Windows) has no relative form.
  if (path.isAbsolute(rel)) return path.resolve(target);
  return (rel === '' ? '.' : rel).split(path.sep).join('/');
}

/** Absolute path of a link stored in the config of `fromDir` (relative or absolute). */
export function resolveLink(fromDir: string, value: string): string {
  return path.resolve(fromDir, value);
}

/** The planning repository an Execution Plane points to, as an absolute path. */
export function planRepoOf(dir: string, config: { plan_repo?: string | undefined } | null | undefined): string | undefined {
  return config?.plan_repo ? resolveLink(dir, config.plan_repo) : undefined;
}

export function isWildcardEntry(entry: string): boolean {
  return /[*?]/.test(entry);
}

export function codeRepoList(config: CodeRepoConfig | null | undefined): string[] {
  const out: string[] = [];
  for (const entry of [...(config?.code_repos ?? []), ...(config?.code_repo ? [config.code_repo] : [])]) {
    if (typeof entry === 'string' && entry.trim() !== '' && !out.includes(entry)) out.push(entry);
  }
  return out;
}

const splitSegments = (p: string): string[] => p.replace(/\\/g, '/').split('/');

/** The folder in front of the first wildcard segment: the Execution Plane root of that entry. */
export function wildcardRoot(absEntry: string): string {
  const segments = splitSegments(absEntry);
  const firstGlob = segments.findIndex((segment) => isWildcardEntry(segment));
  if (firstGlob === -1) return path.resolve(absEntry);
  const head = segments.slice(0, firstGlob).join('/');
  return path.resolve(head === '' ? '/' : head);
}

function segmentRegExp(segment: string): RegExp {
  const source = segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

/** Folders matching a wildcard entry (`*` and `?` per segment; dot folders and node_modules are skipped). */
export function expandWildcardEntry(absEntry: string): string[] {
  const segments = splitSegments(path.resolve(absEntry));
  const root = wildcardRoot(absEntry);
  const rootSegments = splitSegments(root).filter((s) => s !== '').length;
  const rest = segments.filter((s) => s !== '').slice(rootSegments);
  let current = [root];
  for (const segment of rest) {
    const next: string[] = [];
    for (const dir of current) {
      if (!isWildcardEntry(segment)) {
        const candidate = path.join(dir, segment);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) next.push(candidate);
        continue;
      }
      const matcher = segmentRegExp(segment);
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        /* unreadable folder: no matches */
      }
      for (const name of names) {
        if (name.startsWith('.') || name === 'node_modules') continue;
        if (matcher.test(name)) next.push(path.join(dir, name));
      }
    }
    current = next;
  }
  return current.sort();
}

/** `docs/` holding only Trailspec's `arch-changelog.md` belongs to the root, not to a project. */
function isTrailspecDocsFolder(dir: string, root: string): boolean {
  if (path.dirname(dir) !== root || path.basename(dir) !== 'docs') return false;
  try {
    const names = fs.readdirSync(dir);
    return names.length === 1 && names[0] === 'arch-changelog.md';
  } catch {
    return false;
  }
}

export interface CodeRepoEntry {
  /** As written in the config (absolute, or relative to the planning repository). */
  entry: string;
  /** The repository, or the wildcard's root (the Execution Plane that owns `.trailspec/`). */
  root: string;
  wildcard: boolean;
  /** Wildcard entries: the project folders found today. */
  matches: string[];
}

export function codeRepoEntries(planRepo: string, config: CodeRepoConfig | null | undefined): CodeRepoEntry[] {
  return codeRepoList(config).map((entry) => {
    const abs = path.resolve(planRepo, entry);
    if (!isWildcardEntry(entry)) return { entry, root: abs, wildcard: false, matches: [] };
    const root = wildcardRoot(abs);
    return { entry, root, wildcard: true, matches: expandWildcardEntry(abs).filter((dir) => !isTrailspecDocsFolder(dir, root)) };
  });
}

/** The directories to protect/update: each repository, or the root of each wildcard entry. */
export function codeRepoPaths(planRepo: string, config: CodeRepoConfig | null | undefined): string[] {
  const out: string[] = [];
  for (const { root } of codeRepoEntries(planRepo, config)) {
    if (!out.includes(root)) out.push(root);
  }
  return out;
}
