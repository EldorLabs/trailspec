import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { loadLedger } from '../core/ledger.js';
import {
  getMemoryIndexPath,
  resolveControlPlaneRepo,
} from '../core/memory-index.js';
import { readTrailspecConfig } from '../core/template-installer.js';
import { listStories, type StoryStage, type StoryStatus } from '../core/story-stage.js';
import { t } from '../core/i18n.js';
import { markGlyph } from '../core/brand.js';

/** Execution Plane view: local config + ledger (.trailspec/state.json). */
export function executeStatus(targetDir?: string): {
  repoDir: string;
  config: ReturnType<typeof readTrailspecConfig>;
  ledger: ReturnType<typeof loadLedger>;
} {
  const repoDir = path.resolve(targetDir ?? process.cwd());
  return {
    repoDir,
    config: readTrailspecConfig(repoDir),
    ledger: loadLedger(repoDir),
  };
}

export interface StatusOptions {
  planRepo?: string;
  cwd?: string;
  /** Suppress clack output (used by tests). */
  silent?: boolean;
}

export interface StatusResult {
  planRepo: string;
  stories: StoryStatus[];
  counts: Record<StoryStage, number>;
  index: { exists: boolean; path: string; sizeBytes: number; stale: boolean };
  nextStep: string;
}

const STAGE_LABEL: Record<StoryStage, string> = {
  completed: t('Concluídas'),
  'ready-to-run': t('Prontas para `trailspec run`'),
  'needs-technical-spec': t('Aguardando refinamento técnico'),
  'needs-business-spec': t('Aguardando spec de negócio'),
  attention: t('Requer atenção (result parcial/bloqueado)'),
};
const STAGE_ORDER: StoryStage[] = [
  'ready-to-run',
  'needs-technical-spec',
  'needs-business-spec',
  'attention',
  'completed',
];

function newestMtime(dir: string, depth = 0): number {
  let newest = 0;
  if (!fs.existsSync(dir) || depth > 5) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'legacy') continue;
      newest = Math.max(newest, newestMtime(p, depth + 1));
    } else if (e.name.endsWith('.md')) {
      newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  }
  return newest;
}

export function executePlanStatus(options: StatusOptions = {}): StatusResult {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const stories = listStories(planRepo);
  const counts: Record<StoryStage, number> = {
    completed: 0,
    'ready-to-run': 0,
    'needs-technical-spec': 0,
    'needs-business-spec': 0,
    attention: 0,
  };
  for (const s of stories) counts[s.stage]++;

  const indexPath = getMemoryIndexPath(planRepo);
  const exists = fs.existsSync(indexPath);
  const indexMtime = exists ? fs.statSync(indexPath).mtimeMs : 0;
  const stale =
    exists &&
    Math.max(
      newestMtime(path.join(planRepo, 'stories')),
      newestMtime(path.join(planRepo, 'memory-bank', 'decisions')),
      fs.existsSync(path.join(planRepo, 'constitution.md'))
        ? fs.statSync(path.join(planRepo, 'constitution.md')).mtimeMs
        : 0
    ) > indexMtime;
  const index = { exists, path: indexPath, sizeBytes: exists ? fs.statSync(indexPath).size : 0, stale };

  const pick = (stage: StoryStage): StoryStatus | undefined => stories.find((s) => s.stage === stage);
  let nextStep: string;
  if (stories.length === 0) {
    nextStep = t('Nenhuma história ainda: converse com o agente (navigator) ou crie stories/001-<slug>/.');
  } else {
    const target =
      pick('attention') ?? pick('ready-to-run') ?? pick('needs-technical-spec') ?? pick('needs-business-spec');
    nextStep = target
      ? `${target.id}: ${target.next}`
      : t('Todas as histórias estão concluídas. Defina novas histórias com o navigator.');
  }
  if (!exists) nextStep = t(`{nextStep} (índice ausente: rode \`trailspec memory index\`)`, { nextStep: nextStep });
  else if (stale) nextStep = t(`{nextStep} (índice desatualizado: rode \`trailspec memory index\`)`, { nextStep: nextStep });

  const result: StatusResult = { planRepo, stories, counts, index, nextStep };
  if (!options.silent) render(result);
  return result;
}

function render(r: StatusResult): void {
  clack.intro(`${markGlyph(0)}  Trailspec status — ${path.basename(r.planRepo)}`);
  if (r.stories.length === 0) {
    clack.log.info(t('Nenhuma história em stories/.'));
  }
  for (const stage of STAGE_ORDER) {
    const list = r.stories.filter((s) => s.stage === stage);
    if (list.length === 0) continue;
    const shown = list.slice(0, 15).map((s) => {
      const flags = [
        s.hasBusinessSpec ? t('negócio') : '',
        s.hasTechnicalSpec ? t('técnica') : '',
        s.hasHandoff ? 'handoff' : '',
        s.hasResult ? 'result' : '',
      ].filter(Boolean);
      const blocked = s.blockingQuestions > 0 ? t(` · {blockingQuestions} pergunta(s) bloqueante(s)`, { blockingQuestions: s.blockingQuestions }) : '';
      return `• ${s.id}  [${flags.join(' → ') || t('sem artefatos')}]${blocked}`;
    });
    if (list.length > shown.length) shown.push(`… e mais ${list.length - shown.length}`);
    clack.note(shown.join('\n'), `${STAGE_LABEL[stage]} (${list.length})`);
  }
  const idx = r.index.exists
    ? `${(r.index.sizeBytes / 1024 / 1024).toFixed(1)} MB${r.index.stale ? ' · DESATUALIZADO' : ' · atualizado'}`
    : t('não existe');
  clack.log.info(t(`Índice FTS5: {idx}`, { idx: idx }));
  clack.outro(t(`Próximo passo: {nextStep}`, { nextStep: r.nextStep }));
}
