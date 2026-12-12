import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Per-user list of the Trailspec repositories this machine has used, so `trailspec update --all`
 * can refresh every one of them. Lives outside any project (`~/.trailspec/repos.json`);
 * `TRAILSPEC_HOME` overrides the folder (tests, portable setups). Best effort: a failure here
 * never breaks the command that triggered it.
 */

function registryPath(): string {
  const home = process.env.TRAILSPEC_HOME || path.join(os.homedir(), '.trailspec');
  return path.join(home, 'repos.json');
}

function normalize(dir: string): string {
  return path.resolve(dir);
}

export function listRegisteredRepos(): string[] {
  try {
    const data = JSON.parse(fs.readFileSync(registryPath(), 'utf8')) as { repos?: unknown };
    return Array.isArray(data.repos) ? data.repos.filter((r): r is string => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

function write(repos: string[]): void {
  const file = registryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ repos }, null, 2), 'utf8');
}

export function registerRepo(dir: string): void {
  try {
    const repo = normalize(dir);
    const repos = listRegisteredRepos();
    if (!repos.includes(repo)) write([...repos, repo]);
  } catch {
    /* best effort */
  }
}

export function unregisterRepo(dir: string): void {
  try {
    const repo = normalize(dir);
    write(listRegisteredRepos().filter((r) => r !== repo));
  } catch {
    /* best effort */
  }
}
