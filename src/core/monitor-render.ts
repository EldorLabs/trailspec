import { t } from './i18n.js';
import type { FlowPhase, FlowStage, NodeState, StoryFlow } from './monitor.js';

/**
 * Terminal rendering of the story dashboard: a flow diagram (boxes and arrows, colored by state) with
 * the phase list and the latest activity below. Pure functions: the caller decides color and width.
 */
interface Style {
  fg?: number;
  bg?: number;
  bold?: boolean;
}
interface Cell {
  ch: string;
  style: Style;
}

const GLYPH: Record<NodeState, string> = { waiting: '◌', running: '●', done: '✔', failed: '✖' };
// 256-color palette: yellow = waiting, blue = running, green = done, red = failed / in correction.
const PALETTE: Record<NodeState, { fg: number; bg: number }> = {
  waiting: { fg: 220, bg: 58 },
  running: { fg: 39, bg: 24 },
  done: { fg: 41, bg: 22 },
  failed: { fg: 203, bg: 52 },
};
const MUTED: Style = { fg: 245 };
const TEXT = 252;

class Canvas {
  readonly rows: Cell[][] = [];
  constructor(readonly width: number, readonly height: number) {
    for (let y = 0; y < height; y++) this.rows.push(Array.from({ length: width }, () => ({ ch: ' ', style: {} })));
  }
  put(x: number, y: number, text: string, style: Style = {}): void {
    const row = this.rows[y];
    if (!row) return;
    [...text].forEach((ch, i) => {
      if (x + i >= 0 && x + i < this.width) row[x + i] = { ch, style };
    });
  }
  char(x: number, y: number): string {
    return this.rows[y]?.[x]?.ch ?? ' ';
  }
  lines(color: boolean): string[] {
    return this.rows.map((row) => {
      let out = '';
      let current = '';
      for (const cell of row) {
        const code = color ? sgr(cell.style) : '';
        if (code !== current) {
          out += code === '' ? '\u001b[0m' : `${current === '' ? '' : '\u001b[0m'}${code}`;
          current = code;
        }
        out += cell.ch;
      }
      if (current !== '') out += '\u001b[0m';
      return color ? out.replace(/(\u001b\[0m)? +$/, '$1').trimEnd() : out.trimEnd();
    });
  }
}

function sgr(style: Style): string {
  const parts: string[] = [];
  if (style.bold) parts.push('1');
  if (style.fg !== undefined) parts.push(`38;5;${style.fg}`);
  if (style.bg !== undefined) parts.push(`48;5;${style.bg}`);
  return parts.length === 0 ? '' : `\u001b[${parts.join(';')}m`;
}

/** Corner/junction character for a point where lines go up/down/left/right. */
function junction(u: boolean, d: boolean, l: boolean, r: boolean): string {
  const key = `${u ? 'u' : ''}${d ? 'd' : ''}${l ? 'l' : ''}${r ? 'r' : ''}`;
  const table: Record<string, string> = {
    ud: '│', lr: '─', dr: '╭', dl: '╮', ur: '╰', ul: '╯', udr: '├', udl: '┤', dlr: '┬', ulr: '┴', udlr: '┼',
  };
  return table[key] ?? ' ';
}

interface BoxSpec {
  label: string;
  state: NodeState;
  /** Drawn dimmed, as "nobody reported this yet". */
  muted?: boolean;
  badge?: number;
  attempt?: string;
}

function boxWidth(spec: BoxSpec): number {
  return [...spec.label].length + 6;
}

function drawBox(c: Canvas, x: number, y: number, w: number, spec: BoxSpec): void {
  const pal = PALETTE[spec.state];
  const border: Style = spec.muted ? MUTED : { fg: pal.fg, bg: pal.bg };
  const inner: Style = spec.muted ? MUTED : { fg: TEXT, bg: pal.bg };
  c.put(x, y, `╭${'─'.repeat(w - 2)}╮`, border);
  c.put(x, y + 2, `╰${'─'.repeat(w - 2)}╯`, border);
  c.put(x, y + 1, `│${' '.repeat(w - 2)}│`, border);
  const text = `${GLYPH[spec.state]} ${spec.label}`;
  const start = x + 1 + Math.max(1, Math.floor((w - 2 - [...text].length) / 2));
  c.put(x + 1, y + 1, ' '.repeat(w - 2), inner);
  c.put(start, y + 1, text, { ...inner, ...(spec.muted ? {} : { bold: spec.state === 'running' }) });
  if (spec.badge !== undefined && spec.badge > 0 && !spec.muted) {
    const tag = ` ×${spec.badge} `;
    c.put(x + w - 1 - [...tag].length, y, tag, { fg: 16, bg: pal.fg, bold: true });
  }
  if (spec.attempt && !spec.muted) c.put(x + 2, y, ` ${spec.attempt} `, { fg: pal.fg, bg: pal.bg });
}

const phaseLabel = (p: FlowPhase): string => (p.repo ? `${p.id} · ${p.repo}` : p.id);

function stageSpec(label: string, s: FlowStage | undefined, state: NodeState): BoxSpec {
  return { label, state, muted: s !== undefined && !s.reported };
}

/** The flow diagram as lines of text (colored when `color`), or `undefined` when it does not fit `width`. */
export function renderFlow(flow: StoryFlow, options: { width: number; color: boolean }): string[] | undefined {
  return drawFlow(flow, options, false) ?? drawFlow(flow, options, true);
}

function drawFlow(flow: StoryFlow, options: { width: number; color: boolean }, compact: boolean): string[] | undefined {
  const phases = flow.phases;
  const n = Math.max(1, phases.length);
  const labels = compact
    ? { neg: t('Negócio'), tec: t('Técnico'), impl: t('Impl.'), docs: t('Docs'), pr: t('PR'), end: t('FIM') }
    : { neg: t('Ref. Negocial'), tec: t('Ref. Técnico'), impl: t('Implementação'), docs: t('Documentação'), pr: t('PR'), end: t('FIM') };
  const neg: BoxSpec = { label: labels.neg, state: flow.business };
  const tec: BoxSpec = { label: labels.tec, state: flow.technical };
  const impl: BoxSpec = { label: labels.impl, state: flow.implementation };
  const docs = stageSpec(labels.docs, flow.docs, flow.docs.state);
  const pr = stageSpec(labels.pr, flow.pr, flow.pr.state);
  const end: BoxSpec = { label: labels.end, state: flow.end, muted: flow.end !== 'done' };

  const phaseSpecs: BoxSpec[] = phases.map((p) => ({
    label: phaseLabel(p),
    state: p.state,
    ...(p.agents !== undefined && p.agents > 1 ? { badge: p.agents } : {}),
    ...(p.state === 'failed' && p.attempt !== undefined && p.max ? { attempt: `${p.attempt}/${p.max}` } : {}),
  }));
  const phaseW = phases.length === 0 ? 0 : Math.max(...phaseSpecs.map(boxWidth));

  const GAP = compact ? 3 : 4;
  const FAN = 5;
  const MERGE = 6;
  const x = { neg: 0, tec: 0, impl: 0, fan: 0, ph: 0, merge: 0, docs: 0, pr: 0, end: 0 };
  x.tec = x.neg + boxWidth(neg) + GAP;
  x.impl = x.tec + boxWidth(tec) + GAP;
  x.fan = x.impl + boxWidth(impl);
  x.ph = x.fan + FAN;
  x.merge = x.ph + phaseW;
  x.docs = x.merge + MERGE;
  x.pr = x.docs + boxWidth(docs) + GAP;
  x.end = x.pr + boxWidth(pr) + GAP;
  const total = x.end + boxWidth(end);
  if (total > options.width) return undefined;

  const stackH = n * 3;
  const yc = Math.floor(stackH / 2);
  const height = Math.max(stackH, yc + 4);
  const c = new Canvas(total, height);
  const line: Style = { fg: 244 };
  const mainY = yc - 1;

  drawBox(c, x.neg, mainY, boxWidth(neg), neg);
  drawBox(c, x.tec, mainY, boxWidth(tec), tec);
  drawBox(c, x.impl, mainY, boxWidth(impl), impl);
  const arrow = (from: number, to: number, y: number): void => {
    c.put(from, y, `${'─'.repeat(Math.max(0, to - from - 1))}▶`, line);
  };
  arrow(x.neg + boxWidth(neg), x.tec, yc);
  arrow(x.tec + boxWidth(tec), x.impl, yc);

  // fan-out from "Implementação" to the phases, and the merge into "Documentação"
  const mids = phases.map((_, i) => 1 + i * 3);
  const barF = x.fan + 2;
  const barM = x.merge + 2;
  if (phases.length === 0) {
    arrow(x.fan, x.docs, yc);
  } else {
    phases.forEach((p, i) => {
      const y = i * 3;
      drawBox(c, x.ph, y, phaseW, phaseSpecs[i]!);
      c.put(barF + 1, mids[i]!, `─▶`, line);
      c.put(x.ph + phaseW, mids[i]!, '──', line);
    });
    c.put(x.fan, yc, '──', line);
    const first = mids[0]!;
    const last = mids[mids.length - 1]!;
    for (let y = first; y <= last; y++) {
      const isMid = mids.includes(y);
      const u = y > first;
      const d = y < last;
      c.put(barF, y, junction(u, d, y === yc, isMid), line);
      c.put(barM, y, junction(u, d, isMid, y === yc), line);
    }
    if (yc < first || yc > last) {
      c.put(barF, yc, '─', line);
    }
    c.put(x.merge + 2 + 1, yc, `${'─'.repeat(MERGE - 4)}▶`, line);
  }
  drawBox(c, x.docs, mainY, boxWidth(docs), docs);
  drawBox(c, x.pr, mainY, boxWidth(pr), pr);
  drawBox(c, x.end, mainY, boxWidth(end), end);
  arrow(x.docs + boxWidth(docs), x.pr, yc);
  arrow(x.pr + boxWidth(pr), x.end, yc);

  // correction loop: PR -> Correção -> Documentação (back to the start of the delivery)
  const dCenter = x.docs + Math.floor(boxWidth(docs) / 2);
  const pCenter = x.pr + Math.floor(boxWidth(pr) / 2);
  const cy = mainY + 3;
  const corr = flow.correction;
  const muted = !corr.reported;
  const cStyle: Style = muted ? MUTED : { fg: PALETTE[corr.state].fg };
  c.put(dCenter, cy, '▲', cStyle);
  c.put(pCenter, cy, '│', cStyle);
  const span = pCenter - dCenter - 1;
  let text = ` ${muted ? '◌' : GLYPH[corr.state]} ${t('Correção')}${corr.note && !muted ? `: ${corr.note}` : ''} `;
  if ([...text].length > span) text = `${[...text].slice(0, Math.max(0, span - 2)).join('').trimEnd()}… `;
  c.put(dCenter, cy + 1, `└${'─'.repeat(pCenter - dCenter - 1)}┘`, cStyle);
  const at = dCenter + 1 + Math.max(0, Math.floor((pCenter - dCenter - 1 - [...text].length) / 2));
  c.put(at, cy + 1, text, muted ? MUTED : { fg: TEXT, bg: PALETTE[corr.state].bg, bold: corr.state === 'failed' });
  return c.lines(options.color);
}

const STATE_TEXT = (): Record<NodeState, string> => ({
  waiting: t('aguardando'),
  running: t('executando'),
  done: t('concluída'),
  failed: t('falhou / em correção'),
});

function paint(text: string, state: NodeState, color: boolean): string {
  return color ? `\u001b[38;5;${PALETTE[state].fg}m${text}\u001b[0m` : text;
}

function dimText(text: string, color: boolean): string {
  return color ? `\u001b[38;5;245m${text}\u001b[0m` : text;
}

/** Vertical fallback for narrow terminals: one line per node. */
function renderFlowList(flow: StoryFlow, color: boolean): string[] {
  const rows: Array<[string, NodeState, boolean]> = [
    [t('Ref. Negocial'), flow.business, false],
    [t('Ref. Técnico'), flow.technical, false],
    [t('Implementação'), flow.implementation, false],
    ...flow.phases.map((p): [string, NodeState, boolean] => [`  ${phaseLabel(p)}${p.agents && p.agents > 1 ? ` ×${p.agents}` : ''}`, p.state, false]),
    [t('Documentação'), flow.docs.state, !flow.docs.reported],
    [t('PR'), flow.pr.state, !flow.pr.reported],
    ...(flow.correction.reported ? [[t('Correção'), flow.correction.state, false] as [string, NodeState, boolean]] : []),
    [t('FIM'), flow.end, flow.end !== 'done'],
  ];
  return rows.map(([label, state, muted]) => (muted ? dimText(`◌ ${label}`, color) : paint(`${GLYPH[state]} ${label}`, state, color)));
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 8);
}

function overall(flow: StoryFlow): { text: string; state: NodeState } {
  if (flow.end === 'done') return { text: t('concluída'), state: 'done' };
  if (flow.phases.some((p) => p.state === 'failed') || flow.correction.state === 'failed') return { text: t('em correção'), state: 'failed' };
  if (flow.phases.some((p) => p.state === 'running') || flow.pr.state === 'running' || flow.docs.state === 'running') return { text: t('em execução'), state: 'running' };
  return { text: t('aguardando'), state: 'waiting' };
}

export interface DashboardOptions {
  width: number;
  color: boolean;
  /** Footer with the keys (live mode only). */
  footer?: string;
}

/** The whole dashboard of one story. */
export function renderDashboard(flow: StoryFlow, options: DashboardOptions): string[] {
  const { color } = options;
  const out: string[] = [];
  const state = overall(flow);
  const head = `${color ? '\u001b[1m' : ''}TRAILSPEC${color ? '\u001b[0m' : ''} · ${flow.shortId} ${flow.title}`;
  out.push(`${head}   ${paint(`${GLYPH[state.state]} ${state.text}`, state.state, color)}`);
  out.push('');
  out.push(...(renderFlow(flow, { width: options.width, color }) ?? renderFlowList(flow, color)));
  out.push('');

  const done = flow.phases.filter((p) => p.state === 'done').length;
  const retries = flow.phases.reduce((sum, p) => sum + Math.max(0, (p.attempt ?? 1) - 1), 0);
  const subagents = flow.phases.filter((p) => p.state === 'running').reduce((sum, p) => sum + (p.agents ?? 1), 0);
  out.push(
    [
      `${t('fases')} ${done}/${flow.phases.length}`,
      `${t('repositórios')} ${flow.repos.length > 0 ? flow.repos.join(', ') : '-'}`,
      `${t('fases em paralelo')} ${flow.parallel}`,
      `${t('subagentes')} ${subagents}`,
      `${t('retentativas')} ${retries}`,
    ].join('   ·   ')
  );

  if (flow.phases.length > 0) {
    out.push('');
    const names = STATE_TEXT();
    const width = Math.max(...flow.phases.map((p) => phaseLabel(p).length));
    for (const p of flow.phases) {
      const extra = [
        p.agents && p.agents > 1 ? `×${p.agents} ${t('subagentes')}` : '',
        p.attempt !== undefined && p.state !== 'waiting' ? `${t('tentativa')} ${p.attempt}${p.max ? `/${p.max}` : ''}` : '',
        p.state === 'waiting' && p.dependsOn.length > 0 ? `${t('espera')} ${p.dependsOn.join(', ')}` : '',
        p.note ?? '',
      ].filter(Boolean).join(' · ');
      out.push(`${paint(GLYPH[p.state], p.state, color)} ${phaseLabel(p).padEnd(width)}  ${p.name.padEnd(22)} ${paint(names[p.state].padEnd(22), p.state, color)} ${dimText(extra, color)}`.trimEnd());
    }
  }

  if (flow.recent.length > 0) {
    out.push('');
    out.push(dimText(t('Atividade'), color));
    for (const e of flow.recent.slice(0, 6)) {
      const who = [e.repo, e.target].filter(Boolean).join(' · ');
      out.push(`${dimText(clock(e.ts), color)}  ${paint(GLYPH[e.status], e.status, color)} ${who}${e.note ? dimText(` — ${e.note}`, color) : ''}`);
    }
  }
  if (options.footer) {
    out.push('');
    out.push(dimText(options.footer, color));
  }
  return out;
}

/** One line per story, with a progress bar, for `trailspec monitor` without an id. */
export function renderOverview(flows: StoryFlow[], options: { width: number; color: boolean; footer?: string }): string[] {
  const out: string[] = [`${options.color ? '\u001b[1m' : ''}TRAILSPEC${options.color ? '\u001b[0m' : ''} · ${t('histórias em andamento')}`, ''];
  if (flows.length === 0) out.push(dimText(t('Nenhuma história em andamento.'), options.color));
  for (const f of flows) {
    const total = f.phases.length;
    const done = f.phases.filter((p) => p.state === 'done').length;
    const filled = total === 0 ? 0 : Math.round((done / total) * 16);
    const bar = `${'█'.repeat(filled)}${'░'.repeat(16 - filled)}`;
    const state = overall(f);
    out.push(`${f.shortId}  ${f.title.padEnd(28).slice(0, 28)}  ${paint(bar, state.state, options.color)}  ${done}/${total}  ${paint(`${GLYPH[state.state]} ${state.text}`, state.state, options.color)}`);
  }
  if (options.footer) out.push('', dimText(options.footer, options.color));
  return out;
}
