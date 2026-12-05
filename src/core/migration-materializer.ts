import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { FACTS_HEADING_TEXT, businessSpecName, pick, resolveContentLang } from './content-lang.js';
import type { MigrationPlan } from './migration-plan.js';
import { computeDecisionCoverage, writeCoverageReport } from './migration-promote.js';
import { nextFreeNumber, type MigrationUnit } from './migration-units.js';

/**
 * Stage 3 of `trailspec migrate-plan`: deterministic materialization. Reads a validated
 * MigrationPlan and writes every artifact in the exact Trailspec layout. No agent involved,
 * and it is idempotent: re-running updates the same files (same slug => same number).
 */

export interface MaterializeContext {
  planRepo: string;
  units: MigrationUnit[];
  /** Phase units already materialized deterministically (SPEC/PROGRESS promoted). */
  promotedUnitIds: Set<string>;
  /** First number for plan stories (100 when phase stories exist, else 1). */
  storyBase: number;
}

export interface MaterializeResult {
  constitutionPath: string;
  architectureMapPath: string;
  reportPath: string;
  adrs: string[];
  stories: string[];
  conflicts: number;
  /** Legacy files referenced by at least one artifact (consolidated). */
  consolidatedFiles: number;
  decisionSources: number;
  decisionSourcesWithoutAdr: number;
}

const cell = (v: string): string => v.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const bullets = (list: string[], empty = '- *(nenhum registrado)*'): string =>
  list.length ? list.map((i) => `- ${i}`).join('\n') : empty;
const code = (files: string[]): string => files.map((f) => `\`${f}\``).join(', ');
const pad = (n: number): string => String(n).padStart(3, '0');

function frontmatter(data: Record<string, unknown>): string {
  return `---\n${yaml.dump(data, { noRefs: true, lineWidth: 120 }).trimEnd()}\n---\n\n`;
}

function sourcesSection(files: string[]): string {
  return files.length
    ? `## Fontes (origem)\n\n${files.map((f) => `- origem: \`${f}\``).join('\n')}\n`
    : '';
}

function findNumbered(dir: string, suffix: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  return fs.readdirSync(dir).find((n) => /^\d+-/.test(n) && n.endsWith(suffix));
}

export function materializeMigrationPlan(plan: MigrationPlan, ctx: MaterializeContext): MaterializeResult {
  const { planRepo } = ctx;
  const refs = new Map<string, Set<string>>();
  const addRefs = (files: string[], dest: string): void => {
    for (const f of files) {
      const set = refs.get(f) ?? new Set<string>();
      set.add(dest);
      refs.set(f, set);
    }
  };

  // --- constitution.md ------------------------------------------------------
  const c = plan.constitution;
  const constitutionPath = path.join(planRepo, 'constitution.md');
  fs.writeFileSync(
    constitutionPath,
    [
      '# Constitution (L0)',
      '',
      '> Consolidada por `trailspec migrate-plan` a partir da documentação legada. Itens [NÃO VERIFICADO] / [PENDENTE CURADORIA] exigem validação humana.',
      '',
      '## Propósito do Produto',
      '',
      c.purpose,
      '',
      '## Regras Imutáveis',
      '',
      bullets(c.immutable_rules),
      '',
      '## Stack Oficial',
      '',
      bullets(c.stack),
      '',
      '## Convenções',
      '',
      bullets(c.conventions),
      '',
      sourcesSection(c.source_files),
    ].join('\n'),
    'utf8'
  );
  addRefs(c.source_files, 'constitution.md');

  // --- architecture-map.md --------------------------------------------------
  const a = plan.architecture_map;
  const architectureMapPath = path.join(planRepo, 'architecture-map.md');
  fs.writeFileSync(
    architectureMapPath,
    [
      '# Architecture Map (L1)',
      '',
      '## Visão Geral',
      '',
      a.overview,
      '',
      '## Módulos e Responsabilidades',
      '',
      bullets(a.modules.map((m) => `**${m.name}** — ${m.responsibility}`)),
      '',
      '## Fluxos Principais',
      '',
      bullets(a.flows.map((f) => `**${f.name}** — ${f.description}`)),
      '',
      '## Integrações e Dependências Externas',
      '',
      bullets(a.integrations.map((i) => `**${i.name}** — ${i.description}`)),
      '',
      ...(a.current_state ? ['## Estado Atual', '', a.current_state, ''] : []),
      sourcesSection(a.source_files),
    ].join('\n'),
    'utf8'
  );
  addRefs(a.source_files, 'architecture-map.md');

  // --- ADRs -----------------------------------------------------------------
  const decisionsDir = path.join(planRepo, 'memory-bank', 'decisions');
  fs.mkdirSync(decisionsDir, { recursive: true });
  const adrs: string[] = [];
  for (const d of plan.decisions) {
    const existing = findNumbered(decisionsDir, `-${d.slug}.md`);
    const fileName = existing ?? `${pad(nextFreeNumber(decisionsDir, 1))}-${d.slug}.md`;
    const num = fileName.slice(0, fileName.indexOf('-'));
    const body = [
      `# ADR-${num}: ${d.title}`,
      '',
      '## Contexto',
      '',
      d.context,
      '',
      '## Decisão',
      '',
      d.decision,
      '',
      ...(d.alternatives ? ['## Alternativas Descartadas', '', d.alternatives, ''] : []),
      ...(d.consequences ? ['## Consequências', '', d.consequences, ''] : []),
      sourcesSection(d.source_files),
    ].join('\n');
    fs.writeFileSync(
      path.join(decisionsDir, fileName),
      frontmatter({
        title: `ADR-${num}: ${d.title}`,
        status: d.status,
        tags: d.tags,
        summary: d.summary,
        source_files: d.source_files,
      }) + body,
      'utf8'
    );
    const rel = `memory-bank/decisions/${fileName}`;
    adrs.push(rel);
    addRefs(d.source_files, rel);
  }

  // --- Stories --------------------------------------------------------------
  const storiesDir = path.join(planRepo, 'stories');
  fs.mkdirSync(storiesDir, { recursive: true });
  const stories: string[] = [];
  const lang = resolveContentLang(planRepo);
  const specName = businessSpecName(lang);
  for (const s of plan.stories) {
    const existing = findNumbered(storiesDir, `-${s.slug}`);
    const dirName = existing ?? `${pad(nextFreeNumber(storiesDir, ctx.storyBase))}-${s.slug}`;
    // Skill rule: critical gaps / open questions => blocked.
    const status =
      s.blocking_questions.length > 0 && (s.status === 'draft' || s.status === 'ready') ? 'blocked' : s.status;
    const storyDir = path.join(storiesDir, dirName);
    fs.mkdirSync(storyDir, { recursive: true });
    fs.writeFileSync(
      path.join(storyDir, specName),
      frontmatter({
        id: dirName,
        title: s.title,
        status,
        summary: s.confirmed_facts[0] ?? s.title,
        tags: ['migrado'],
        origin: 'migration-plan',
        source_files: s.source_files,
      }) +
        [
          `# ${s.title}`,
          '',
          `## ${pick(lang, FACTS_HEADING_TEXT)}`,
          '',
          bullets(s.confirmed_facts),
          '',
          pick(lang, { pt: '## Suposições / Hipóteses', en: '## Assumptions / Hypotheses' }),
          '',
          bullets(s.assumptions),
          '',
          pick(lang, { pt: '## Perguntas Bloqueantes / Pendências de Curadoria', en: '## Blocking Questions / Curation Pending' }),
          '',
          bullets(s.blocking_questions),
          '',
          sourcesSection(s.source_files),
        ].join('\n'),
      'utf8'
    );
    const rel = `stories/${dirName}/${specName}`;
    stories.push(rel);
    addRefs(s.source_files, rel);
  }
  for (const conflict of plan.conflicts) addRefs(conflict.source_files, 'migration-report.md');

  // --- decision coverage (which decision sources have an ADR vs. only searchable in legacy/) ---
  const coverage = computeDecisionCoverage(planRepo, ctx.units);
  writeCoverageReport(planRepo, coverage);

  // --- migration-report.md --------------------------------------------------
  const reportPath = path.join(planRepo, 'migration-report.md');
  const files = ctx.units.flatMap((u) =>
    u.files.map((f) => ({ ...f, unit: u, isDoc: u.textFiles.includes(f.from) }))
  );
  const rows = files.map((f) => {
    const dests = new Set<string>([f.to]);
    const promoted = f.unit.kind === 'phase' && ctx.promotedUnitIds.has(f.unit.id);
    if (promoted && f.unit.storyDir) dests.add(`${f.unit.storyDir}/${specName}`);
    for (const r of refs.get(f.from) ?? []) dests.add(r);
    const consolidated = promoted || (refs.get(f.from)?.size ?? 0) > 0;
    return { from: f.from, isDoc: f.isDoc, status: consolidated ? 'CONSOLIDADO' : 'PRESERVADO_REFERENCIA', dests: [...dests] };
  });
  const consolidatedFiles = rows.filter((r) => r.status === 'CONSOLIDADO').length;
  const docRows = rows.filter((r) => r.isDoc);
  const assetRows = rows.filter((r) => !r.isDoc);

  const table = (list: typeof rows): string[] => [
    '| Origem | Status | Destino(s) |',
    '|---|---|---|',
    ...list.map((r) => `| \`${r.from}\` | ${r.status} | ${r.dests.map((d) => `\`${d}\``).join(', ')} |`),
  ];

  fs.writeFileSync(
    reportPath,
    [
      '# Migration Report — Trailspec `migrate-plan`',
      '',
      `- **Control Plane:** \`${planRepo}\``,
      `- **Gerado em:** ${new Date().toISOString()}`,
      '- **Método:** manifesto determinístico → contrato De/Para (IA) → materialização determinística. Todo arquivo legado foi copiado para o padrão Trailspec (e documentos de texto indexados). Nada foi apagado.',
      '- **Rollback:** após `trailspec migrate-plan --cleanup`, o backup fica em `.trailspec/backup.zip` (`--rollback` restaura).',
      '',
      '## 1. Resumo Executivo',
      '',
      '| Item | Quantidade |',
      '|---|---:|',
      `| Arquivos legados inventariados | ${rows.length} |`,
      `| — documentos de texto | ${docRows.length} |`,
      `| — assets/binários/dados | ${assetRows.length} |`,
      `| Consolidados (citados por constitution/architecture/ADR/story ou promovidos) | ${consolidatedFiles} |`,
      `| ADRs gerados | ${adrs.length} |`,
      `| Stories geradas a partir do plano | ${stories.length} |`,
      `| Fases promovidas sem agente | ${ctx.promotedUnitIds.size} |`,
      `| Conflitos registrados | ${plan.conflicts.length} |`,
      '',
      '## 2. Conflitos e Pendências de Curadoria Humana',
      '',
      ...(plan.conflicts.length
        ? [
            '| # | Tema | Versão A | Versão B | Adotado | Ação sugerida | Fontes |',
            '|---:|---|---|---|---|---|---|',
            ...plan.conflicts.map(
              (x, i) =>
                `| C-${String(i + 1).padStart(2, '0')} | ${cell(x.topic)} | ${cell(x.version_a)} | ${cell(x.version_b)} | ${cell(x.adopted)} | ${cell(x.suggested_action)} | ${x.source_files.length ? code(x.source_files) : ''} |`
            ),
          ]
        : ['- *(nenhum conflito registrado)*']),
      '',
      ...(plan.stories.some((s) => s.blocking_questions.length)
        ? [
            '### Perguntas bloqueantes por story',
            '',
            ...plan.stories
              .filter((s) => s.blocking_questions.length)
              .flatMap((s) => [`**${s.title}**`, ...s.blocking_questions.map((q) => `- ${q}`), '']),
          ]
        : []),
      '### Cobertura de decisões',
      '',
      `- Fontes de decisão detectadas: **${coverage.sources}**; com ADR correspondente: **${coverage.coveredByAdr.length}**; sem ADR (continuam pesquisáveis como \`legacy\`): **${coverage.onlyIndexed.length}** — ver \`migration-coverage.md\`.`,
      '',
      '## 3. Rastreabilidade — Documentos (origem → destino)',
      '',
      ...table(docRows),
      '',
      '## 4. Rastreabilidade — Assets, binários e dados',
      '',
      ...table(assetRows),
      '',
    ].join('\n'),
    'utf8'
  );

  return {
    constitutionPath,
    architectureMapPath,
    reportPath,
    adrs,
    stories,
    conflicts: plan.conflicts.length,
    consolidatedFiles,
    decisionSources: coverage.sources,
    decisionSourcesWithoutAdr: coverage.onlyIndexed.length,
  };
}
