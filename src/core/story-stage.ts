import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { t } from './i18n.js';
import { BUSINESS_SPEC_NAMES, TECHNICAL_SPEC_NAMES, findSpecFile } from './content-lang.js';

/**
 * Deterministic stage detection for a story folder, from the presence of artifacts:
 * spec-negocio.md -> spec-tecnica.md -> handoff.yaml -> result.yaml.
 */
export type StoryStage =
  | 'needs-business-spec'
  | 'needs-technical-spec'
  | 'ready-to-run'
  | 'completed'
  | 'attention';

export interface StoryStatus {
  id: string;
  dir: string;
  stage: StoryStage;
  hasBusinessSpec: boolean;
  hasTechnicalSpec: boolean;
  hasHandoff: boolean;
  hasResult: boolean;
  /** Frontmatter status of spec-negocio.md, when present. */
  specStatus?: string;
  /** Human title and one-line summary from spec-negocio.md frontmatter, when present. */
  title?: string;
  summary?: string;
  resultStatus?: string;
  blockingQuestions: number;
  next: string;
}

function readFrontmatter(file: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'));
  if (!m) return {};
  try {
    return (yaml.load(m[1]!) as Record<string, unknown> | null) ?? {};
  } catch {
    return {};
  }
}

function readFrontmatterStatus(file: string): string | undefined {
  const status = readFrontmatter(file).status;
  return typeof status === 'string' ? status : undefined;
}

function countBlockingQuestions(file: string): number {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^##\s+(?:Perguntas Bloqueantes|Blocking Questions)[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(text);
  if (!m) return 0;
  return m[1]!
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*]\s+\S/.test(l) && !/nenhum|\bnone\b/i.test(l)).length;
}

export function detectStoryStatus(storyDir: string): StoryStatus {
  const dir = path.resolve(storyDir);
  const id = path.basename(dir);
  const has = (name: string): boolean => fs.existsSync(path.join(dir, name));
  const businessSpecFile = findSpecFile(dir, BUSINESS_SPEC_NAMES);
  const hasBusinessSpec = businessSpecFile !== undefined;
  const hasTechnicalSpec = findSpecFile(dir, TECHNICAL_SPEC_NAMES) !== undefined;
  const hasHandoff = has('handoff.yaml');
  const hasResult = has('result.yaml');

  let resultStatus: string | undefined;
  if (hasResult) {
    try {
      const data = yaml.load(fs.readFileSync(path.join(dir, 'result.yaml'), 'utf8')) as { status?: unknown } | null;
      if (typeof data?.status === 'string') resultStatus = data.status;
    } catch {
      /* unreadable result is reported as attention below */
    }
  }
  const specStatus = hasBusinessSpec ? readFrontmatterStatus(path.join(dir, businessSpecFile!)) : undefined;
  const fm = hasBusinessSpec ? readFrontmatter(path.join(dir, businessSpecFile!)) : {};
  const title = typeof fm.title === 'string' ? fm.title : undefined;
  const summary = typeof fm.summary === 'string' ? fm.summary : undefined;
  const blockingQuestions = hasBusinessSpec ? countBlockingQuestions(path.join(dir, businessSpecFile!)) : 0;

  let stage: StoryStage;
  let next: string;
  if (hasBusinessSpec && !hasResult && (specStatus === 'done' || specStatus === 'completed')) {
    // Delivered work carried over from the previous planning (no result.yaml): already done.
    stage = 'completed';
    next = t('Nada a fazer: história já entregue.');
  } else if (hasResult) {
    if (resultStatus === 'completed' || resultStatus === 'done') {
      stage = 'completed';
      next = t('Revisar result.yaml, promover decisões a ADRs e marcar a story como done.');
    } else {
      stage = 'attention';
      next = t(`result.yaml com status "{v}": resolver as pendências e rodar novamente.`, { v: resultStatus ?? 'desconhecido' });
    }
  } else if (hasHandoff) {
    stage = 'ready-to-run';
    next = `trailspec run stories/${id}`;
  } else if (hasBusinessSpec && (hasTechnicalSpec || specStatus === 'ready' || specStatus === 'in-progress')) {
    stage = 'needs-technical-spec';
    next = `trailspec refine stories/${id} (surveyor)`;
  } else if (hasBusinessSpec) {
    stage = 'needs-technical-spec';
    next = blockingQuestions > 0
      ? t(`Responder {blockingQuestions} pergunta(s) bloqueante(s) e então trailspec refine stories/{id}`, { blockingQuestions: blockingQuestions, id: id })
      : `trailspec refine stories/${id} (surveyor)`;
  } else if (has('fonte')) {
    // A business story written outside Trailspec (by the PO) waits to be stored in the standard.
    stage = 'needs-business-spec';
    next = `trailspec intake (/trailspec-intake stories/${id})`;
  } else {
    stage = 'needs-business-spec';
    next = `trailspec refine stories/${id} (scout)`;
  }

  return {
    id,
    dir,
    stage,
    hasBusinessSpec,
    hasTechnicalSpec,
    hasHandoff,
    hasResult,
    ...(specStatus ? { specStatus } : {}),
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(resultStatus ? { resultStatus } : {}),
    blockingQuestions,
    next,
  };
}

/** Folders that only hold preserved legacy files (no spec/handoff/result) are archive, not work items. */
export function isLegacyOnlyStory(storyDir: string): boolean {
  const has = (name: string): boolean => fs.existsSync(path.join(storyDir, name));
  return ![...BUSINESS_SPEC_NAMES, ...TECHNICAL_SPEC_NAMES, 'handoff.yaml', 'result.yaml'].some(has) &&
    fs.existsSync(path.join(storyDir, 'legacy'));
}

export function listStories(planRepo: string): StoryStatus[] {
  const storiesDir = path.join(planRepo, 'stories');
  if (!fs.existsSync(storiesDir)) return [];
  return fs
    .readdirSync(storiesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+-/.test(e.name))
    .filter((e) => !isLegacyOnlyStory(path.join(storiesDir, e.name)))
    .map((e) => detectStoryStatus(path.join(storiesDir, e.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Accepts an absolute path, a path relative to cwd, or `stories/<id>` / `<id>` inside the plan repo. */
export function resolveStoryDir(storyPath: string, planRepo: string, cwd = process.cwd()): string {
  const candidates = [
    path.resolve(cwd, storyPath),
    path.resolve(planRepo, storyPath),
    path.resolve(planRepo, 'stories', storyPath),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
  }
  // Short id: `1` or `001` finds `stories/001-<name>`.
  if (/^\d+$/.test(storyPath)) {
    const storiesDir = path.join(planRepo, 'stories');
    const wanted = Number(storyPath);
    const hit = fs.existsSync(storiesDir)
      ? fs.readdirSync(storiesDir, { withFileTypes: true }).find((e) => e.isDirectory() && /^\d+-/.test(e.name) && Number(e.name.split('-')[0]) === wanted)
      : undefined;
    if (hit) return path.join(storiesDir, hit.name);
  }
  throw new Error(t(`História não encontrada: {storyPath} (procurado em {candidates})`, { storyPath: storyPath, candidates: candidates.join(', ') }));
}
