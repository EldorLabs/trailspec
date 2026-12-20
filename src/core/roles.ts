import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContentLang } from './content-lang.js';
import type { PlaneRole, RoleRoute } from './types.js';

/**
 * Role routing. Every Trailspec role (scout, surveyor, ...) is a skill with a fixed name that
 * hooks, instruction files and slash commands refer to. A role can be routed to an agent the user
 * already has and trusts: the skill keeps its name and trigger description but its body becomes a
 * short "bridge" that hands the work to that agent and states what the output must look like, so
 * the deterministic parts of Trailspec (status, memory, validate, phase gates) keep working.
 */

export const ROUTABLE_ROLES = ['scout', 'surveyor', 'trailblazer', 'sentinel', 'warden', 'chronicler'] as const;
export type RoutableRole = (typeof ROUTABLE_ROLES)[number];

export const ROUTE_MARKER = '<!-- trailspec-route -->';

export function isRoutableRole(name: string): name is RoutableRole {
  return (ROUTABLE_ROLES as readonly string[]).includes(name);
}

/** Planes whose skills include the role (chronicler lives in both). */
export function rolePlanes(role: RoutableRole): PlaneRole[] {
  if (role === 'scout' || role === 'surveyor') return ['control-plane'];
  if (role === 'chronicler') return ['control-plane', 'execution-plane'];
  return ['execution-plane'];
}

interface RoleContract {
  /** Deterministic commands to run BEFORE delegating (they replace repository sweeping). */
  before: string[];
  /** What the delegated agent must hand back. */
  output: string[];
  /** Deterministic commands to run AFTER, to confirm the output fits the contract. */
  after: string[];
}

const CONTRACTS: Record<'pt-BR' | 'en', Record<RoutableRole, RoleContract>> = {
  'pt-BR': {
    scout: {
      before: ['`trailspec memory query "<termos>" --json` (decisões e regras já registradas, antes de perguntar ao solicitante)', '`trailspec status` (estado das histórias)'],
      output: [
        '`stories/<id>/spec-negocio.md` com frontmatter (`title`, `status`: `blocked`, `ready-for-tech` ou `approved`)',
        'seções separando Fatos Confirmados, Suposições e Perguntas Bloqueantes; sem detalhes de implementação',
        'enquanto houver Pergunta Bloqueante aberta o `status` é `blocked`',
      ],
      after: ['`trailspec answer stories/<id>` para registrar as respostas às perguntas bloqueantes', '`trailspec status` para conferir que a história avançou de estágio'],
    },
    surveyor: {
      before: ['`trailspec memory query "<termos>" --json` (ADRs e seções relevantes)', 'ler `constitution.md` e `architecture-map.md`'],
      output: [
        '`stories/<id>/spec-tecnica.md` com a seção `Discovery Realizado` (arquivos lidos e fatos observados)',
        '`stories/<id>/handoff.yaml` no schema do Trailspec (fases com `allowed_files`, `acceptance_commands`, `quality_gates`, `documentation`)',
        'decisões arquiteturais novas só como proposta em quarentena na spec; nada em `memory-bank/decisions/`',
        'só leitura no repositório de código',
      ],
      after: ['`trailspec validate stories/<id>` até passar (schema e File-Affinity)'],
    },
    trailblazer: {
      before: ['`trailspec phase start` (mostra a fase aberta e o escopo)'],
      output: ['só as alterações da fase aberta (`.trailspec/current-task.yaml`), dentro do escopo', 'nenhuma refatoração fora do escopo'],
      after: ['`trailspec phase check` (escopo, critérios de aceite e secops)'],
    },
    sentinel: {
      before: ['ler somente `.trailspec/last-error.log` e `.trailspec/current-task.yaml`'],
      output: ['correção cirúrgica da causa raiz da falha registrada, dentro do escopo da fase'],
      after: ['`trailspec phase check` (o circuit breaker limita as tentativas; ao travar, pare e fale com o usuário)'],
    },
    warden: {
      before: ['`git diff` do que mudou nas fases', 'ler `constitution.md`, `AGENTS.md` e os critérios de aceite da história'],
      output: ['revisão estritamente somente leitura, com veredito estruturado: `APPROVED` ou `CHANGES_REQUESTED` e os achados'],
      after: ['`trailspec phase finish --review APPROVED` (ou `CHANGES_REQUESTED`)'],
    },
    chronicler: {
      before: ['ler o diff aprovado e o `result.yaml` da história'],
      output: ['`docs/arch-changelog.md` atualizado', 'decisões validadas promovidas da quarentena para `memory-bank/decisions/` como ADRs (`trailspec adr`)'],
      after: ['`trailspec memory index` para reindexar a memória'],
    },
  },
  en: {
    scout: {
      before: ['`trailspec memory query "<terms>" --json` (decisions and rules already recorded, before asking the requester)', '`trailspec status` (story state)'],
      output: [
        '`stories/<id>/business-spec.md` (or `spec-negocio.md`) with frontmatter (`title`, `status`: `blocked`, `ready-for-tech` or `approved`)',
        'sections separating Confirmed Facts, Assumptions and Blocking Questions; no implementation details',
        'while a Blocking Question is open the `status` is `blocked`',
      ],
      after: ['`trailspec answer stories/<id>` to record the answers to the blocking questions', '`trailspec status` to check the story moved to the next stage'],
    },
    surveyor: {
      before: ['`trailspec memory query "<terms>" --json` (relevant ADRs and sections)', 'read `constitution.md` and `architecture-map.md`'],
      output: [
        '`stories/<id>/technical-spec.md` (or `spec-tecnica.md`) with a `Discovery` section (files read and facts observed)',
        '`stories/<id>/handoff.yaml` in the Trailspec schema (phases with `allowed_files`, `acceptance_commands`, `quality_gates`, `documentation`)',
        'new architectural decisions only as quarantined proposals in the spec; nothing in `memory-bank/decisions/`',
        'read-only on the code repository',
      ],
      after: ['`trailspec validate stories/<id>` until it passes (schema and File-Affinity)'],
    },
    trailblazer: {
      before: ['`trailspec phase start` (shows the open phase and its scope)'],
      output: ['only the changes of the open phase (`.trailspec/current-task.yaml`), inside its scope', 'no refactoring outside the scope'],
      after: ['`trailspec phase check` (scope, acceptance criteria and secops)'],
    },
    sentinel: {
      before: ['read only `.trailspec/last-error.log` and `.trailspec/current-task.yaml`'],
      output: ['a surgical fix of the root cause of the recorded failure, inside the phase scope'],
      after: ['`trailspec phase check` (the circuit breaker caps the attempts; when it locks, stop and talk to the user)'],
    },
    warden: {
      before: ['`git diff` of what the phases changed', 'read `constitution.md`, `AGENTS.md` and the story acceptance criteria'],
      output: ['a strictly read-only review with a structured verdict: `APPROVED` or `CHANGES_REQUESTED` plus the findings'],
      after: ['`trailspec phase finish --review APPROVED` (or `CHANGES_REQUESTED`)'],
    },
    chronicler: {
      before: ['read the approved diff and the story `result.yaml`'],
      output: ['`docs/arch-changelog.md` updated', 'validated decisions promoted from quarantine to `memory-bank/decisions/` as ADRs (`trailspec adr`)'],
      after: ['`trailspec memory index` to reindex the memory'],
    },
  },
};

const KIND_LABEL: Record<'pt-BR' | 'en', Record<NonNullable<RoleRoute['kind']>, string>> = {
  'pt-BR': { subagent: 'subagente', skill: 'skill', command: 'comando', other: 'agente' },
  en: { subagent: 'subagent', skill: 'skill', command: 'command', other: 'agent' },
};

/** Frontmatter line (`description: ...`) of the original skill, so the activation triggers stay. */
function frontmatterLine(source: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(source.replace(/\r\n/g, '\n'));
  return match?.[1]?.trim();
}

/** The skill file that replaces the built-in one for a routed role. */
export function bridgeSkill(role: RoutableRole, route: RoleRoute, originalSource: string, lang: ContentLang): string {
  const contract = CONTRACTS[lang][role];
  const kind = KIND_LABEL[lang][route.kind ?? 'other'];
  const description = frontmatterLine(originalSource, 'description') ?? role;
  const plane = frontmatterLine(originalSource, 'plane');
  const mode = frontmatterLine(originalSource, 'mode');
  const list = (items: string[]): string => items.map((item) => `- ${item}`).join('\n');
  const front = ['---', `name: ${role}`, `description: ${description}`, ...(plane ? [`plane: ${plane}`] : []), ...(mode ? [`mode: ${mode}`] : []), '---'].join('\n');

  if (lang === 'en') {
    return `${front}

${ROUTE_MARKER}
# Skill: ${role} — handed to your agent

This Trailspec role is routed to **${route.agent}** (${kind}), an agent that already exists in this workspace. Use it instead of the built-in ${role}: do not redo its work with the default instructions.

## 1. Before delegating (deterministic, cheap)
${list(contract.before)}

Pass the result to **${route.agent}** as context, so it does not sweep the repository.

## 2. Delegate
Call **${route.agent}** (${kind}) with the task and that context. Follow its own method.

## 3. What the output must look like (Trailspec contract)
${list(contract.output)}

## 4. After it finishes
${list(contract.after)}

If a check fails, give the message back to **${route.agent}** to fix; do not bypass the check.
`;
  }
  return `${front}

${ROUTE_MARKER}
# Skill: ${role} — delegada ao seu agente

Este papel do Trailspec está roteado para **${route.agent}** (${kind}), um agente que já existe neste workspace. Use-o no lugar do ${role} embutido: não refaça o trabalho dele com as instruções padrão.

## 1. Antes de delegar (determinístico, barato)
${list(contract.before)}

Entregue o resultado a **${route.agent}** como contexto, para que ele não varra o repositório.

## 2. Delegue
Chame **${route.agent}** (${kind}) com a tarefa e esse contexto. Siga o método dele.

## 3. Como a saída precisa ficar (contrato do Trailspec)
${list(contract.output)}

## 4. Quando ele terminar
${list(contract.after)}

Se alguma conferência falhar, devolva a mensagem a **${route.agent}** para corrigir; não contorne a conferência.
`;
}

// ---------------------------------------------------------------------------
// Detection of agents the user already has
// ---------------------------------------------------------------------------

export interface DetectedAgent {
  name: string;
  kind: NonNullable<RoleRoute['kind']>;
  /** Where it was found, relative to the searched root (or `~/...` for user-level ones). */
  source: string;
  description?: string;
}

function readFrontmatterValue(file: string, key: string): string | undefined {
  try {
    const head = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n').slice(0, 40).join('\n');
    return frontmatterLine(head, key)?.replace(/^["']|["']$/g, '');
  } catch {
    return undefined;
  }
}

/** Agents and skills in the workspace (and the user's own folders) that Trailspec did not write. */
export function detectWorkspaceAgents(repoDir: string, options: { home?: string; trailspecSkills?: string[] } = {}): DetectedAgent[] {
  const home = options.home ?? os.homedir();
  const ours = new Set(options.trailspecSkills ?? ['navigator', 'cartographer', 'pathfinder', 'scout', 'surveyor', 'chronicler', 'trailblazer', 'warden', 'sentinel']);
  const found: DetectedAgent[] = [];
  const seen = new Set<string>();

  const add = (name: string, kind: DetectedAgent['kind'], file: string, label: string): void => {
    const key = `${kind}:${name}`;
    if (!name || ours.has(name) || seen.has(key)) return;
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(ROUTE_MARKER)) return;
    seen.add(key);
    const description = readFrontmatterValue(file, 'description');
    found.push({ name, kind, source: label, ...(description ? { description } : {}) });
  };

  const scanAgents = (dir: string, labelRoot: string): void => {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.md')) continue;
      const file = path.join(dir, entry);
      add(readFrontmatterValue(file, 'name') ?? entry.replace(/\.md$/, ''), 'subagent', file, `${labelRoot}/${entry}`);
    }
  };
  const scanSkills = (dir: string, labelRoot: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const file = path.join(dir, entry.name, 'SKILL.md');
        if (fs.existsSync(file)) add(readFrontmatterValue(file, 'name') ?? entry.name, 'skill', file, `${labelRoot}/${entry.name}/SKILL.md`);
      } else if (entry.name.endsWith('.md')) {
        const file = path.join(dir, entry.name);
        add(readFrontmatterValue(file, 'name') ?? entry.name.replace(/\.md$/, ''), 'skill', file, `${labelRoot}/${entry.name}`);
      }
    }
  };

  for (const [root, label] of [[repoDir, '.'], [home, '~']] as const) {
    scanAgents(path.join(root, '.claude', 'agents'), `${label}/.claude/agents`);
    scanAgents(path.join(root, '.opencode', 'agents'), `${label}/.opencode/agents`);
    scanAgents(path.join(root, '.opencode', 'agent'), `${label}/.opencode/agent`);
    scanSkills(path.join(root, '.claude', 'skills'), `${label}/.claude/skills`);
    scanSkills(path.join(root, '.opencode', 'skills'), `${label}/.opencode/skills`);
    scanSkills(path.join(root, '.agent', 'skills'), `${label}/.agent/skills`);
    scanSkills(path.join(root, '.agents', 'skills'), `${label}/.agents/skills`);
  }
  return found;
}
