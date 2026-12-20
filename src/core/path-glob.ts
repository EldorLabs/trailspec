import os from 'node:os';
import path from 'node:path';

/**
 * Tiny path-glob matcher shared by the guards (extra allowed paths) and the multi-repo
 * wildcards. Supports `*` (one path segment), `**` (any depth) and `?`; a pattern that names a
 * directory also covers everything inside it. Relative patterns are resolved against `root`.
 */

const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g;

/** Normalizes a path for matching: absolute, forward slashes, no trailing slash. */
export function normalizeForMatch(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/');
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

export function resolvePattern(pattern: string, root: string): string {
  let p = pattern.trim().replace(/\\/g, '/');
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1)).replace(/\\/g, '/');
  // Keep the glob characters intact: path.resolve only touches the separators and `..` segments.
  return normalizeForMatch(path.isAbsolute(p) ? p : path.resolve(root, p));
}

export function globToRegExp(pattern: string, root: string): RegExp {
  // A trailing `/**` means "this directory and everything below it", which the suffix below already covers.
  const abs = resolvePattern(pattern, root).replace(/\/\*\*$/, '');
  let source = '';
  for (let i = 0; i < abs.length; i++) {
    const ch = abs[i]!;
    if (ch === '*') {
      if (abs[i + 1] === '*') {
        source += '.*';
        i++;
        if (abs[i + 1] === '/') i++; // `**/` also matches zero directories
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(REGEX_SPECIALS, '\\$&');
    }
  }
  return new RegExp(`^${source}(?:/.*)?$`, process.platform === 'win32' ? 'i' : '');
}

/** True when `target` is covered by at least one pattern. Invalid patterns are ignored. */
export function matchesAnyPattern(target: string, root: string, patterns: readonly string[]): boolean {
  const normalized = normalizeForMatch(target);
  return patterns.some((pattern) => {
    try {
      return pattern.trim() !== '' && globToRegExp(pattern, root).test(normalized);
    } catch {
      return false;
    }
  });
}
