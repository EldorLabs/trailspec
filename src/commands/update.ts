import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { driversFor, listDrivers } from '../core/agent-drivers.js';
import { codeRepoPaths, resolveLink } from '../core/code-repos.js';
import { markGlyph } from '../core/brand.js';
import { t } from '../core/i18n.js';
import { listRegisteredRepos, registerRepo, unregisterRepo } from '../core/registry.js';
import {
  ensureControlPlaneBase,
  instructionFilesForTargets,
  readTrailspecConfig,
} from '../core/template-installer.js';
import { rebuildIndex } from '../core/memory-index.js';
import { runChecks } from './doctor.js';
import { executeInit } from './init.js';

export interface UpdateOptions {
  /** Repositories to update; default: the current directory. */
  dirs?: string[];
  /** Also update every repository this machine has registered. */
  all?: boolean;
  /** Look for Trailspec repositories under this folder (and register them). */
  scan?: string;
  /** Only report what would change. */
  dryRun?: boolean;
  cwd?: string;
  silent?: boolean;
}

export type UpdateOutcome = 'updated' | 'current' | 'skipped' | 'missing' | 'failed';

export interface RepoUpdate {
  dir: string;
  role?: 'control-plane' | 'execution-plane';
  outcome: UpdateOutcome;
  /** Files that changed (or, with --dry-run, problems that --fix/update would repair). */
  changes: string[];
  message?: string;
}

export interface UpdateResult {
  repos: RepoUpdate[];
  dryRun: boolean;
}

const SCAN_DEPTH = 3;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.dart_tool', '.gradle', 'Pods']);

export function scanForTrailspecRepos(root: string, depth = 0): string[] {
  const found: string[] = [];
  if (readTrailspecConfig(root)) found.push(root);
  if (depth >= SCAN_DEPTH) return found;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    found.push(...scanForTrailspecRepos(path.join(root, e.name), depth + 1));
  }
  return found;
}

/** Content hashes of everything an update may touch (config excluded: it is rewritten verbatim). */
function snapshot(dir: string): Map<string, string> {
  const config = readTrailspecConfig(dir);
  const files = new Map<string, string>();
  const hash = (file: string): string => createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  const walk = (rel: string): void => {
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isDirectory()) {
      for (const name of fs.readdirSync(abs)) walk(path.posix.join(rel.replace(/\\/g, '/'), name));
    } else {
      files.set(rel.replace(/\\/g, '/'), hash(abs));
    }
  };
  const targets = config?.targets ?? [];
  for (const driver of driversFor(targets, dir)) {
    walk(driver.skills.dir);
    walk(driver.commandsDir);
  }
  for (const tool of config?.custom_tools ?? []) walk(tool.skills_dir);
  const instructionFiles = new Set(instructionFilesForTargets(targets, dir));
  for (const tool of config?.custom_tools ?? []) instructionFiles.add(tool.instruction_file);
  // Hook files of every known CLI, so a change is reported even if the target was just added.
  const hookFiles = listDrivers(dir).flatMap((driver) => driver.ownedFiles);
  for (const f of [...instructionFiles, '.gitignore', ...hookFiles]) walk(f);
  return files;
}

function diff(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [file, h] of after) if (before.get(file) !== h) changed.push(file);
  for (const file of before.keys()) if (!after.has(file)) changed.push(file);
  return changed.sort();
}

function updateOne(dir: string, dryRun: boolean): RepoUpdate {
  if (!fs.existsSync(dir)) return { dir, outcome: 'missing', changes: [], message: t('pasta não encontrada') };
  const config = readTrailspecConfig(dir);
  if (!config) return { dir, outcome: 'skipped', changes: [], message: t('não é um repositório Trailspec (sem .trailspec/config.yaml)') };
  const role = config.role;

  if (dryRun) {
    const pending = runChecks(dir).filter((c) => c.fixable && c.level !== 'ok').map((c) => c.message);
    return { dir, role, outcome: pending.length > 0 ? 'updated' : 'current', changes: pending };
  }

  const before = snapshot(dir);
  const rawConfig = fs.readFileSync(path.join(dir, '.trailspec', 'config.yaml'), 'utf8');
  const base = {
    targets: config.targets ?? [],
    ...(config.custom_tools?.length ? { customTools: config.custom_tools } : {}),
    ...(config.default_adapter ? { adapter: config.default_adapter } : {}),
  };
  try {
    if (role === 'control-plane') {
      ensureControlPlaneBase(dir, { ...base, preserveExistingConfig: true, migrateLegacyGitignore: true });
      try {
        rebuildIndex(dir);
      } catch {
        /* the index is rebuilt on the next query */
      }
    } else {
      executeInit({ role: 'execution-plane', targetDir: dir, ...(config.plan_repo ? { planRepo: resolveLink(dir, config.plan_repo) } : {}), ...base });
      // init rewrites the config from its defaults; an update must keep the user's settings.
      fs.writeFileSync(path.join(dir, '.trailspec', 'config.yaml'), rawConfig, 'utf8');
    }
  } catch (err) {
    return { dir, role, outcome: 'failed', changes: [], message: err instanceof Error ? err.message : String(err) };
  }
  const changes = diff(before, snapshot(dir));
  return { dir, role, outcome: changes.length > 0 ? 'updated' : 'current', changes };
}

/** The Trailspec repository that contains `dir` (so it also works from a subfolder). */
function findRepoRoot(dir: string): string | undefined {
  let current = path.resolve(dir);
  for (let i = 0; i < 8; i++) {
    if (readTrailspecConfig(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/** Repositories to update: the given ones (or cwd), the registered ones with --all, and the linked plane of each. */
export function collectRepos(options: UpdateOptions): string[] {
  const cwd = options.cwd ?? process.cwd();
  const roots: string[] = [];
  if (options.scan) {
    const found = scanForTrailspecRepos(path.resolve(cwd, options.scan));
    found.forEach(registerRepo);
    roots.push(...found);
  }
  if (options.all) roots.push(...listRegisteredRepos());
  if (!options.scan && !options.all) roots.push(...(options.dirs?.length ? options.dirs.map((d) => path.resolve(cwd, d)) : [findRepoRoot(cwd) ?? cwd]));

  const out = new Set<string>();
  for (const root of roots) {
    out.add(path.resolve(root));
    const config = readTrailspecConfig(root);
    const linkedRepos = config?.role === 'control-plane' ? codeRepoPaths(root, config) : config?.plan_repo ? [resolveLink(root, config.plan_repo)] : [];
    for (const linked of linkedRepos) {
      if (fs.existsSync(linked) && readTrailspecConfig(linked)) out.add(path.resolve(linked));
    }
  }
  return [...out];
}

export function executeUpdate(options: UpdateOptions = {}): UpdateResult {
  const dryRun = Boolean(options.dryRun);
  const repos = collectRepos(options).map((dir) => {
    const result = updateOne(dir, dryRun);
    if (!dryRun) {
      if (result.outcome === 'missing') unregisterRepo(dir);
      else if (result.outcome !== 'skipped' && result.outcome !== 'failed') registerRepo(dir);
    }
    return result;
  });
  const result: UpdateResult = { repos, dryRun };
  if (!options.silent) render(result);
  return result;
}

function render(r: UpdateResult): void {
  clack.intro(`${markGlyph(0)}  Trailspec update${r.dryRun ? t(' (simulação)') : ''}`);
  if (r.repos.length === 0) clack.log.warn(t('Nenhum repositório encontrado. Rode dentro de um repositório Trailspec ou use --all / --scan <pasta>.'));
  for (const repo of r.repos) {
    const name = `${path.basename(repo.dir)}${repo.role ? ` (${repo.role})` : ''}`;
    if (repo.outcome === 'current') clack.log.success(t(`{name}: já atualizado.`, { name }));
    else if (repo.outcome === 'updated') {
      const head = r.dryRun ? t(`{name}: há o que atualizar:`, { name }) : t(`{name}: {count} arquivo(s) atualizado(s):`, { name, count: repo.changes.length });
      clack.log.info([head, ...repo.changes.slice(0, 12).map((c) => `  - ${c}`), ...(repo.changes.length > 12 ? [`  … (+${repo.changes.length - 12})`] : [])].join('\n'));
    } else if (repo.outcome === 'failed') clack.log.error(`${name}: ${repo.message ?? ''}`);
    else clack.log.warn(`${name}: ${repo.message ?? ''}`);
  }
  const changed = r.repos.filter((x) => x.outcome === 'updated').length;
  for (const repo of r.repos.filter((x) => x.role === 'execution-plane' && x.outcome !== 'skipped' && x.outcome !== 'missing' && x.outcome !== 'failed')) {
    clack.log.info(t(`{name}: o comando /trailspec-run existe só neste repositório de código. Abra uma sessão nova do agente aqui para ele aparecer.`, { name: path.basename(repo.dir) }));
  }
  clack.outro(
    r.dryRun
      ? t('Nada foi alterado. Rode sem --dry-run para atualizar.')
      : changed > 0
        ? t('Pronto. Revise com `git diff` em cada repositório e commite o que quiser manter.')
        : t('Tudo já estava atualizado.')
  );
}
