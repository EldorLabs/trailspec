import fs from 'node:fs';
import path from 'node:path';
import { rebuildIndex, resolveControlPlaneRepo } from '../core/memory-index.js';
import { t } from '../core/i18n.js';

/**
 * ADR lifecycle (proposed → accepted | deprecated). Normally driven by the `navigator` skill
 * after the user confirms in conversation; typing it by hand is possible but rare.
 */

export type AdrStatus = 'proposed' | 'accepted' | 'deprecated' | 'superseded';

export interface AdrInfo {
  number: string;
  file: string;
  title: string;
  status: string;
  summary: string;
}

export interface AdrOptions {
  planRepo?: string | undefined;
  cwd?: string | undefined;
  noIndex?: boolean | undefined;
}

function decisionsDir(planRepo: string): string {
  return path.join(planRepo, 'memory-bank', 'decisions');
}

function readFrontmatterField(text: string, field: string): string {
  const match = new RegExp(`^${field}:[ ]*(.*)$`, 'm').exec(frontmatterOf(text));
  if (!match) return '';
  return (match[1] ?? '').replace(/[ ]+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
}

function frontmatterOf(text: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return m?.[1] ?? '';
}

export function listAdrs(options: AdrOptions & { status?: string | undefined } = {}): AdrInfo[] {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const dir = decisionsDir(planRepo);
  if (!fs.existsSync(dir)) return [];
  const out: AdrInfo[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const m = /^(\d+)-.*[.]md$/.exec(name);
    if (!m) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const status = readFrontmatterField(text, 'status') || 'proposed';
    if (options.status && status !== options.status) continue;
    out.push({
      number: m[1] ?? '',
      file: `memory-bank/decisions/${name}`,
      title: readFrontmatterField(text, 'title') || name,
      status,
      summary: readFrontmatterField(text, 'summary'),
    });
  }
  return out;
}

/** Number of ADRs awaiting review, cheap enough for the per-prompt hook. */
export function countProposedAdrs(planRepo: string): number {
  try {
    return listAdrs({ planRepo, status: 'proposed' }).length;
  } catch {
    return 0;
  }
}

function findAdr(planRepo: string, ref: string): AdrInfo {
  const all = listAdrs({ planRepo });
  const wanted = ref.trim().replace(/^adr-/i, '');
  const byNumber = /^\d+$/.test(wanted) ? all.filter((a) => Number(a.number) === Number(wanted)) : [];
  const matches = byNumber.length > 0 ? byNumber : all.filter((a) => path.basename(a.file).includes(wanted.toLowerCase()));
  if (matches.length === 0) throw new Error(t(`ADR não encontrado: {ref}`, { ref: ref }));
  if (matches.length > 1) {
    throw new Error(t(`Referência ambígua "{ref}": {matches}. Use o número.`, { ref: ref, matches: matches.map((a) => a.number).join(', ') }));
  }
  return matches[0]!;
}

export function setAdrStatus(ref: string, status: AdrStatus, options: AdrOptions = {}): AdrInfo & { previous: string } {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const adr = findAdr(planRepo, ref);
  const absPath = path.join(planRepo, adr.file);
  const text = fs.readFileSync(absPath, 'utf8');
  if (!/^---\r?\n[\s\S]*?\r?\n---/.test(text) || !/^status:.*$/m.test(frontmatterOf(text))) {
    throw new Error(t(`{file} não tem frontmatter com "status:"; edite manualmente.`, { file: adr.file }));
  }
  const fmEnd = text.indexOf('\n---', 3);
  const head = text.slice(0, fmEnd).replace(/^status:.*$/m, `status: ${status}`);
  fs.writeFileSync(absPath, head + text.slice(fmEnd), 'utf8');
  if (!options.noIndex) rebuildIndex(planRepo);
  return { ...adr, previous: adr.status, status };
}
