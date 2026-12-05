import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { DECISION_HEADING, DECISION_PATH } from './migration-promote.js';

/**
 * Stage 1 of `trailspec migrate-plan` (deterministic, no agent): scans the Control Plane and
 * writes `.trailspec/migration-manifest.yaml` — a lean map of the relevant documents (headings
 * + opening lines) with assets/binaries/bulk data only aggregated by directory.
 */

export interface ManifestInputFile {
  relativePath: string;
  sizeBytes: number;
}

export interface ManifestPhaseInfo {
  id: string;
  status: 'executed' | 'pending';
  /** True when the phase was already materialized deterministically (SPEC/PROGRESS promoted). */
  promoted: boolean;
  story_id: string;
}

export interface ManifestDocument {
  path: string;
  bytes: number;
  phase?: string;
  decision_candidate?: true;
  headings?: string[];
  lead?: string;
}

export interface MigrationManifest {
  version: '1.0';
  generated_at: string;
  control_plane: string;
  summary: {
    documents: number;
    assets: number;
    asset_bytes: number;
    detail_level: number;
  };
  phases: ManifestPhaseInfo[];
  documents: ManifestDocument[];
  assets_by_directory: Array<{ dir: string; files: number; bytes: number; extensions: Record<string, number> }>;
}

const DOC_EXT = /\.(md|txt|ya?ml)$/i;
/** yaml/txt above this size is bulk data, not documentation. */
const MAX_DOC_BYTES = 400_000;
const READ_LIMIT = 64 * 1024;
const DEFAULT_BUDGET_CHARS = 180_000;

const DETAIL_LEVELS = [
  { headings: 12, lines: 3, chars: 240 },
  { headings: 6, lines: 2, chars: 160 },
  { headings: 3, lines: 1, chars: 120 },
  { headings: 0, lines: 1, chars: 80 },
];

export function isDocumentFile(relPosix: string, sizeBytes: number): boolean {
  return DOC_EXT.test(relPosix) && sizeBytes <= MAX_DOC_BYTES;
}

function readHead(absPath: string): string {
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(READ_LIMIT);
    const read = fs.readSync(fd, buf, 0, READ_LIMIT, 0);
    return buf.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

interface RawDoc {
  headings: string[];
  leadLines: string[];
}

function scanDocument(relPosix: string, raw: string): RawDoc {
  const isMd = /\.md$/i.test(relPosix);
  let text = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const headings: string[] = [];
  const leadLines: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !t) continue;
    if (isMd && /^#{1,3}\s+\S/.test(t)) {
      headings.push(t);
      continue;
    }
    if (t === '---' || t.startsWith('|') || t.startsWith('<!--')) continue;
    leadLines.push(t.replace(/^[>*\-\s]+/, ''));
  }
  text = '';
  return { headings, leadLines };
}

function assetGroupKey(relPosix: string): string {
  const dir = path.posix.dirname(relPosix);
  if (dir === '.') return '(raiz)';
  return dir.split('/').slice(0, 3).join('/');
}

export function buildMigrationManifest(
  planRepo: string,
  legacy: ManifestInputFile[],
  phases: ManifestPhaseInfo[] = [],
  phaseByPath: Map<string, string> = new Map(),
  budgetChars = DEFAULT_BUDGET_CHARS
): { manifest: MigrationManifest; manifestPath: string; yamlChars: number } {
  const docs: Array<{ file: ManifestInputFile; scan: RawDoc }> = [];
  const assets = new Map<string, { files: number; bytes: number; extensions: Record<string, number> }>();
  let assetCount = 0;
  let assetBytes = 0;

  for (const file of legacy) {
    if (isDocumentFile(file.relativePath, file.sizeBytes)) {
      const raw = readHead(path.join(planRepo, file.relativePath));
      docs.push({ file, scan: scanDocument(file.relativePath, raw) });
    } else {
      const key = assetGroupKey(file.relativePath);
      const group = assets.get(key) ?? { files: 0, bytes: 0, extensions: {} };
      const ext = path.posix.extname(file.relativePath).slice(1).toLowerCase() || '(sem ext)';
      group.files++;
      group.bytes += file.sizeBytes;
      group.extensions[ext] = (group.extensions[ext] ?? 0) + 1;
      assets.set(key, group);
      assetCount++;
      assetBytes += file.sizeBytes;
    }
  }

  const render = (levelIdx: number): MigrationManifest => {
    const level = DETAIL_LEVELS[levelIdx]!;
    const documents: ManifestDocument[] = docs.map(({ file, scan }) => {
      const candidate =
        DECISION_PATH.test(file.relativePath) || scan.headings.some((h) => DECISION_HEADING.test(h));
      const lead = scan.leadLines
        .slice(0, level.lines)
        .join(' ')
        .replace(/\s+/g, ' ')
        .slice(0, level.chars);
      const phase = phaseByPath.get(file.relativePath);
      return {
        path: file.relativePath,
        bytes: file.sizeBytes,
        ...(phase ? { phase } : {}),
        ...(candidate ? { decision_candidate: true as const } : {}),
        ...(level.headings > 0 && scan.headings.length > 0
          ? { headings: scan.headings.slice(0, level.headings) }
          : {}),
        ...(lead ? { lead } : {}),
      };
    });
    return {
      version: '1.0',
      generated_at: new Date().toISOString(),
      control_plane: path.basename(planRepo),
      summary: { documents: docs.length, assets: assetCount, asset_bytes: assetBytes, detail_level: levelIdx },
      phases,
      documents,
      assets_by_directory: [...assets.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([dir, g]) => ({ dir, ...g })),
    };
  };

  let levelIdx = 0;
  let manifest = render(levelIdx);
  let dumped = yaml.dump(manifest, { noRefs: true, lineWidth: 160 });
  while (dumped.length > budgetChars && levelIdx < DETAIL_LEVELS.length - 1) {
    levelIdx++;
    manifest = render(levelIdx);
    dumped = yaml.dump(manifest, { noRefs: true, lineWidth: 160 });
  }

  const manifestPath = path.join(planRepo, '.trailspec', 'migration-manifest.yaml');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, dumped, 'utf8');
  return { manifest, manifestPath, yamlChars: dumped.length };
}
