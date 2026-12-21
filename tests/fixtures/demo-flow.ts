import type { EventStatus, TrailspecEvent } from '../../src/core/events.js';
import type { FlowPhase, NodeState, StoryFlow } from '../../src/core/monitor.js';

// Test fixture: a made-up story that advances with `step` (0..9), to exercise the dashboard renderer.
export function demoFlow(step: number): StoryFlow {
  const s = ((step % 10) + 10) % 10;
  const at = (from: number, to: number): NodeState => (s < from ? 'waiting' : s < to ? 'running' : 'done');
  const phase = (id: string, name: string, repo: string, from: number, to: number, deps: string[], extra: Partial<FlowPhase> = {}): FlowPhase => ({
    id,
    name,
    repo,
    state: at(from, to),
    dependsOn: deps,
    ...extra,
  });
  const phases: FlowPhase[] = [
    phase('phase-1', 'Domínio', 'api', 2, 4, [], { agents: s >= 2 && s < 4 ? 2 : undefined } as Partial<FlowPhase>),
    phase('phase-2', 'Endpoints', 'api', 4, 7, ['phase-1'], s >= 4 && s < 7 ? { agents: 3, attempt: s === 5 ? 2 : 1, max: 4 } : {}),
    phase('phase-3', 'Tela do cupom', 'web', 4, 6, ['phase-1'], s >= 4 && s < 6 ? { agents: 1 } : {}),
    phase('phase-4', 'Testes de tela', 'web', 6, 7, ['phase-3']),
  ].map((p) => {
    const clean = { ...p } as FlowPhase;
    if (clean.agents === undefined) delete (clean as Partial<FlowPhase>).agents;
    if (s === 5 && p.id === 'phase-2') clean.state = 'failed';
    return clean;
  });
  const implementation: NodeState = s < 2 ? 'waiting' : s < 7 ? 'running' : 'done';
  const prState: NodeState = s < 8 ? 'waiting' : s === 8 ? 'running' : 'done';
  return {
    id: '001-cupom-de-desconto',
    shortId: '001',
    title: 'Cupom de desconto',
    business: 'done',
    technical: s < 1 ? 'running' : 'done',
    implementation,
    phases,
    docs: { id: 'docs', label: 'Documentação', state: s < 7 ? 'waiting' : s === 7 ? 'running' : 'done', reported: s >= 7 },
    pr: { id: 'pr', label: 'PR', state: prState, reported: s >= 8 },
    correction: { id: 'correction', label: 'Correção', state: s === 5 ? 'failed' : 'waiting', reported: s === 5, ...(s === 5 ? { note: 'check falhou: 2 testes' } : {}) },
    end: s >= 9 ? 'done' : 'waiting',
    parallel: phases.filter((p) => p.state === 'running').length,
    repos: ['api', 'web'],
    recent: demoRecent(s),
  };
}

function demoRecent(step: number): TrailspecEvent[] {
  const base = Date.parse('2026-12-21T10:00:00Z');
  const all: Array<[number, string, string, EventStatus, string?]> = [
    [2, 'api', 'phase-1', 'running'],
    [4, 'api', 'phase-1', 'done'],
    [4, 'api', 'phase-2', 'running'],
    [4, 'web', 'phase-3', 'running'],
    [5, 'api', 'phase-2', 'failed', 'check falhou: 2 testes'],
    [6, 'api', 'phase-2', 'running'],
    [6, 'web', 'phase-4', 'running'],
    [7, 'api', 'docs', 'running'],
    [8, 'api', 'pr', 'running', 'pipeline rodando'],
  ];
  return all
    .filter(([at]) => at <= step)
    .map(([at, repo, target, status, note], i): TrailspecEvent => ({
      ts: new Date(base + (at * 60 + i) * 1000).toISOString(),
      story: '001-cupom-de-desconto',
      target,
      status,
      repo,
      source: 'trailspec',
      ...(note ? { note } : {}),
    }))
    .reverse()
    .slice(0, 8);
}
