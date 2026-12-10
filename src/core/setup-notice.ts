import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { t } from './i18n.js';

/**
 * After `init` touches an existing code repository, tell the person which files Trailspec added
 * and how to commit only those. Without this the files sit uncommitted in a working tree that
 * other sessions may be using, and nobody remembers where they came from.
 */

export interface SetupResult {
  targetDir: string;
  fileActions: Record<string, string>;
  installedSkills: string[];
}

function git(dir: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trimEnd() };
}

const toPosix = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** Notice text, or undefined when there is nothing to commit or the repo is new/not a Git repo. */
export function executionPlaneNotice(result: SetupResult): string | undefined {
  const dir = result.targetDir;
  if (!git(dir, ['rev-parse', '--is-inside-work-tree']).ok) return undefined;
  if (!git(dir, ['rev-parse', '--verify', 'HEAD']).ok) return undefined; // brand-new repo: nothing to pollute

  const touched = new Set<string>();
  for (const [file, action] of Object.entries(result.fileActions)) {
    if (['created', 'appended', 'updated', 'written'].includes(action) && !file.endsWith('/')) touched.add(toPosix(file));
  }
  for (const skill of result.installedSkills) {
    touched.add(toPosix(path.isAbsolute(skill) ? path.relative(dir, skill) : skill));
  }

  const status = git(dir, ['status', '--porcelain', '--untracked-files=normal']);
  if (!status.ok) return undefined;
  const changed = status.out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => toPosix(line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop() ?? ''));

  const isOurs = (p: string): boolean =>
    touched.has(p) || [...touched].some((f) => f.startsWith(`${p}/`) || p.startsWith(`${f}/`));
  const ours = changed.filter(isOurs);
  const others = changed.filter((p) => !isOurs(p));
  if (ours.length === 0) return undefined;

  const branch = git(dir, ['branch', '--show-current']).out || t('(desconhecida)');
  const files = ours.join(' ');
  const lines = [
    t('O Trailspec adicionou arquivos a este repositório de código (ainda sem commit):'),
    ...ours.map((p) => `  - ${p}`),
    t('Branch atual: {branch}', { branch }),
  ];
  if (others.length === 0) {
    lines.push(
      t('Sugestão: commite numa branch própria, sem misturar com outro trabalho:'),
      '  git switch -c chore/trailspec-setup',
      `  git add ${files}`,
      '  git commit -m "chore: install Trailspec"'
    );
  } else {
    lines.push(
      t('Atenção: há {n} mudança(s) nesta pasta que não são do Trailspec (outro trabalho em andamento, ex.: {example}).', {
        n: others.length,
        example: others[0]!,
      }),
      t('Para não mexer nelas, commite só os arquivos acima e evite `git add -A` e trocar de branch:'),
      `  git add ${files}`,
      `  git commit -m "chore: install Trailspec" -- ${files}`
    );
  }
  return lines.join('\n');
}
