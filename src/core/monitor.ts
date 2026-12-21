import fs from 'node:fs';
import path from 'node:path';
import type { FlowProvider } from './contracts.js';
import { registry } from './extension-registry.js';
import { t } from './i18n.js';
import { readEvents, type EventStatus, type TrailspecEvent } from './events.js';
import { parseAndValidateHandoff } from './handoff-validator.js';
import { detectStoryStatus, listStories } from './story-stage.js';

/** Visual state of a node: waiting (yellow), running (blue), done (green), failed / in correction (red). */
export type NodeState = EventStatus;

export interface FlowPhase {
  id: string;
  name: string;
  repo?: string;
  state: NodeState;
  /** Subagents working in parallel on this phase (badge), when someone reported it. */
  agents?: number;
  attempt?: number;
  max?: number;
  note?: string;
  dependsOn: string[];
  /** When the last event about this phase happened. */
  updatedAt?: string;
}

export interface FlowStage {
  id: 'docs' | 'pr' | 'correction';
  label: string;
  state: NodeState;
  /** False when nobody reported it: the node is drawn dimmed, as "not started". */
  reported: boolean;
  note?: string;
  updatedAt?: string;
}

export interface StoryFlow {
  /** Folder name (`001-cupom`). */
  id: string;
  /** Short id (`001`). */
  shortId: string;
  title: string;
  business: NodeState;
  /** Short remark shown on hover (e.g. open blocking questions). */
  businessNote?: string;
  technical: NodeState;
  implementation: NodeState;
  phases: FlowPhase[];
  docs: FlowStage;
  pr: FlowStage;
  correction: FlowStage;
  end: NodeState;
  /** Phases running at the same time. */
  parallel: number;
  repos: string[];
  recent: TrailspecEvent[];
  updatedAt?: string;
}

const LAST_LABEL: Record<FlowStage['id'], string> = { docs: 'Documentação', pr: 'PR', correction: 'Correção' };

function lastBy<T>(items: T[], key: (item: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) map.set(key(item), item);
  return map;
}

function stage(id: FlowStage['id'], events: TrailspecEvent[], fallback?: NodeState): FlowStage {
  const last = [...events].reverse().find((e) => e.target === id);
  return {
    id,
    label: LAST_LABEL[id],
    state: last?.status ?? fallback ?? 'waiting',
    reported: last !== undefined || fallback !== undefined,
    ...(last?.note ? { note: last.note } : {}),
    ...(last ? { updatedAt: last.ts } : {}),
  };
}

/** Everything the dashboard shows about one story, from its artifacts and the event log. */
export function buildStoryFlow(planRepo: string, storyDir: string): StoryFlow {
  const status = detectStoryStatus(storyDir);
  const events = readEvents(planRepo, status.id);
  const completed = status.stage === 'completed';

  let handoffPhases: Array<{ id: string; name: string; repo?: string; depends_on?: string[] }> = [];
  try {
    handoffPhases = parseAndValidateHandoff(path.join(storyDir, 'handoff.yaml')).phases;
  } catch {
    /* no handoff yet (or invalid): the flow shows only the refinement stages */
  }
  const phaseEvents = lastBy(events.filter((e) => handoffPhases.some((p) => p.id === e.target)), (e) => e.target);
  const phases: FlowPhase[] = handoffPhases.map((p) => {
    const e = phaseEvents.get(p.id);
    const state: NodeState = completed ? 'done' : (e?.status ?? 'waiting');
    return {
      id: p.id,
      name: p.name,
      ...((p.repo ?? e?.repo) ? { repo: (p.repo ?? e?.repo)! } : {}),
      state,
      ...(e?.agents !== undefined ? { agents: e.agents } : {}),
      ...(e?.attempt !== undefined ? { attempt: e.attempt } : {}),
      ...(e?.max !== undefined ? { max: e.max } : {}),
      ...(e?.note ? { note: e.note } : {}),
      dependsOn: p.depends_on ?? [],
      ...(e ? { updatedAt: e.ts } : {}),
    };
  });

  const businessReady = status.hasTechnicalSpec || status.hasHandoff || ['ready-for-tech', 'ready', 'approved', 'done', 'completed'].includes(status.specStatus ?? '');
  const business: NodeState = businessReady ? 'done' : status.hasBusinessSpec ? (status.blockingQuestions > 0 ? 'waiting' : 'running') : 'waiting';
  const technical: NodeState = status.hasHandoff ? 'done' : status.hasTechnicalSpec ? 'running' : 'waiting';

  let implementation: NodeState = 'waiting';
  if (phases.length > 0) {
    if (phases.every((p) => p.state === 'done')) implementation = 'done';
    else if (phases.some((p) => p.state === 'running')) implementation = 'running';
    else if (phases.some((p) => p.state === 'failed')) implementation = 'failed';
    else if (phases.some((p) => p.state === 'done')) implementation = 'running';
  }

  const docs = stage('docs', events, completed ? 'done' : undefined);
  const pr = stage('pr', events);
  const ci = [...events].reverse().find((e) => e.target === 'ci');
  const correctionEvent = stage('correction', events);
  // A failed PR or pipeline is a correction cycle even if nobody reported "correction".
  const failedAfterPr = pr.state === 'failed' || ci?.status === 'failed';
  const correction: FlowStage = correctionEvent.reported
    ? correctionEvent
    : { ...correctionEvent, state: failedAfterPr ? 'failed' : 'waiting', reported: failedAfterPr, ...(ci?.note ? { note: ci.note } : {}) };

  const prDone = !pr.reported || pr.state === 'done';
  const end: NodeState = completed && prDone ? 'done' : 'waiting';
  const repos = [...new Set(phases.map((p) => p.repo).filter((r): r is string => Boolean(r)))];
  const shortId = status.id.split('-')[0] ?? status.id;

  return {
    id: status.id,
    shortId,
    title: status.title ?? status.id.replace(/^\d+-/, '').replace(/-/g, ' '),
    business,
    ...(status.blockingQuestions > 0 ? { businessNote: t('{n} pergunta(s) bloqueante(s) aberta(s)', { n: status.blockingQuestions }) } : {}),
    technical,
    implementation,
    phases,
    docs,
    pr,
    correction,
    end,
    parallel: phases.filter((p) => p.state === 'running').length,
    repos,
    recent: events.slice(-8).reverse(),
    ...(events.length > 0 ? { updatedAt: events[events.length - 1]!.ts } : {}),
  };
}

/** Stories worth watching: everything not completed, plus the one asked for. */
export function monitorStories(planRepo: string, only?: string): string[] {
  const all = listStories(planRepo);
  const chosen = only ? all.filter((s) => s.id === only) : all.filter((s) => s.stage !== 'completed');
  return chosen.map((s) => s.dir);
}

/** Built-in provider: stories from the plan's files plus the event store. */
export const defaultFlowProvider: FlowProvider = {
  flows(planRepo, only) {
    return monitorStories(planRepo, only)
      .filter((d) => fs.existsSync(d))
      .map((d) => buildStoryFlow(planRepo, d));
  },
};

export function storyFlows(planRepo: string, only?: string): StoryFlow[] {
  return (registry.flowProvider() ?? defaultFlowProvider).flows(planRepo, only);
}
