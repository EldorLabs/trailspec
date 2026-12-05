import fs from 'node:fs';
import path from 'node:path';
import { rebuildIndex, resolveControlPlaneRepo } from '../core/memory-index.js';
import { resolveStoryDir } from '../core/story-stage.js';
import { t } from '../core/i18n.js';
import { pick, resolveContentLang } from '../core/content-lang.js';

/**
 * Turns the outcome of a long conversation into searchable memory, so the chat can be
 * cleared (/clear) or compacted without losing anything that matters. Deterministic: the
 * agent writes the text (it has the conversation); this command only files it in the right
 * place and reindexes. No LLM call.
 */

export interface CheckpointDecision {
  title: string;
  decision: string;
  context?: string | undefined;
}

export interface CheckpointOptions {
  planRepo?: string | undefined;
  cwd?: string | undefined;
  /** Story folder name or path; the note is appended to its progress.md. */
  story?: string | undefined;
  note?: string | undefined;
  decisions?: CheckpointDecision[] | undefined;
  /** Skip reindexing (tests). */
  noIndex?: boolean | undefined;
  now?: Date | undefined;
}

export interface CheckpointResult {
  planRepo: string;
  progressPath?: string;
  adrs: string[];
  indexed: boolean;
}

export function parseDecisionArg(raw: string): CheckpointDecision {
  const [title, decision, ...rest] = raw.split('::').map((p) => p.trim());
  if (!title || !decision) {
    throw new Error(t(`--decision inválida: use "título :: decisão" ou "título :: decisão :: contexto" (recebido: {raw})`, { raw: raw }));
  }
  const context = rest.join(' :: ').trim();
  return { title, decision, ...(context ? { context } : {}) };
}

function slugify(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'decisao'
  );
}

/** A JSON string is a valid YAML double-quoted scalar. */
function yamlQuote(text: string): string {
  return JSON.stringify(text.split(/\s+/).join(' '));
}

function nextAdrNumber(decisionsDir: string): number {
  if (!fs.existsSync(decisionsDir)) return 1;
  const numbers = fs
    .readdirSync(decisionsDir)
    .map((n) => /^(\d+)-/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  return (numbers.length ? Math.max(...numbers) : 0) + 1;
}

function stamp(now: Date): { day: string; minute: string } {
  const iso = now.toISOString();
  return { day: iso.slice(0, 10), minute: `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` };
}

export function executeCheckpoint(options: CheckpointOptions): CheckpointResult {
  const note = options.note?.trim();
  const decisions = options.decisions ?? [];
  if (!note && decisions.length === 0) {
    throw new Error(t('Nada para registrar: informe --note "texto" e/ou --decision "título :: decisão".'));
  }
  if (note && !options.story) {
    throw new Error(t('Para registrar uma nota informe --story <história> (é nela que a nota fica pesquisável).'));
  }
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const now = options.now ?? new Date();
  const lang = resolveContentLang(planRepo);
  const { day, minute } = stamp(now);
  const result: CheckpointResult = { planRepo, adrs: [], indexed: false };

  let storyId: string | undefined;
  if (options.story) {
    const storyDir = resolveStoryDir(options.story, planRepo, options.cwd);
    storyId = path.basename(storyDir);
    if (note) {
      const progressPath = path.join(storyDir, 'progress.md');
      const entry = `\n## Checkpoint ${minute}\n\n${note}\n`;
      if (!fs.existsSync(progressPath)) {
        const header = [
          '---',
          `id: ${storyId}`,
          `title: ${yamlQuote(`${pick(lang, { pt: 'Progresso', en: 'Progress' })} — ${storyId}`)}`,
          'status: in-progress',
          `summary: ${yamlQuote(pick(lang, { pt: 'Checkpoints de conversa: decisões, respostas e próximos passos.', en: 'Conversation checkpoints: decisions, answers and next steps.' }))}`,
          'tags:',
          '  - checkpoint',
          '---',
          '',
          `# ${pick(lang, { pt: 'Progresso', en: 'Progress' })} — ${storyId}`,
          '',
        ].join('\n');
        fs.writeFileSync(progressPath, header + entry, 'utf8');
      } else {
        const current = fs.readFileSync(progressPath, 'utf8');
        if (!current.includes(`\n${note}\n`)) {
          fs.writeFileSync(progressPath, `${current.trimEnd()}\n${entry}`, 'utf8');
        }
      }
      result.progressPath = progressPath;
    }
  }

  if (decisions.length > 0) {
    const decisionsDir = path.join(planRepo, 'memory-bank', 'decisions');
    fs.mkdirSync(decisionsDir, { recursive: true });
    for (const d of decisions) {
      const num = String(nextAdrNumber(decisionsDir)).padStart(3, '0');
      const fileName = `${num}-${slugify(d.title)}.md`;
      const body = [
        '---',
        `title: ${yamlQuote(`ADR-${num}: ${d.title}`)}`,
        'status: proposed',
        'tags:',
        '  - checkpoint',
        `summary: ${yamlQuote(d.decision.slice(0, 220))}`,
        '---',
        '',
        `# ADR-${num}: ${d.title}`,
        '',
        `- **${pick(lang, { pt: 'Data', en: 'Date' })}:** ${day}`,
        pick(lang, {
          pt: `- **Origem:** checkpoint de conversa${storyId ? ` (história \`${storyId}\`)` : ''} — registrado a partir da conversa; revisado por uma pessoa antes de ser aceito.`,
          en: `- **Source:** conversation checkpoint${storyId ? ` (story \`${storyId}\`)` : ''} — recorded from the conversation; reviewed by a person before being accepted.`,
        }),,
        '',
        pick(lang, { pt: '## Contexto', en: '## Context' }),
        '',
        d.context ?? pick(lang, { pt: '(não informado)', en: '(not provided)' }),
        '',
        pick(lang, { pt: '## Decisão', en: '## Decision' }),
        '',
        d.decision,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(decisionsDir, fileName), body, 'utf8');
      result.adrs.push(`memory-bank/decisions/${fileName}`);
    }
  }

  if (!options.noIndex) {
    rebuildIndex(planRepo);
    result.indexed = true;
  }
  return result;
}
