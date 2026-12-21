import path from 'node:path';
import { colorLevel } from '../core/brand.js';
import { EVENT_STATUSES, appendEvent, type EventStatus } from '../core/events.js';
import { t } from '../core/i18n.js';
import { demoFlow, storyFlows, type StoryFlow } from '../core/monitor.js';
import { renderDashboard, renderOverview } from '../core/monitor-render.js';
import { planRepoFrom, resolveStoryFromCwd } from './phase.js';

export interface MonitorOptions {
  /** Short id (`001`), folder name or path. Without it: every story in progress. */
  story?: string;
  planRepo?: string;
  cwd?: string;
  /** Print one snapshot and exit (also the behavior without a terminal). */
  once?: boolean;
  json?: boolean;
  /** Made-up story that advances on its own, to preview the screen. */
  demo?: boolean;
  /** Which step of the demo a snapshot shows. */
  demoStep?: number;
  width?: number;
  color?: boolean;
}

function loadFlows(options: MonitorOptions): StoryFlow[] {
  if (options.demo) return [demoFlow(options.demoStep ?? 5)];
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const plan = planRepoFrom(cwd, options.planRepo);
  if (!plan) {
    throw new Error(t('Não achei o repositório de planejamento. Rode a partir dele (ou do repositório de código vinculado) ou use --plan-repo.'));
  }
  const only = options.story ? path.basename(resolveStoryFromCwd(options.story, cwd, options.planRepo)) : undefined;
  return storyFlows(plan, only);
}

/** One snapshot of the dashboard as text. */
export function snapshotMonitor(options: MonitorOptions): { flows: StoryFlow[]; lines: string[] } {
  const flows = loadFlows(options);
  const width = options.width ?? process.stdout.columns ?? 140;
  const color = options.color ?? colorLevel() > 0;
  if (flows.length === 1 || options.story) {
    return { flows, lines: flows.flatMap((f, i) => [...(i > 0 ? [''] : []), ...renderDashboard(f, { width, color })]) };
  }
  return { flows, lines: renderOverview(flows, { width, color }) };
}

const ESC = '\u001b';

/** `trailspec monitor [story]`: live dashboard in the terminal (or one snapshot / JSON). */
export async function executeMonitor(options: MonitorOptions): Promise<void> {
  if (options.json) {
    console.log(JSON.stringify(loadFlows(options), null, 2));
    return;
  }
  const interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY) && !options.once;
  if (!interactive) {
    console.log(snapshotMonitor(options).lines.join('\n'));
    return;
  }

  const footer = t('q sair · ←/→ trocar de história · o visão geral');
  let step = options.demoStep ?? 0;
  let index = 0;
  let overview = !options.story && !options.demo;
  const draw = (): void => {
    const flows = loadFlows({ ...options, demoStep: step });
    const width = process.stdout.columns ?? 120;
    const color = colorLevel() > 0;
    if (index >= flows.length) index = Math.max(0, flows.length - 1);
    const lines = overview && flows.length !== 1
      ? renderOverview(flows, { width, color, footer })
      : renderDashboard(flows[index]!, { width, color, footer: flows.length > 1 ? `${footer} (${index + 1}/${flows.length})` : footer });
    process.stdout.write(`${ESC}[H${lines.map((l) => `${l}${ESC}[K`).join('\n')}\n${ESC}[J`);
  };

  process.stdout.write(`${ESC}[?1049h${ESC}[?25l`);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  let timer: NodeJS.Timeout | undefined;
  let tick = 0;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      if (timer) clearInterval(timer);
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onKey);
      process.stdout.write(`${ESC}[?25h${ESC}[?1049l`);
      resolve();
    };
    const onKey = (key: string): void => {
      if (key === 'q' || key === '\u0003') return finish();
      const count = loadFlows({ ...options, demoStep: step }).length;
      if (key === `${ESC}[C` || key === '\t') {
        overview = false;
        index = count === 0 ? 0 : (index + 1) % count;
      } else if (key === `${ESC}[D`) {
        overview = false;
        index = count === 0 ? 0 : (index - 1 + count) % count;
      } else if (key === 'o') overview = true;
      draw();
    };
    stdin.on('data', onKey);
    draw();
    timer = setInterval(() => {
      tick += 1;
      if (options.demo && tick % 2 === 0) step += 1;
      draw();
    }, 1000);
  });
}

export interface EventOptions {
  story: string;
  target: string;
  status: string;
  repo?: string;
  agents?: number;
  attempt?: number;
  note?: string;
  planRepo?: string;
  cwd?: string;
}

/** `trailspec event <story> <target> <status>`: lets an orchestrator report what only it knows (PR, pipeline, subagents...). */
export function executeEvent(options: EventOptions): { story: string; file: string } {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  if (!EVENT_STATUSES.includes(options.status as EventStatus)) {
    throw new Error(t('Estado inválido: "{status}". Use: {known}.', { status: options.status, known: EVENT_STATUSES.join(', ') }));
  }
  const plan = planRepoFrom(cwd, options.planRepo);
  if (!plan) {
    throw new Error(t('Não achei o repositório de planejamento. Rode a partir dele (ou do repositório de código vinculado) ou use --plan-repo.'));
  }
  const story = path.basename(resolveStoryFromCwd(options.story, cwd, options.planRepo));
  appendEvent(plan, {
    story,
    target: options.target.trim(),
    status: options.status as EventStatus,
    source: 'external',
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.agents !== undefined ? { agents: options.agents } : {}),
    ...(options.attempt !== undefined ? { attempt: options.attempt } : {}),
    ...(options.note ? { note: options.note } : {}),
  });
  return { story, file: path.join(plan, '.trailspec', 'events.jsonl') };
}
