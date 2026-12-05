import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

/**
 * Stage 2 contract of `trailspec migrate-plan`: the agent fills `.trailspec/migration-plan.yaml`
 * (De/Para) and NEVER writes Markdown. The CLI validates it here and materializes everything
 * deterministically (see migration-materializer.ts).
 */

export const ADR_STATUSES = ['proposed', 'accepted', 'deprecated', 'superseded'] as const;
export const STORY_STATUSES = ['draft', 'ready', 'blocked', 'in-progress', 'done'] as const;
export type AdrStatus = (typeof ADR_STATUSES)[number];
export type StoryStatus = (typeof STORY_STATUSES)[number];

export interface PlanConstitution {
  purpose: string;
  immutable_rules: string[];
  stack: string[];
  conventions: string[];
  source_files: string[];
}

export interface PlanArchitectureMap {
  overview: string;
  modules: Array<{ name: string; responsibility: string }>;
  flows: Array<{ name: string; description: string }>;
  integrations: Array<{ name: string; description: string }>;
  current_state: string;
  source_files: string[];
}

export interface PlanDecision {
  slug: string;
  title: string;
  status: AdrStatus;
  tags: string[];
  summary: string;
  context: string;
  decision: string;
  alternatives: string;
  consequences: string;
  source_files: string[];
}

export interface PlanStory {
  slug: string;
  title: string;
  status: StoryStatus;
  confirmed_facts: string[];
  assumptions: string[];
  blocking_questions: string[];
  source_files: string[];
}

export interface PlanConflict {
  topic: string;
  version_a: string;
  version_b: string;
  adopted: string;
  suggested_action: string;
  source_files: string[];
}

export interface MigrationPlan {
  version: '1.0';
  constitution: PlanConstitution;
  architecture_map: PlanArchitectureMap;
  decisions: PlanDecision[];
  stories: PlanStory[];
  conflicts: PlanConflict[];
}

export function migrationPlanPath(planRepo: string): string {
  return path.join(planRepo, '.trailspec', 'migration-plan.yaml');
}

const SKELETON = `# Trailspec — Contrato De/Para (preenchido pela IA, materializado pelo CLI)
# Regras: NÃO crie arquivos .md. Preencha APENAS este arquivo. Zero invenção: marque
# [NÃO VERIFICADO] / [PENDENTE CURADORIA] no texto quando algo não estiver nos documentos.
# source_files: SOMENTE caminhos existentes em .trailspec/migration-manifest.yaml (documents[].path).
# slug: minúsculo, números e hífens (ex.: "auth-stateless-jwt"), único dentro da lista.
version: "1.0"
constitution:
  purpose: ""            # propósito/visão do produto (texto curto)
  immutable_rules: []    # restrições não-negociáveis
  stack: []              # stack oficial
  conventions: []        # convenções globais
  source_files: []
architecture_map:
  overview: ""
  modules: []            # - { name: "", responsibility: "" }
  flows: []              # - { name: "", description: "" }
  integrations: []       # - { name: "", description: "" }
  current_state: ""      # estado atual do produto/sistema
  source_files: []
decisions: []            # ADRs
# - slug: ""
#   title: ""            # sem prefixo "ADR-N" (o CLI numera)
#   status: accepted     # proposed | accepted | deprecated | superseded
#   tags: []
#   summary: ""          # 1-2 frases
#   context: ""
#   decision: ""
#   alternatives: ""     # opcional ("" se não documentadas)
#   consequences: ""     # opcional
#   source_files: []
stories: []              # demandas/backlog ainda não entregues
# - slug: ""
#   title: ""
#   status: draft        # draft | ready | blocked | in-progress | done
#   confirmed_facts: []  # presentes nos documentos
#   assumptions: []      # hipóteses (não confirmadas)
#   blocking_questions: [] # lacunas/contradições que bloqueiam (status blocked)
#   source_files: []
conflicts: []            # contradições entre documentos
# - topic: ""
#   version_a: ""
#   version_b: ""
#   adopted: ""          # o que prevaleceu (o mais recente) e por quê
#   suggested_action: ""
#   source_files: []
`;

export function writePlanSkeleton(planRepo: string): string {
  const p = migrationPlanPath(planRepo);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, SKELETON, 'utf8');
  return p;
}

// ---------------------------------------------------------------------------
// Validation (hand-written, strict, no dependencies)
// ---------------------------------------------------------------------------

export interface PlanValidation {
  plan?: MigrationPlan;
  errors: string[];
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown, where: string, errors: string[], required: boolean): string {
  if (v === undefined || v === null || v === '') {
    if (required) errors.push(`${where}: obrigatório (texto não vazio).`);
    return '';
  }
  if (typeof v !== 'string') {
    errors.push(`${where}: deve ser texto.`);
    return '';
  }
  return v.trim();
}

function strList(v: unknown, where: string, errors: string[]): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    errors.push(`${where}: deve ser uma lista de textos.`);
    return [];
  }
  const out: string[] = [];
  v.forEach((item, i) => {
    if (typeof item !== 'string' || !item.trim()) errors.push(`${where}[${i}]: texto não vazio esperado.`);
    else out.push(item.trim());
  });
  return out;
}

function namedList(
  v: unknown,
  where: string,
  textKey: 'responsibility' | 'description',
  errors: string[]
): Array<{ name: string; [k: string]: string }> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    errors.push(`${where}: deve ser uma lista.`);
    return [];
  }
  const out: Array<{ name: string; [k: string]: string }> = [];
  v.forEach((item, i) => {
    if (!isObj(item)) {
      errors.push(`${where}[${i}]: objeto esperado.`);
      return;
    }
    const name = str(item.name, `${where}[${i}].name`, errors, true);
    const text = str(item[textKey], `${where}[${i}].${textKey}`, errors, true);
    out.push({ name, [textKey]: text });
  });
  return out;
}

function sources(
  v: unknown,
  where: string,
  errors: string[],
  known: Set<string>,
  requireAtLeastOne: boolean
): string[] {
  const list = strList(v, where, errors);
  if (requireAtLeastOne && list.length === 0) errors.push(`${where}: informe ao menos 1 arquivo do manifesto.`);
  const unknown = list.filter((f) => !known.has(f));
  if (unknown.length > 0) {
    errors.push(
      `${where}: ${unknown.length} caminho(s) não existem no manifesto (ex.: ${unknown.slice(0, 3).join(', ')}).`
    );
  }
  return list;
}

/**
 * Validates the raw YAML text of a plan. `knownPaths` = documents[].path of the manifest
 * (a source_files entry that is not there is a hallucinated path and is rejected).
 */
export function validateMigrationPlan(rawYaml: string, knownPaths: Set<string>): PlanValidation {
  const errors: string[] = [];
  let data: unknown;
  try {
    data = yaml.load(rawYaml, { schema: yaml.JSON_SCHEMA });
  } catch (e) {
    return { errors: [`YAML inválido: ${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!isObj(data)) return { errors: ['Raiz do plano deve ser um objeto YAML.'] };

  if (data.version !== '1.0') errors.push('version: deve ser "1.0".');

  // constitution
  const c = isObj(data.constitution) ? data.constitution : (errors.push('constitution: objeto obrigatório.'), {});
  const constitution: PlanConstitution = {
    purpose: str(c.purpose, 'constitution.purpose', errors, true),
    immutable_rules: strList(c.immutable_rules, 'constitution.immutable_rules', errors),
    stack: strList(c.stack, 'constitution.stack', errors),
    conventions: strList(c.conventions, 'constitution.conventions', errors),
    source_files: sources(c.source_files, 'constitution.source_files', errors, knownPaths, false),
  };

  // architecture_map
  const a = isObj(data.architecture_map)
    ? data.architecture_map
    : (errors.push('architecture_map: objeto obrigatório.'), {});
  const architecture: PlanArchitectureMap = {
    overview: str(a.overview, 'architecture_map.overview', errors, true),
    modules: namedList(a.modules, 'architecture_map.modules', 'responsibility', errors) as PlanArchitectureMap['modules'],
    flows: namedList(a.flows, 'architecture_map.flows', 'description', errors) as PlanArchitectureMap['flows'],
    integrations: namedList(
      a.integrations,
      'architecture_map.integrations',
      'description',
      errors
    ) as PlanArchitectureMap['integrations'],
    current_state: str(a.current_state, 'architecture_map.current_state', errors, false),
    source_files: sources(a.source_files, 'architecture_map.source_files', errors, knownPaths, false),
  };

  // decisions
  const decisions: PlanDecision[] = [];
  const decSlugs = new Set<string>();
  if (data.decisions !== undefined && !Array.isArray(data.decisions)) errors.push('decisions: deve ser uma lista.');
  (Array.isArray(data.decisions) ? data.decisions : []).forEach((raw: unknown, i: number) => {
    const w = `decisions[${i}]`;
    if (!isObj(raw)) {
      errors.push(`${w}: objeto esperado.`);
      return;
    }
    const slug = str(raw.slug, `${w}.slug`, errors, true);
    if (slug && !SLUG.test(slug)) errors.push(`${w}.slug: "${slug}" inválido (use minúsculas, números e hífens).`);
    if (slug && decSlugs.has(slug)) errors.push(`${w}.slug: "${slug}" duplicado.`);
    decSlugs.add(slug);
    const status = str(raw.status, `${w}.status`, errors, true);
    if (status && !(ADR_STATUSES as readonly string[]).includes(status)) {
      errors.push(`${w}.status: "${status}" inválido (${ADR_STATUSES.join(' | ')}).`);
    }
    decisions.push({
      slug,
      title: str(raw.title, `${w}.title`, errors, true),
      status: status as AdrStatus,
      tags: strList(raw.tags, `${w}.tags`, errors),
      summary: str(raw.summary, `${w}.summary`, errors, true),
      context: str(raw.context, `${w}.context`, errors, true),
      decision: str(raw.decision, `${w}.decision`, errors, true),
      alternatives: str(raw.alternatives, `${w}.alternatives`, errors, false),
      consequences: str(raw.consequences, `${w}.consequences`, errors, false),
      source_files: sources(raw.source_files, `${w}.source_files`, errors, knownPaths, true),
    });
  });

  // stories
  const stories: PlanStory[] = [];
  const storySlugs = new Set<string>();
  if (data.stories !== undefined && !Array.isArray(data.stories)) errors.push('stories: deve ser uma lista.');
  (Array.isArray(data.stories) ? data.stories : []).forEach((raw: unknown, i: number) => {
    const w = `stories[${i}]`;
    if (!isObj(raw)) {
      errors.push(`${w}: objeto esperado.`);
      return;
    }
    const slug = str(raw.slug, `${w}.slug`, errors, true);
    if (slug && !SLUG.test(slug)) errors.push(`${w}.slug: "${slug}" inválido (use minúsculas, números e hífens).`);
    if (slug && storySlugs.has(slug)) errors.push(`${w}.slug: "${slug}" duplicado.`);
    storySlugs.add(slug);
    const status = str(raw.status, `${w}.status`, errors, true);
    if (status && !(STORY_STATUSES as readonly string[]).includes(status)) {
      errors.push(`${w}.status: "${status}" inválido (${STORY_STATUSES.join(' | ')}).`);
    }
    stories.push({
      slug,
      title: str(raw.title, `${w}.title`, errors, true),
      status: status as StoryStatus,
      confirmed_facts: strList(raw.confirmed_facts, `${w}.confirmed_facts`, errors),
      assumptions: strList(raw.assumptions, `${w}.assumptions`, errors),
      blocking_questions: strList(raw.blocking_questions, `${w}.blocking_questions`, errors),
      source_files: sources(raw.source_files, `${w}.source_files`, errors, knownPaths, true),
    });
  });

  // conflicts
  const conflicts: PlanConflict[] = [];
  if (data.conflicts !== undefined && !Array.isArray(data.conflicts)) errors.push('conflicts: deve ser uma lista.');
  (Array.isArray(data.conflicts) ? data.conflicts : []).forEach((raw: unknown, i: number) => {
    const w = `conflicts[${i}]`;
    if (!isObj(raw)) {
      errors.push(`${w}: objeto esperado.`);
      return;
    }
    conflicts.push({
      topic: str(raw.topic, `${w}.topic`, errors, true),
      version_a: str(raw.version_a, `${w}.version_a`, errors, true),
      version_b: str(raw.version_b, `${w}.version_b`, errors, true),
      adopted: str(raw.adopted, `${w}.adopted`, errors, true),
      suggested_action: str(raw.suggested_action, `${w}.suggested_action`, errors, false),
      source_files: sources(raw.source_files, `${w}.source_files`, errors, knownPaths, false),
    });
  });

  if (errors.length > 0) return { errors };
  return {
    errors,
    plan: { version: '1.0', constitution, architecture_map: architecture, decisions, stories, conflicts },
  };
}
