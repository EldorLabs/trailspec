import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { BUSINESS_SPEC_NAMES, findSpecFile } from '../core/content-lang.js';
import { t } from '../core/i18n.js';
import { rebuildIndex, resolveControlPlaneRepo } from '../core/memory-index.js';
import { resolveStoryDir } from '../core/story-stage.js';

export type CloseStatus = 'completed' | 'partial' | 'blocked';

export interface CloseOptions {
  storyPath: string;
  planRepo?: string;
  cwd?: string;
  /** What was done and how it was verified. Required: a manual closing must leave a trace. */
  note: string;
  status?: CloseStatus;
  pullRequests?: string[];
  commits?: string[];
  branch?: string;
  /** Replace an existing result.yaml. */
  force?: boolean;
}

export interface CloseResult {
  storyId: string;
  resultPath: string;
  status: CloseStatus;
  specStatusSet: string | undefined;
  replaced: boolean;
  /** The story has a handoff.yaml, so `trailspec run` was the usual path. */
  hadHandoff: boolean;
}

const STATUSES: CloseStatus[] = ['completed', 'partial', 'blocked'];

/** Sets `status:` in the YAML frontmatter, keeping the rest (and the line endings) untouched. */
function setFrontmatterStatus(specPath: string, status: string): boolean {
  const text = fs.readFileSync(specPath, 'utf8');
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(text);
  if (!match) return false;
  const eol = match[1]!.includes('\r\n') ? '\r\n' : '\n';
  const body = match[2]!;
  const next = /^status:.*$/m.test(body)
    ? body.replace(/^status:.*$/m, `status: ${status}`)
    : `${body}${eol}status: ${status}`;
  fs.writeFileSync(specPath, text.replace(match[0], `${match[1]}${next}${match[3]}`), 'utf8');
  return true;
}

/**
 * Closes a story that was executed outside `trailspec run` (for example by a code session that
 * received a briefing). Writes `result.yaml` marked `execution: manual` with the evidence the
 * person gives, so the story leaves the backlog with a real trace instead of a hand-edited file.
 */
export function executeClose(options: CloseOptions): CloseResult {
  const status = options.status ?? 'completed';
  if (!STATUSES.includes(status)) {
    throw new Error(t(`Status inválido: "{status}". Use: completed, partial ou blocked.`, { status }));
  }
  const note = options.note.trim();
  if (!note) {
    throw new Error(t('Informe --note com o que foi feito e como foi verificado.'));
  }

  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const storyDir = resolveStoryDir(options.storyPath, planRepo, options.cwd);
  const storyId = path.basename(storyDir);
  const specFile = findSpecFile(storyDir, BUSINESS_SPEC_NAMES);
  if (!specFile) {
    throw new Error(t(`A história {storyId} não tem especificação de negócio; crie-a com o scout antes de fechar.`, { storyId }));
  }

  const resultPath = path.join(storyDir, 'result.yaml');
  const replaced = fs.existsSync(resultPath);
  if (replaced && !options.force) {
    throw new Error(t(`A história {storyId} já tem result.yaml. Use --force para substituir.`, { storyId }));
  }

  const now = new Date().toISOString();
  const evidence = {
    ...(options.pullRequests?.length ? { pull_requests: options.pullRequests } : {}),
    ...(options.commits?.length ? { commits: options.commits } : {}),
  };
  const contract = {
    version: '1.0',
    story_id: storyId,
    status,
    execution: 'manual',
    closed_at: now,
    ...(status === 'completed' ? { completed_at: now } : {}),
    ...(options.branch ? { feature_branch: options.branch } : {}),
    summary: note,
    ...(Object.keys(evidence).length > 0 ? { evidence } : {}),
  };
  fs.writeFileSync(resultPath, yaml.dump(contract, { noRefs: true, lineWidth: 100 }), 'utf8');

  const specStatus = status === 'completed' ? 'done' : status === 'blocked' ? 'blocked' : undefined;
  const specStatusSet = specStatus && setFrontmatterStatus(path.join(storyDir, specFile), specStatus) ? specStatus : undefined;

  try {
    rebuildIndex(planRepo);
  } catch {
    /* the index is rebuilt on the next query */
  }

  return {
    storyId,
    resultPath,
    status,
    specStatusSet,
    replaced,
    hadHandoff: fs.existsSync(path.join(storyDir, 'handoff.yaml')),
  };
}
