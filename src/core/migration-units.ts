import fs from 'node:fs';
import path from 'node:path';

/**
 * Phased migration model. Every legacy file belongs to exactly one unit and has a
 * deterministic destination inside the Trailspec tree, so nothing depends on the agent
 * "remembering" to preserve it.
 *
 *  - phase unit  -> stories/NNN-slug/legacy/<path inside the phase>
 *  - group unit  -> memory-bank/legacy/<original path>
 */

export interface UnitFile {
  /** Path relative to the plan repo (POSIX). */
  from: string;
  /** Destination relative to the plan repo (POSIX). */
  to: string;
  sizeBytes: number;
}

export interface MigrationUnit {
  id: string;
  kind: 'phase' | 'group';
  label: string;
  /** Phase units only. */
  phaseNumber?: number;
  phaseStatus?: 'executed' | 'pending';
  storyId?: string;
  storyDir?: string;
  /** Directory (or key) the unit originates from, for prompts and reports. */
  sourceRoot: string;
  files: UnitFile[];
  /** Subset of files an agent should read (text documents). */
  textFiles: string[];
}

const TEXT_EXT = /\.(md|txt|ya?ml)$/i;
const PHASE_NAME = /^fase-(\d+)/i;

export function slugify(value: string): string {
  return (
    value
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sem-nome'
  );
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function groupKey(relPosix: string): string {
  const parts = relPosix.split('/');
  if (parts.length === 1) return '(raiz)';
  if (
    parts.length >= 4 &&
    parts[0] === 'plan' &&
    (parts[1] === 'executed' || parts[1] === 'pending')
  ) {
    return `plan/${parts[1]}/${parts[2]}`;
  }
  if (parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

/**
 * Splits legacy files into phase units (plan/executed|pending/fase-N*) and group units
 * (everything else, grouped by directory). Deterministic and sorted.
 */
export function buildMigrationUnits(
  legacy: Array<{ relativePath: string; sizeBytes: number }>
): MigrationUnit[] {
  const phases = new Map<number, MigrationUnit>();
  const groups = new Map<string, MigrationUnit>();

  // Directory entries first, so a phase takes its slug from its real directory name
  // (not from a sibling file such as FASE-11-FINAL-STATUS.md).
  const ordered = [...legacy].sort(
    (a, b) => Number(b.relativePath.split('/').length > 3) - Number(a.relativePath.split('/').length > 3)
  );

  for (const entry of ordered) {
    const rel = entry.relativePath;
    const parts = rel.split('/');

    const phaseMatch =
      parts.length >= 3 &&
      parts[0] === 'plan' &&
      (parts[1] === 'executed' || parts[1] === 'pending') &&
      PHASE_NAME.exec(parts[2]!);

    if (phaseMatch) {
      const n = Number(phaseMatch[1]);
      const isDir = parts.length > 3;
      let unit = phases.get(n);
      if (!unit) {
        const baseName = parts[2]!.replace(/\.[^.]+$/, '');
        const slug = slugify(baseName.replace(PHASE_NAME, '').replace(/^[-_]+/, ''));
        const storyId = `${pad3(n)}-${slug === 'sem-nome' ? `fase-${n}` : slug}`;
        unit = {
          id: `fase-${n}`,
          kind: 'phase',
          label: `Fase ${n}`,
          phaseNumber: n,
          phaseStatus: parts[1] === 'pending' ? 'pending' : 'executed',
          storyId,
          storyDir: `stories/${storyId}`,
          sourceRoot: isDir ? `plan/${parts[1]}/${parts[2]}` : `plan/${parts[1]}`,
          files: [],
          textFiles: [],
        };
        phases.set(n, unit);
      }
      if (parts[1] === 'executed' && unit.phaseStatus === 'pending') unit.phaseStatus = 'executed';
      const inner = isDir ? parts.slice(3).join('/') : parts[2]!;
      unit.files.push({
        from: rel,
        to: `${unit.storyDir}/legacy/${inner}`,
        sizeBytes: entry.sizeBytes,
      });
      if (TEXT_EXT.test(rel)) unit.textFiles.push(rel);
      continue;
    }

    const key = groupKey(rel);
    let unit = groups.get(key);
    if (!unit) {
      unit = {
        id: `grupo:${key}`,
        kind: 'group',
        label: key,
        sourceRoot: key === '(raiz)' ? '.' : key,
        files: [],
        textFiles: [],
      };
      groups.set(key, unit);
    }
    unit.files.push({ from: rel, to: `memory-bank/legacy/${rel}`, sizeBytes: entry.sizeBytes });
    if (TEXT_EXT.test(rel)) unit.textFiles.push(rel);
  }

  const orderedPhases = [...phases.values()].sort(
    (a, b) => (a.phaseNumber ?? 0) - (b.phaseNumber ?? 0)
  );
  const orderedGroups = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
  return [...orderedPhases, ...orderedGroups];
}

/** Copies every file of the unit to its destination (idempotent: skips equal-size copies). */
export function copyUnitFiles(planRepo: string, unit: MigrationUnit): number {
  let copied = 0;
  for (const file of unit.files) {
    const src = path.join(planRepo, file.from);
    const dest = path.join(planRepo, file.to);
    if (fs.existsSync(dest) && fs.statSync(dest).size === file.sizeBytes) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied++;
  }
  return copied;
}

// ---------------------------------------------------------------------------
// Resumable state
// ---------------------------------------------------------------------------

export type UnitStatus = 'pending' | 'done' | 'failed';

export interface MigrationState {
  version: '1.0';
  startedAt: string;
  updatedAt: string;
  units: Record<
    string,
    {
      status: UnitStatus;
      files: number;
      error?: string;
      /** 'deterministic' = phase promoted without agent; 'copy' = preserved in legacy/ only. */
      mode?: 'deterministic' | 'copy';
    }
  >;
  consolidated: boolean;
  cleaned: boolean;
  backupZip?: string;
}

export function migrationStatePath(planRepo: string): string {
  return path.join(planRepo, '.trailspec', 'migration-state.json');
}

export function loadMigrationState(planRepo: string): MigrationState | null {
  const p = migrationStatePath(planRepo);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as MigrationState;
  } catch {
    return null;
  }
}

export function saveMigrationState(planRepo: string, state: MigrationState): void {
  state.updatedAt = new Date().toISOString();
  const p = migrationStatePath(planRepo);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(state, null, 2), 'utf8');
}

export function newMigrationState(): MigrationState {
  const now = new Date().toISOString();
  return { version: '1.0', startedAt: now, updatedAt: now, units: {}, consolidated: false, cleaned: false };
}

/** Next free numeric prefix >= min among `stories/` and ADR files. */
export function nextFreeNumber(dir: string, min: number): number {
  if (!fs.existsSync(dir)) return min;
  let max = min - 1;
  for (const name of fs.readdirSync(dir)) {
    const m = /^(\d+)-/.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}
