import {
  queryMemory,
  rebuildIndex,
  resolveControlPlaneRepo,
  type MemoryIndexResult,
  type MemoryQueryResult,
} from '../core/memory-index.js';

export interface MemoryIndexOptions {
  planRepo?: string;
  cwd?: string;
}

export interface MemoryQueryOptions {
  term: string;
  limit?: number;
  planRepo?: string;
  cwd?: string;
}

export function executeMemoryIndex(
  options: MemoryIndexOptions = {}
): MemoryIndexResult {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  return rebuildIndex(planRepo);
}

export function executeMemoryQuery(
  options: MemoryQueryOptions
): MemoryQueryResult {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  return queryMemory(planRepo, options.term, options.limit ?? 5);
}

export function formatMemoryQueryOutput(result: MemoryQueryResult): string {
  const lines: string[] = [];

  if (result.rebuiltAutomatically) {
    lines.push(
      `[trailspec memory] Índice ausente reconstruído automaticamente em ${result.indexPath}.`
    );
  }

  lines.push(
    `[trailspec memory] Consulta: "${result.query}" (${result.totalMatches} resultado(s))`
  );

  if (result.results.length === 0) {
    lines.push('Nenhum documento correspondente encontrado.');
    return lines.join('\n');
  }

  for (const [idx, hit] of result.results.entries()) {
    const statusText = hit.status ? ` | status: ${hit.status}` : '';
    const tagsText = hit.tags.length > 0 ? ` | tags: ${hit.tags.join(', ')}` : '';
    lines.push(
      `${idx + 1}. [${hit.doc_type}] ${hit.file_path} — ${hit.title}${statusText}${tagsText}`
    );
    if (hit.summary) {
      lines.push(`   Resumo: ${hit.summary}`);
    }
    if (hit.snippet && hit.snippet !== hit.summary) {
      lines.push(`   Trecho: ${hit.snippet}`);
    }
  }

  return lines.join('\n');
}
