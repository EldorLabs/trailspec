import fs from 'node:fs';
import path from 'node:path';
import { resolveControlPlaneRepo } from '../core/memory-index.js';
import { resolveStoryDir } from '../core/story-stage.js';
import { t } from '../core/i18n.js';
import {
  BLOCKING_HEADING,
  BUSINESS_SPEC_NAMES,
  FACTS_HEADING,
  FACTS_HEADING_TEXT,
  NONE_PLACEHOLDER,
  businessSpecName,
  findSpecFile,
  pick,
  resolveContentLang,
} from '../core/content-lang.js';

export interface BlockingQuestion {
  /** 1-based position in the "Perguntas Bloqueantes" section. */
  index: number;
  text: string;
}

export interface AnswerOptions {
  storyPath: string;
  planRepo?: string;
  cwd?: string;
  /** index (1-based) -> answer text. Questions without an answer are left open. */
  answers?: Record<number, string>;
}

export interface AnswerResult {
  specPath: string;
  open: BlockingQuestion[];
  answered: number;
  remaining: number;
  statusChanged: boolean;
}

const PLACEHOLDER = NONE_PLACEHOLDER;

function sectionBounds(text: string, heading: RegExp): { start: number; bodyStart: number; end: number } | null {
  const match = heading.exec(text);
  if (!match) return null;
  const bodyStart = match.index + match[0].length;
  const rest = text.slice(bodyStart);
  const next = /^##\s/m.exec(rest.replace(/^\r?\n/, '\n'));
  const end = next ? bodyStart + rest.replace(/^\r?\n/, '\n').indexOf(next[0]) + (rest.startsWith('\r\n') ? 1 : 0) : text.length;
  return { start: match.index, bodyStart, end };
}

function bulletsOf(body: string): string[] {
  return body
    .split('\n')
    .filter((l) => /^\s*[-*]\s+\S/.test(l) && !PLACEHOLDER.test(l))
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim());
}

/** Open blocking questions of a story spec. */
export function listBlockingQuestions(specText: string): BlockingQuestion[] {
  const bounds = sectionBounds(specText, BLOCKING_HEADING);
  if (!bounds) return [];
  return bulletsOf(specText.slice(bounds.bodyStart, bounds.end)).map((text, i) => ({ index: i + 1, text }));
}

export function readStorySpec(options: Pick<AnswerOptions, 'storyPath' | 'planRepo' | 'cwd'>): {
  specPath: string;
  text: string;
} {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const storyDir = resolveStoryDir(options.storyPath, planRepo, options.cwd);
  const specPath = path.join(storyDir, findSpecFile(storyDir, BUSINESS_SPEC_NAMES) ?? businessSpecName(resolveContentLang(planRepo)));
  if (!fs.existsSync(specPath)) {
    throw new Error(t(`A história {basename} ainda não tem spec-negocio.md (nem business-spec.md).`, { basename: path.basename(storyDir) }));
  }
  return { specPath, text: fs.readFileSync(specPath, 'utf8') };
}

/**
 * Records answers to blocking questions: each answered question leaves "Perguntas
 * Bloqueantes" and becomes a confirmed fact; when none remain, a `blocked` story is `ready`.
 */
export function executeAnswer(options: AnswerOptions): AnswerResult {
  const { specPath, text } = readStorySpec(options);
  const lang = resolveContentLang(resolveControlPlaneRepo(options.planRepo, options.cwd));
  const open = listBlockingQuestions(text);
  const answers = options.answers ?? {};
  const answeredIdx = open.filter((q) => (answers[q.index] ?? '').trim() !== '');
  if (answeredIdx.length === 0) {
    return { specPath, open, answered: 0, remaining: open.length, statusChanged: false };
  }

  let out = text;
  const keep = open.filter((q) => !answeredIdx.includes(q));

  // 1) rewrite the blocking section
  const blocking = sectionBounds(out, BLOCKING_HEADING)!;
  const newBlocking = `\n\n${(keep.length ? keep.map((q) => `- ${q.text}`) : [pick(lang, { pt: '- *(nenhum registrado)*', en: '- *(none recorded)*' })]).join('\n')}\n\n`;
  out = out.slice(0, blocking.bodyStart) + newBlocking + out.slice(blocking.end);

  // 2) add facts (create the section when missing)
  const facts = answeredIdx.map((q) => `- ${pick(lang, { pt: 'Decisão do PO', en: 'PO decision' })}: ${q.text} → ${answers[q.index]!.trim()}`);
  const factsBounds = sectionBounds(out, FACTS_HEADING);
  if (factsBounds) {
    const existing = out
      .slice(factsBounds.bodyStart, factsBounds.end)
      .split('\n')
      .filter((l) => l.trim() !== '' && !PLACEHOLDER.test(l));
    const body = `\n\n${[...existing, ...facts].join('\n')}\n\n`;
    out = out.slice(0, factsBounds.bodyStart) + body + out.slice(factsBounds.end);
  } else {
    const at = sectionBounds(out, BLOCKING_HEADING)!.start;
    out = `${out.slice(0, at)}## ${pick(lang, FACTS_HEADING_TEXT)}\n\n${facts.join('\n')}\n\n${out.slice(at)}`;
  }

  // 3) unblock when nothing is left
  let statusChanged = false;
  if (keep.length === 0) {
    out = out.replace(/^(---\n[\s\S]*?)status:\s*blocked\b([\s\S]*?\n---)/, (_m, a: string, b: string) => {
      statusChanged = true;
      return `${a}status: ready${b}`;
    });
  }

  fs.writeFileSync(specPath, out, 'utf8');
  return { specPath, open, answered: answeredIdx.length, remaining: keep.length, statusChanged };
}
