import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepoRelativePath } from './handoff-validator.js';
import { t } from './i18n.js';

export interface WorkingTreeSnapshot {
  files: Map<string, string>;
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function tryGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = runGit(args, cwd);
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? execErr.message ?? '',
    };
  }
}

export function isGitRepository(repoDir: string): boolean {
  const res = tryGit(['rev-parse', '--is-inside-work-tree'], repoDir);
  return res.ok && res.stdout.trim() === 'true';
}

export function ensureGitRepository(repoDir: string): boolean {
  if (isGitRepository(repoDir)) {
    return false;
  }
  const initWithBranch = tryGit(['init', '-b', 'main'], repoDir);
  if (!initWithBranch.ok) {
    runGit(['init'], repoDir);
  }
  return true;
}

export function ensureFeatureBranch(
  repoDir: string,
  baseBranch: string,
  featureBranch: string
): void {
  if (!isGitRepository(repoDir)) {
    throw new Error(t(`target_repo não é um repositório Git válido: {repoDir}`, { repoDir: repoDir }));
  }

  const currentRes = tryGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir);
  if (currentRes.ok && currentRes.stdout.trim() === featureBranch) {
    return;
  }

  const featureExists = tryGit(['rev-parse', '--verify', featureBranch], repoDir);
  if (featureExists.ok) {
    runGit(['checkout', featureBranch], repoDir);
    return;
  }

  const baseExists = tryGit(['rev-parse', '--verify', baseBranch], repoDir);
  if (baseExists.ok) {
    runGit(['checkout', '-b', featureBranch, baseBranch], repoDir);
    return;
  }

  runGit(['checkout', '-b', featureBranch], repoDir);
}

function hashFileOrMissing(fullPath: string): string {
  if (!fs.existsSync(fullPath)) {
    return 'DELETED';
  }
  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) {
    return 'DIR';
  }
  const content = fs.readFileSync(fullPath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

function isIgnoredTrailspecPath(relPath: string): boolean {
  const normalized = normalizeRepoRelativePath(relPath);
  return normalized === '.trailspec' || normalized.startsWith('.trailspec/');
}

function parsePorcelainLine(line: string): string[] {
  if (line.length < 4) return [];
  const rawPath = line.slice(3).trim();
  if (rawPath.includes(' -> ')) {
    return rawPath
      .split(' -> ')
      .map((part) => unquoteGitPath(part.trim()))
      .filter((p) => p.length > 0);
  }
  const unquoted = unquoteGitPath(rawPath);
  return unquoted ? [unquoted] : [];
}

function unquoteGitPath(p: string): string {
  if (p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1);
  }
  return p;
}

export function captureWorkingTreeSnapshot(repoDir: string): WorkingTreeSnapshot {
  const files = new Map<string, string>();
  const statusOut = runGit(['status', '--porcelain', '--untracked-files=all'], repoDir);
  if (!statusOut) {
    return { files };
  }
  // Porcelain paths are relative to the git root. When `repoDir` is a folder inside a larger
  // repository (a project folder under a wildcard root), keep only its files, relative to it.
  const prefix = tryGit(['rev-parse', '--show-prefix'], repoDir).stdout.trim().replace(/\\/g, '/');

  for (const line of statusOut.split(/\r?\n/)) {
    for (const rel of parsePorcelainLine(line)) {
      let normalized = normalizeRepoRelativePath(rel);
      if (prefix) {
        if (!normalized.startsWith(prefix)) continue;
        normalized = normalized.slice(prefix.length);
      }
      if (!normalized || isIgnoredTrailspecPath(normalized)) continue;
      const fullPath = path.join(repoDir, normalized);
      files.set(normalized, hashFileOrMissing(fullPath));
    }
  }

  return { files };
}

export function diffWorkingTreeSnapshots(
  repoDir: string,
  before: WorkingTreeSnapshot
): string[] {
  const after = captureWorkingTreeSnapshot(repoDir);
  const changed = new Set<string>();

  for (const [file, hash] of after.files.entries()) {
    const prevHash = before.files.get(file);
    if (prevHash === undefined || prevHash !== hash) {
      changed.add(file);
    }
  }

  for (const file of before.files.keys()) {
    if (!after.files.has(file)) {
      changed.add(file);
    }
  }

  return Array.from(changed).sort();
}

export function matchesAllowedPattern(filePath: string, allowedPattern: string): boolean {
  const normalizedFile = normalizeRepoRelativePath(filePath);
  const normalizedPattern = normalizeRepoRelativePath(allowedPattern);
  if (normalizedFile === normalizedPattern) {
    return true;
  }
  if (normalizedPattern.endsWith('/**')) {
    const prefix = normalizedPattern.slice(0, -3);
    return normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalizedPattern.endsWith('/*')) {
    const prefix = normalizedPattern.slice(0, -2);
    if (!normalizedFile.startsWith(`${prefix}/`)) return false;
    const rest = normalizedFile.slice(prefix.length + 1);
    return !rest.includes('/');
  }
  return false;
}

/**
 * Scope check for a phase. `files` (strict): only `allowed_files` may change. `workspace`
 * (default): anything inside the repository may change, except the phase's `read_only_files`.
 */
export function verifyPhaseScopeFor(
  mode: 'workspace' | 'files' | undefined,
  changedFiles: string[],
  phase: { allowed_files: string[]; read_only_files?: string[] | undefined }
): { passed: boolean; violations: string[] } {
  if (mode === 'files') return verifyPhaseScope(changedFiles, phase.allowed_files);
  const readOnly = phase.read_only_files ?? [];
  const violations = changedFiles.filter(
    (file) => !isIgnoredTrailspecPath(file) && readOnly.some((pattern) => matchesAllowedPattern(file, pattern))
  );
  return { passed: violations.length === 0, violations };
}

export function verifyPhaseScope(
  changedFiles: string[],
  allowedFiles: string[]
): { passed: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const file of changedFiles) {
    if (isIgnoredTrailspecPath(file)) continue;
    const isAllowed = allowedFiles.some((pattern) => matchesAllowedPattern(file, pattern));
    if (!isAllowed) {
      violations.push(file);
    }
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}
