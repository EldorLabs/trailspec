import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { businessSpecName, resolveContentLang, technicalSpecName } from './content-lang.js';
import type { MigrationUnit } from './migration-units.js';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function stripFrontmatter(raw: string): { body: string; data: Record<string, unknown> | null } {
  const m = FRONTMATTER.exec(raw);
  if (!m?.[1]) return { body: raw, data: null };
  try {
    const loaded = yaml.load(m[1], { schema: yaml.JSON_SCHEMA });
    const data =
      loaded && typeof loaded === 'object' && !Array.isArray(loaded)
        ? (loaded as Record<string, unknown>)
        : null;
    return { body: raw.slice(m[0].length), data };
  } catch {
    return { body: raw.slice(m[0].length), data: null };
  }
}

function withFrontmatter(data: Record<string, unknown>, body: string): string {
  return `---\n${yaml.dump(data, { noRefs: true, lineWidth: 120 }).trimEnd()}\n---\n\n${body.trim()}\n`;
}

function firstHeading(body: string): string | null {
  const m = /^\s*#{1,3}\s+(.+?)\s*$/m.exec(body);
  return m?.[1]?.trim() ?? null;
}

function firstParagraph(body: string, max = 300): string {
  const lines: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) {
      if (lines.length) break;
      continue;
    }
    if (t.startsWith('#') || t.startsWith('```') || t === '---' || t.startsWith('|')) {
      if (lines.length) break;
      continue;
    }
    lines.push(t.replace(/^[>*\-\s]+/, ''));
  }
  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length <= max ? joined : `${joined.slice(0, max - 3).trimEnd()}...`;
}

/** Extracts the sections whose heading matches `headingRe`, up to the next heading of same/higher level. */
export function extractSections(body: string, headingRe: RegExp): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let level = 0;
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const lvl = h[1]!.length;
      if (level && lvl <= level) level = 0;
      if (!level && headingRe.test(h[2]!)) {
        level = lvl;
        out.push(line);
        continue;
      }
    }
    if (level) out.push(line);
  }
  return out.join('\n').trim();
}

export interface PhaseSources {
  spec?: string;
  progress: string[];
}

export function findPhaseSources(unit: MigrationUnit): PhaseSources {
  const specs = unit.textFiles
    .filter((f) => /^SPEC.*\.md$/i.test(path.posix.basename(f)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
  const progress = unit.textFiles.filter((f) => /AGENT_PROGRESS.*\.md$/i.test(path.posix.basename(f)));
  return { ...(specs[0] ? { spec: specs[0] } : {}), progress };
}

/**
 * Deterministic promotion (no agent): executed phases that already follow the Spec standard
 * (SPEC_FASE_N.md / AGENT_PROGRESS_N.md) become spec-negocio.md / spec-tecnica.md / progress.md /
 * result.yaml verbatim, with Trailspec frontmatter. Returns false when the phase has no SPEC.
 */
export function promotePhase(planRepo: string, unit: MigrationUnit): boolean {
  if (unit.kind !== 'phase' || unit.phaseStatus !== 'executed' || !unit.storyDir) return false;
  const sources = findPhaseSources(unit);
  if (!sources.spec) return false;

  const storyDir = path.join(planRepo, unit.storyDir);
  fs.mkdirSync(storyDir, { recursive: true });

  const specRaw = fs.readFileSync(path.join(planRepo, sources.spec), 'utf8');
  const { body: specBody, data: originalFm } = stripFrontmatter(specRaw);
  const title = firstHeading(specBody) ?? `Fase ${unit.phaseNumber}`;
  const summary = firstParagraph(specBody.replace(/^\s*#.*$/m, ''));
  const baseFm: Record<string, unknown> = {
    id: unit.storyId,
    phase: unit.phaseNumber,
    title,
    status: 'done',
    summary: summary || title,
    tags: [`fase-${unit.phaseNumber}`, 'executada', 'migrado'],
    origin: 'migration-deterministic',
    source_dir: unit.sourceRoot,
    source_files: unit.textFiles,
    ...(originalFm ? { original_frontmatter: originalFm } : {}),
  };
  const lang = resolveContentLang(planRepo);
  fs.writeFileSync(path.join(storyDir, businessSpecName(lang)), withFrontmatter(baseFm, specBody), 'utf8');

  const technical = extractSections(
    specBody,
    /technical approach|abordagem t[eé]cnica|risks|riscos|decis[ãaõo]/i
  );
  if (technical) {
    fs.writeFileSync(
      path.join(storyDir, technicalSpecName(lang)),
      withFrontmatter(
        {
          ...baseFm,
          title: `${title} — abordagem técnica`,
          summary: `Seções técnicas/decisões/riscos extraídas de ${sources.spec}`,
          source_files: [sources.spec],
        },
        technical
      ),
      'utf8'
    );
  }

  if (sources.progress.length > 0) {
    const parts = sources.progress.map((f) => {
      const { body } = stripFrontmatter(fs.readFileSync(path.join(planRepo, f), 'utf8'));
      return `## Fonte: ${f}\n\n${body.trim()}`;
    });
    fs.writeFileSync(
      path.join(storyDir, 'progress.md'),
      withFrontmatter(
        {
          ...baseFm,
          title: `${title} — progresso`,
          summary: `Histórico de execução da fase ${unit.phaseNumber} (${sources.progress.length} fonte(s))`,
          source_files: sources.progress,
        },
        parts.join('\n\n')
      ),
      'utf8'
    );
  }

  fs.writeFileSync(
    path.join(storyDir, 'result.yaml'),
    yaml.dump(
      {
        version: '1.0',
        story_id: unit.storyId,
        status: 'completed',
        summary: summary || title,
        origin: 'migration',
        source_files: unit.textFiles,
      },
      { noRefs: true, lineWidth: 120 }
    ),
    'utf8'
  );
  return true;
}

// ---------------------------------------------------------------------------
// Decision coverage: which legacy decision sources have an ADR, which are only searchable
// ---------------------------------------------------------------------------

export interface DecisionCoverage {
  sources: number;
  coveredByAdr: string[];
  onlyIndexed: string[];
}

export const DECISION_PATH = /decis|\badr\b|rfc|arquitet|architecture/i;
export const DECISION_HEADING = /^#{1,4}\s+.*(decis[ãa]o|decis[õo]es|decisions?|adr)\b/im;

export function computeDecisionCoverage(planRepo: string, units: MigrationUnit[]): DecisionCoverage {
  const decisionsDir = path.join(planRepo, 'memory-bank', 'decisions');
  const adrCorpus = fs.existsSync(decisionsDir)
    ? fs
        .readdirSync(decisionsDir)
        .filter((n) => /^\d+-.*\.md$/.test(n))
        .map((n) => fs.readFileSync(path.join(decisionsDir, n), 'utf8').toLowerCase())
        .join('\n')
    : '';

  const covered: string[] = [];
  const onlyIndexed: string[] = [];
  for (const unit of units) {
    for (const file of unit.files) {
      if (!/\.md$/i.test(file.from)) continue;
      const abs = path.join(planRepo, file.to);
      if (!fs.existsSync(abs)) continue;
      const isDecisionSource = DECISION_PATH.test(file.from) || DECISION_HEADING.test(fs.readFileSync(abs, 'utf8'));
      if (!isDecisionSource) continue;
      const cited =
        adrCorpus.includes(file.from.toLowerCase()) ||
        adrCorpus.includes(path.posix.basename(file.from).toLowerCase());
      (cited ? covered : onlyIndexed).push(file.from);
    }
  }
  return { sources: covered.length + onlyIndexed.length, coveredByAdr: covered, onlyIndexed };
}

export function writeCoverageReport(planRepo: string, coverage: DecisionCoverage): string {
  const lines = [
    '# Cobertura de Decisões da Migração',
    '',
    `- Fontes de decisão detectadas nos documentos legados: **${coverage.sources}**`,
    `- Citadas por algum ADR (\`origem:\`): **${coverage.coveredByAdr.length}**`,
    `- Sem ADR correspondente: **${coverage.onlyIndexed.length}** — o texto integral continua em \`legacy/\` e **indexado** (\`trailspec memory query\`, tipo \`legacy\`), nada se perde; vale curadoria para promover a ADR.`,
    '',
    '## Sem ADR correspondente (somente pesquisáveis)',
    '',
    ...(coverage.onlyIndexed.length ? coverage.onlyIndexed.map((f) => `- \`${f}\``) : ['- (nenhuma)']),
    '',
    '## Com ADR correspondente',
    '',
    ...(coverage.coveredByAdr.length ? coverage.coveredByAdr.map((f) => `- \`${f}\``) : ['- (nenhuma)']),
    '',
  ];
  const out = path.join(planRepo, 'migration-coverage.md');
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  return out;
}
