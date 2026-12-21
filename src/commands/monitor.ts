import path from 'node:path';
import { colorLevel } from '../core/brand.js';
import { EVENT_STATUSES, appendEvent, type EventStatus } from '../core/events.js';
import { t } from '../core/i18n.js';
import { ATTRIBUTION } from '../core/attribution.js';
import { storyFlows, type StoryFlow } from '../core/monitor.js';
import { registry } from '../core/extension-registry.js';
import { defaultDashboardRenderer, hitTest, nodeIds, type Hit, type Level } from '../core/monitor-render.js';
import { planRepoFrom, resolveStoryFromCwd } from './phase.js';

export interface MonitorOptions {
  /** Short id (`001`), folder name or path. Without it: every story in progress. */
  story?: string;
  planRepo?: string;
  cwd?: string;
  /** Print one snapshot and exit (also the behavior without a terminal). */
  once?: boolean;
  json?: boolean;
  width?: number;
  /** 0 none, 1 = 256 colors, 2 = truecolor. Default: what the terminal supports. */
  level?: Level;
  /** Block shown as focused in a snapshot. */
  focus?: string;
}

const renderer = (): typeof defaultDashboardRenderer => registry.dashboardRenderer() ?? defaultDashboardRenderer;

function loadFlows(options: MonitorOptions): StoryFlow[] {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const plan = planRepoFrom(cwd, options.planRepo);
  if (!plan) {
    throw new Error(t('Não achei o repositório de planejamento. Rode a partir dele (ou do repositório de código vinculado) ou use --plan-repo.'));
  }
  const only = options.story ? path.basename(resolveStoryFromCwd(options.story, cwd, options.planRepo)) : undefined;
  return storyFlows(plan, only);
}

/** Who makes Trailspec, under whatever renderer or theme is active: it is part of the interface, not of the theme. */
function attributionLines(level: Level): string[] {
  const text = level === 0 ? ATTRIBUTION.line : `\u001b[2m${ATTRIBUTION.line}\u001b[0m`;
  return ['', text];
}

/** One snapshot of the dashboard as text. */
export function snapshotMonitor(options: MonitorOptions): { flows: StoryFlow[]; lines: string[] } {
  const flows = loadFlows(options);
  const width = options.width ?? process.stdout.columns ?? 140;
  const level = options.level ?? (colorLevel() as Level);
  if (flows.length === 1 || options.story) {
    return { flows, lines: [...flows.flatMap((f, i) => [...(i > 0 ? [''] : []), ...renderer().dashboard(f, { width, level, focus: options.focus }).lines]), ...attributionLines(level)] };
  }
  return { flows, lines: [...renderer().overview(flows, { width, level }).lines, ...attributionLines(level)] };
}

const ESC = '\u001b';
// Mouse reporting: any-motion (hover) + SGR coordinates. Terminals that do not know it just ignore these.
const MOUSE_ON = `${ESC}[?1000h${ESC}[?1003h${ESC}[?1006h`;
const MOUSE_OFF = `${ESC}[?1006l${ESC}[?1003l${ESC}[?1000l`;
// eslint-disable-next-line no-control-regex
const MOUSE_SEQ = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;

/** Mouse events inside a chunk of terminal input, plus whatever keys remain. */
export function parseTerminalInput(chunk: string): { mouse: Array<{ x: number; y: number; move: boolean; press: boolean; button: number }>; keys: string } {
  const mouse: Array<{ x: number; y: number; move: boolean; press: boolean; button: number }> = [];
  const keys = chunk.replace(MOUSE_SEQ, (_all, b: string, x: string, y: string, kind: string) => {
    const code = Number(b);
    mouse.push({ x: Number(x) - 1, y: Number(y) - 1, move: (code & 32) !== 0, press: kind === 'M' && (code & 32) === 0 && (code & 3) === 0, button: code & 3 });
    return '';
  });
  return { mouse, keys };
}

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

  const footer = t('q sair · mouse ou ↑/↓ detalhes · ←/→ história · clique fixa · o visão geral');
  let index = 0;
  let overview = !options.story;
  let hover: string | undefined;
  let pinned: string | undefined;
  let hits: Hit[] = [];
  let flowsNow: StoryFlow[] = [];
  const focus = (): string | undefined => hover ?? pinned;

  const draw = (): void => {
    flowsNow = loadFlows(options);
    const width = process.stdout.columns ?? 120;
    const level = colorLevel() as Level;
    if (index >= flowsNow.length) index = Math.max(0, flowsNow.length - 1);
    const rendered =
      overview && flowsNow.length !== 1
        ? renderer().overview(flowsNow, { width, level, focus: focus(), footer })
        : renderer().dashboard(flowsNow[index]!, { width, level, focus: focus(), footer: flowsNow.length > 1 ? `${footer} (${index + 1}/${flowsNow.length})` : footer });
    hits = rendered.hits;
    process.stdout.write(`${ESC}[H${[...rendered.lines, ...attributionLines(level)].map((l) => `${l}${ESC}[K`).join('\n')}\n${ESC}[J`);
  };

  const order = (): string[] => (overview && flowsNow.length !== 1 ? flowsNow.map((f) => f.id) : flowsNow[index] ? nodeIds(flowsNow[index]!) : []);

  process.stdout.write(`${ESC}[?1049h${ESC}[?25l${MOUSE_ON}`);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      if (timer) clearInterval(timer);
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write(`${MOUSE_OFF}${ESC}[?25h${ESC}[?1049l`);
      resolve();
    };
    const onData = (chunk: string): void => {
      const { mouse, keys } = parseTerminalInput(chunk);
      let changed = false;
      for (const m of mouse) {
        const id = hitTest(hits, m.x, m.y);
        if (m.move && id !== hover) {
          hover = id;
          changed = true;
        }
        if (m.press) {
          if (overview && flowsNow.length !== 1 && id) {
            index = Math.max(0, flowsNow.findIndex((f) => f.id === id));
            overview = false;
            hover = undefined;
            pinned = undefined;
          } else {
            pinned = pinned === id ? undefined : id;
          }
          changed = true;
        }
      }
      for (const key of keys.match(/\u001b\[[A-D]|[^\u001b]|\u001b/g) ?? []) {
        if (key === 'q' || key === '\u0003') return finish();
        const count = flowsNow.length;
        if (key === `${ESC}[C` || key === '\t') {
          overview = false;
          index = count === 0 ? 0 : (index + 1) % count;
          pinned = hover = undefined;
        } else if (key === `${ESC}[D`) {
          overview = false;
          index = count === 0 ? 0 : (index - 1 + count) % count;
          pinned = hover = undefined;
        } else if (key === 'o') {
          overview = true;
          pinned = hover = undefined;
        } else if (key === `${ESC}[A` || key === `${ESC}[B`) {
          const ids = order();
          const at = ids.indexOf(focus() ?? '');
          const next = key === `${ESC}[B` ? (at + 1) % ids.length : (at <= 0 ? ids.length - 1 : at - 1);
          hover = undefined;
          pinned = ids[next];
        } else if (key === `${ESC}` || key === ' ') {
          hover = pinned = undefined;
        }
        changed = true;
      }
      if (changed) draw();
    };
    stdin.on('data', onData);
    draw();
    timer = setInterval(() => {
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
