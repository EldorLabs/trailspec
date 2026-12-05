import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import yaml from 'js-yaml';
import { ensureGitignoreEntry, readTrailspecConfig } from './template-installer.js';
import { t } from './i18n.js';

export type MemoryDocType = 'constitution' | 'architecture' | 'adr' | 'story' | 'legacy';

export interface ParsedMemoryDocument {
  file_path: string;
  doc_type: MemoryDocType;
  title: string;
  status: string;
  tags: string[];
  summary: string;
  content: string;
}

export interface MemoryIndexResult {
  planRepo: string;
  indexPath: string;
  indexedCount: number;
  countsByType: Record<MemoryDocType, number>;
  indexedFiles: string[];
}

export interface MemoryQueryHit {
  file_path: string;
  doc_type: MemoryDocType;
  title: string;
  status: string;
  tags: string[];
  summary: string;
  snippet: string;
  score: number;
}

export interface MemoryQueryResult {
  planRepo: string;
  indexPath: string;
  rebuiltAutomatically: boolean;
  query: string;
  totalMatches: number;
  results: MemoryQueryHit[];
}

interface RawMemoryRow {
  file_path: string;
  doc_type: string;
  title: string;
  tags: string;
  summary: string;
  status: string;
  snippet: string | null;
  content_preview: string;
  score: number;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function extractFirstHeading(markdownBody: string): string | null {
  const lines = markdownBody.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*#{1,3}\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function extractFallbackSummary(markdownBody: string, maxLength = 220): string {
  const lines = markdownBody.split(/\r?\n/);
  const paragraphLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed === '---') {
      if (paragraphLines.length > 0) break;
      continue;
    }
    paragraphLines.push(trimmed);
  }

  const joined = paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return '';
  if (joined.length <= maxLength) return joined;
  return `${joined.slice(0, maxLength - 3).trimEnd()}...`;
}

function normalizeTags(rawTags: unknown): string[] {
  if (Array.isArray(rawTags)) {
    return rawTags
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0);
  }
  if (typeof rawTags === 'string') {
    return rawTags
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

/**
 * Parses YAML Frontmatter (via js-yaml) from a Markdown file, falling back
 * gracefully when frontmatter is absent, partial, or invalid.
 */
export function parseMarkdownFrontmatter(
  rawMarkdown: string,
  relativeFilePath: string,
  docType: MemoryDocType
): ParsedMemoryDocument {
  let frontmatter: Record<string, unknown> = {};
  let body = rawMarkdown;

  const match = FRONTMATTER_REGEX.exec(rawMarkdown);
  if (match?.[1] !== undefined) {
    body = rawMarkdown.slice(match[0].length);
    try {
      const loaded = yaml.load(match[1], { schema: yaml.JSON_SCHEMA });
      if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
        frontmatter = loaded as Record<string, unknown>;
      }
    } catch {
      // Graceful fallback: keep raw markdown body and derive metadata heuristically
      frontmatter = {};
    }
  }

  const baseName = path.basename(relativeFilePath, path.extname(relativeFilePath));
  const titleCandidate =
    typeof frontmatter.title === 'string' ? frontmatter.title.trim() : '';
  const statusCandidate =
    typeof frontmatter.status === 'string' ? frontmatter.status.trim() : '';
  const summaryCandidate =
    typeof frontmatter.summary === 'string' ? frontmatter.summary.trim() : '';

  const title = titleCandidate || extractFirstHeading(body) || baseName;
  const status = statusCandidate;
  const tags = normalizeTags(frontmatter.tags);
  const summary = summaryCandidate || extractFallbackSummary(body);

  return {
    file_path: normalizePosixPath(relativeFilePath),
    doc_type: docType,
    title,
    status,
    tags,
    summary,
    content: body.trim(),
  };
}

function collectMarkdownFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFilesRecursive(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Collects canonical Control Plane knowledge documents:
 * - constitution.md
 * - architecture-map.md
 * - memory-bank/decisions/**\/*.md (excluding template/underscore files)
 */
export function collectPlanDocuments(planRepoPath: string): ParsedMemoryDocument[] {
  const planRepo = path.resolve(planRepoPath);
  const docs: ParsedMemoryDocument[] = [];

  const constitutionPath = path.join(planRepo, 'constitution.md');
  if (fs.existsSync(constitutionPath)) {
    const raw = fs.readFileSync(constitutionPath, 'utf8');
    docs.push(parseMarkdownFrontmatter(raw, 'constitution.md', 'constitution'));
  }

  const archMapPath = path.join(planRepo, 'architecture-map.md');
  if (fs.existsSync(archMapPath)) {
    const raw = fs.readFileSync(archMapPath, 'utf8');
    docs.push(parseMarkdownFrontmatter(raw, 'architecture-map.md', 'architecture'));
  }

  const decisionsDir = path.join(planRepo, 'memory-bank', 'decisions');
  const adrFiles = collectMarkdownFilesRecursive(decisionsDir);
  for (const absPath of adrFiles) {
    const relPath = normalizePosixPath(path.relative(planRepo, absPath));
    const raw = fs.readFileSync(absPath, 'utf8');
    docs.push(parseMarkdownFrontmatter(raw, relPath, 'adr'));
  }

  // Stories: spec-negocio.md / spec-tecnica.md / progress.md etc. (never the legacy/ copies)
  const storiesDir = path.join(planRepo, 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const storyEntry of fs.readdirSync(storiesDir, { withFileTypes: true })) {
      if (!storyEntry.isDirectory() || storyEntry.name.startsWith('.')) continue;
      const storyPath = path.join(storiesDir, storyEntry.name);
      for (const file of fs.readdirSync(storyPath, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue;
        const absPath = path.join(storyPath, file.name);
        const relPath = normalizePosixPath(path.relative(planRepo, absPath));
        docs.push(parseMarkdownFrontmatter(fs.readFileSync(absPath, 'utf8'), relPath, 'story'));
      }
    }
  }

  // Legacy: verbatim copies of the original planning docs, so no past decision is unsearchable.
  for (const absPath of collectLegacyTextFiles(planRepo)) {
    const relPath = normalizePosixPath(path.relative(planRepo, absPath));
    docs.push(parseMarkdownFrontmatter(fs.readFileSync(absPath, 'utf8'), relPath, 'legacy'));
  }

  return docs;
}

const LEGACY_TEXT_EXT = /\.(md|txt|ya?ml)$/i;

/** Text files under memory-bank/legacy/ and stories/<id>/legacy/ (no dot/underscore skipping). */
export function collectLegacyTextFiles(planRepoPath: string): string[] {
  const planRepo = path.resolve(planRepoPath);
  const found: string[] = [];

  function walk(dir: string): void {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && LEGACY_TEXT_EXT.test(entry.name)) found.push(full);
    }
  }

  walk(path.join(planRepo, 'memory-bank', 'legacy'));
  const storiesDir = path.join(planRepo, 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const storyEntry of fs.readdirSync(storiesDir, { withFileTypes: true })) {
      if (storyEntry.isDirectory()) walk(path.join(storiesDir, storyEntry.name, 'legacy'));
    }
  }
  return found;
}

/**
 * Resolves the Control Plane repository path from an explicit flag or by
 * walking up from cwd checking `.trailspec/config.yaml` and canonical files.
 */
export function resolveControlPlaneRepo(
  explicitPlanRepo?: string,
  startDir?: string
): string {
  if (explicitPlanRepo) {
    const resolved = path.resolve(explicitPlanRepo);
    if (!fs.existsSync(resolved)) {
      throw new Error(t(`Repositório Control Plane não encontrado: {resolved}`, { resolved: resolved }));
    }
    return resolved;
  }

  let current = path.resolve(startDir ?? process.cwd());
  for (let i = 0; i < 8; i++) {
    const cfg = readTrailspecConfig(current);
    if (cfg?.role === 'control-plane') {
      return current;
    }
    if (cfg?.role === 'execution-plane' && cfg.plan_repo) {
      const resolvedPlan = path.resolve(current, cfg.plan_repo);
      if (fs.existsSync(resolvedPlan)) {
        return resolvedPlan;
      }
    }
    if (
      fs.existsSync(path.join(current, 'constitution.md')) &&
      fs.existsSync(path.join(current, 'memory-bank'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  throw new Error(
    t('Repositório Control Plane não identificado automaticamente. Informe --plan-repo <path> ou execute dentro de um repositório inicializado pelo Trailspec.')
  );
}

export function getMemoryIndexPath(planRepoPath: string): string {
  return path.join(path.resolve(planRepoPath), '.trailspec', 'index.db');
}

function removeExistingDbFiles(indexPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = `${indexPath}${suffix}`;
    if (fs.existsSync(candidate)) {
      fs.unlinkSync(candidate);
    }
  }
}

/**
 * Rebuilds `<plan-repo>/.trailspec/index.db` from scratch using the current
 * Markdown files in the Control Plane.
 */
export function rebuildIndex(planRepoPath: string): MemoryIndexResult {
  const planRepo = path.resolve(planRepoPath);
  if (!fs.existsSync(planRepo)) {
    throw new Error(t(`Repositório Control Plane não encontrado: {planRepo}`, { planRepo: planRepo }));
  }

  ensureGitignoreEntry(planRepo, '.trailspec/');

  const indexPath = getMemoryIndexPath(planRepo);
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  removeExistingDbFiles(indexPath);

  const docs = collectPlanDocuments(planRepo);
  const countsByType: Record<MemoryDocType, number> = {
    constitution: 0,
    architecture: 0,
    adr: 0,
    story: 0,
    legacy: 0,
  };

  const db = new DatabaseSync(indexPath);
  try {
    db.exec(`
      CREATE VIRTUAL TABLE memory_docs USING fts5(
        file_path,
        doc_type,
        title,
        tags,
        summary,
        content,
        status UNINDEXED,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    const insertStmt = db.prepare(`
      INSERT INTO memory_docs (
        file_path,
        doc_type,
        title,
        tags,
        summary,
        content,
        status
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      for (const doc of docs) {
        insertStmt.run(
          doc.file_path,
          doc.doc_type,
          doc.title,
          doc.tags.join(', '),
          doc.summary,
          doc.content,
          doc.status
        );
        countsByType[doc.doc_type] += 1;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }

  return {
    planRepo,
    indexPath,
    indexedCount: docs.length,
    countsByType,
    indexedFiles: docs.map((d) => d.file_path),
  };
}

/** Function words that match nearly every document and drown out the real terms. */
const STOPWORDS = new Set(
  (
    // pt
    'a o as os um uma uns umas de do da dos das em no na nos nas por pelo pela pelos pelas para pra com sem sob sobre ' +
    'e ou mas que se como qual quais quando onde quem quanto quanta porque por que porquê ao aos à às ' +
    'é são era foi ser sendo está estão estava estamos estar estou fica ficou tem têm temos tinha ter há ' +
    'me te lhe nos eu tu ele ela eles elas nós vocês você meu minha seu sua isso isto aquilo esse essa este esta ' +
    'já só também então ainda muito mais menos pouco todo toda todos todas ' +
    'oque faz fazer fazendo falta pode podem dá dar funciona funcionam funcionamento usamos usa usam usar usado existe existem acontece significa quero preciso saber explique explicar ' +
    // en
    'the an and or but of to in on at for with without from by is are was were be been being it its this that these those ' +
    'what which who whom how why when where do does did done has have had can could should would will not no yes'
  ).split(/\s+/)
);

function extractSearchTokens(rawQuery: string): string[] {
  const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!matches) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(token);
    }
  }
  // Drop function words, but never end up with nothing to search for.
  const meaningful = unique.filter((t) => !STOPWORDS.has(t.toLowerCase()));
  return meaningful.length > 0 ? meaningful : unique;
}

const CURATED_TYPES = ['adr', 'constitution', 'architecture'];

function runFtsSelect(
  db: DatabaseSync,
  matchExpression: string,
  limit: number,
  onlyTypes?: string[]
): RawMemoryRow[] {
  const typeFilter = onlyTypes
    ? `AND doc_type IN (${onlyTypes.map((t) => `'${t}'`).join(',')})`
    : '';
  const stmt = db.prepare(`
    SELECT
      file_path,
      doc_type,
      title,
      tags,
      summary,
      status,
      snippet(memory_docs, 5, '[', ']', '...', 24) AS snippet,
      substr(content, 1, 200) AS content_preview,
      bm25(memory_docs, 1.0, 0.5, 5.0, 4.0, 3.0, 1.0) +
        CASE doc_type WHEN 'legacy' THEN 2.0 WHEN 'story' THEN 0.5 ELSE 0.0 END AS score
    FROM memory_docs
    WHERE memory_docs MATCH ? ${typeFilter}
    ORDER BY score ASC
    LIMIT ?
  `);
  return stmt.all(matchExpression, limit) as unknown as RawMemoryRow[];
}

function mapRowToHit(row: RawMemoryRow): MemoryQueryHit {
  const tags = row.tags
    ? row.tags
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    : [];

  const rawSnippet = (row.snippet ?? '').trim();
  const fallbackPreview = row.content_preview
    ? row.content_preview.replace(/\s+/g, ' ').trim()
    : '';
  const snippet = rawSnippet || row.summary || fallbackPreview;

  return {
    file_path: row.file_path,
    doc_type: row.doc_type as MemoryDocType,
    title: row.title,
    status: row.status,
    tags,
    summary: row.summary,
    snippet,
    score: Number(row.score),
  };
}

/**
 * Queries the ephemeral FTS5 index using BM25 ranking and snippets.
 * Automatically rebuilds `.trailspec/index.db` if it does not yet exist.
 */
export function queryMemory(
  planRepoPath: string,
  query: string,
  limit = 5
): MemoryQueryResult {
  const planRepo = path.resolve(planRepoPath);
  if (!fs.existsSync(planRepo)) {
    throw new Error(t(`Repositório Control Plane não encontrado: {planRepo}`, { planRepo: planRepo }));
  }

  const normalizedLimit =
    Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 5;
  const indexPath = getMemoryIndexPath(planRepo);

  let rebuiltAutomatically = false;
  if (!fs.existsSync(indexPath)) {
    rebuildIndex(planRepo);
    rebuiltAutomatically = true;
  }

  const tokens = extractSearchTokens(query);
  if (tokens.length === 0) {
    return {
      planRepo,
      indexPath,
      rebuiltAutomatically,
      query,
      totalMatches: 0,
      results: [],
    };
  }

  const db = new DatabaseSync(indexPath);
  let rows: RawMemoryRow[] = [];

  try {
    const andExpr = tokens.map((t) => `"${t}"`).join(' ');
    rows = runFtsSelect(db, andExpr, normalizedLimit);

    if (rows.length < normalizedLimit && tokens.length > 1) {
      // Top up with partial matches (any term) so one rare word in the question does not
      // hide the right document; documents matching every term always stay first.
      const orExpr = tokens.map((t) => `"${t}"`).join(' OR ');
      const seen = new Set(rows.map((r) => r.file_path));
      for (const row of runFtsSelect(db, orExpr, normalizedLimit * 3)) {
        if (rows.length >= normalizedLimit) break;
        if (!seen.has(row.file_path)) {
          seen.add(row.file_path);
          rows.push(row);
        }
      }
    }


    // Reviewed decisions (ADR/constitution/architecture) are short and lose to long legacy
    // documents on raw BM25 — yet they are the current truth. Guarantee up to 2 slots.
    const curatedInRows = rows.filter((r) => CURATED_TYPES.includes(r.doc_type)).length;
    if (curatedInRows < 2 && normalizedLimit >= 3) {
      const extra: RawMemoryRow[] = [];
      const present = new Set(rows.map((r) => r.file_path));
      const exprs = [andExpr, tokens.map((t) => `"${t}"`).join(' OR ')];
      for (const expr of exprs) {
        for (const row of runFtsSelect(db, expr, 4, CURATED_TYPES)) {
          if (extra.length + curatedInRows >= 2) break;
          if (!present.has(row.file_path)) {
            present.add(row.file_path);
            extra.push(row);
          }
        }
        if (extra.length + curatedInRows >= 2) break;
      }
      if (extra.length > 0) {
        const head = rows.slice(0, 1);
        rows = [...head, ...extra, ...rows.slice(1)].slice(0, normalizedLimit);
      }
    }
  } finally {
    db.close();
  }

  const results = rows.map(mapRowToHit);

  return {
    planRepo,
    indexPath,
    rebuiltAutomatically,
    query,
    totalMatches: results.length,
    results,
  };
}
