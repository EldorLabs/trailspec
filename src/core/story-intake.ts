import fs from 'node:fs';
import path from 'node:path';
import { t } from './i18n.js';

/** `Título do Épico` -> `titulo-do-epico` (ASCII, lowercase, at most 50 characters). */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return slug || 'historia';
}

/** Next story number in `stories/` (`001`, `002`…), from the highest existing prefix. */
export function nextStoryNumber(storiesDir: string): string {
  let max = 0;
  if (fs.existsSync(storiesDir)) {
    for (const entry of fs.readdirSync(storiesDir, { withFileTypes: true })) {
      const m = /^(\d+)-/.exec(entry.name);
      if (entry.isDirectory() && m) max = Math.max(max, Number(m[1]));
    }
  }
  return String(max + 1).padStart(3, '0');
}

/** First `# Heading` of a Markdown text, else the first non-empty line. */
export function titleFromText(text: string): string | undefined {
  const heading = /^#\s+(.+)$/m.exec(text);
  if (heading) return heading[1]!.trim();
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
  return first ? first.slice(0, 80) : undefined;
}

export interface IntakeOptions {
  planRepo: string;
  /** File with the business story written outside Trailspec (by the PO, for example). */
  source?: string;
  title?: string;
}

export interface IntakeResult {
  storyDir: string;
  /** Story folder relative to the plan, with `/` separators (`stories/003-login-social`). */
  storyRel: string;
  title: string;
  /** Copy of the original document, kept untouched. */
  sourceCopy?: string;
}

/**
 * Opens a story folder for a business story that already exists: numbers it, names it and keeps the
 * original document under `fonte/`. Writing `spec-negocio.md` is the agent's job (it follows the
 * `/trailspec-intake` command); this only does the deterministic part.
 */
export function createStoryFromSource(options: IntakeOptions): IntakeResult {
  let text: string | undefined;
  if (options.source) {
    if (!fs.existsSync(options.source) || !fs.statSync(options.source).isFile()) {
      throw new Error(t('Arquivo da história não encontrado: {file}', { file: options.source }));
    }
    text = fs.readFileSync(options.source, 'utf8');
  }
  const title = options.title?.trim() || (text ? titleFromText(text) : undefined);
  if (!title) throw new Error(t('Informe o arquivo da história ou --title "<título>".'));

  const storiesDir = path.join(options.planRepo, 'stories');
  fs.mkdirSync(storiesDir, { recursive: true });
  const id = `${nextStoryNumber(storiesDir)}-${slugify(title)}`;
  const storyDir = path.join(storiesDir, id);
  fs.mkdirSync(storyDir, { recursive: true });

  let sourceCopy: string | undefined;
  if (options.source) {
    const dest = path.join(storyDir, 'fonte', path.basename(options.source));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(options.source, dest);
    sourceCopy = dest;
  }
  return { storyDir, storyRel: `stories/${id}`, title, ...(sourceCopy ? { sourceCopy } : {}) };
}
