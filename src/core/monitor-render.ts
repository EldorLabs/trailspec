import type { BorderSet, DashboardRenderer, DashboardTheme } from './contracts.js';
import { registry } from './extension-registry.js';
import { t } from './i18n.js';
import type { FlowPhase, FlowStage, NodeState, StoryFlow } from './monitor.js';

/**
 * Terminal rendering of the story dashboard. No filled backgrounds: every block is an outline whose
 * color AND line style tell the state (so it also reads without color):
 *   waiting  amber  dashed      running  sky blue  heavy      done  emerald  thin      failed  coral  heavy dotted
 * The Trailspec brand red is used only for the chrome (mark, title, accents), never for a state.
 * Functions are pure: the caller passes the color level (0 none, 1 = 256 colors, 2 = truecolor).
 */
export type Level = 0 | 1 | 2;
type RGB = [number, number, number];

interface Style {
  fg?: RGB;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  /** Only for the tiny count badge. */
  bg?: RGB;
}
interface Cell {
  ch: string;
  style: Style;
}

export interface Hit {
  id: string;
  x0: number;
  y0: number;
  /** Exclusive. */
  x1: number;
  y1: number;
}
export interface Rendered {
  lines: string[];
  hits: Hit[];
}

/** Built-in look. A fork changes it with `setTheme` (a partial theme merged over this one). */
export const DEFAULT_THEME: DashboardTheme = {
  brandName: 'trailspec',
  mark: '●──●──◆',
  brand: { deep: [0x8e, 0x1a, 0x31], mid: [0xb8, 0x21, 0x3d], light: [0xd4, 0x2c, 0x49] },
  muted: [122, 122, 130],
  line: [88, 88, 98],
  focusBorder: { tl: '╔', tr: '╗', bl: '╚', br: '╝', h: '═', v: '║' },
  states: {
    waiting: { color: [245, 185, 66], glyph: '◌', border: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '╌', v: '┆' } },
    running: { color: [76, 201, 240], glyph: '●', border: { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃' } },
    done: { color: [46, 194, 126], glyph: '✔', border: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' } },
    failed: { color: [255, 107, 129], glyph: '✖', border: { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '┅', v: '┇' } },
  },
};

function mergeTheme(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !base || typeof base !== 'object' || Array.isArray(base)) return patch;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) out[k] = mergeTheme(out[k], v);
  return out;
}

/** The theme in force: the default with whatever extensions registered over it. */
export function currentTheme(): DashboardTheme {
  return mergeTheme(DEFAULT_THEME, registry.theme()) as DashboardTheme;
}

// The active theme, applied once at the start of each render (rendering is synchronous).
let GLYPH: Record<NodeState, string> = { waiting: '', running: '', done: '', failed: '' };
let COLOR: Record<NodeState, RGB> = { waiting: [0, 0, 0], running: [0, 0, 0], done: [0, 0, 0], failed: [0, 0, 0] };
let BRAND_DEEP: RGB = [0, 0, 0];
let BRAND_MID: RGB = [0, 0, 0];
let BRAND_LIGHT: RGB = [0, 0, 0];
let MUTED: RGB = [0, 0, 0];
let LINE: RGB = [0, 0, 0];
let BORDERS: Record<'done' | 'waiting' | 'running' | 'failed' | 'focus' | 'muted', Border> = {} as never;
let BRAND_NAME = '';
let MARK = '';

type Border = BorderSet;

function applyTheme(): void {
  const th = currentTheme();
  const states = ['waiting', 'running', 'done', 'failed'] as const;
  GLYPH = Object.fromEntries(states.map((k) => [k, th.states[k].glyph])) as Record<NodeState, string>;
  COLOR = Object.fromEntries(states.map((k) => [k, th.states[k].color])) as Record<NodeState, RGB>;
  [BRAND_DEEP, BRAND_MID, BRAND_LIGHT] = [th.brand.deep, th.brand.mid, th.brand.light];
  MUTED = th.muted;
  LINE = th.line;
  BORDERS = { done: th.states.done.border, waiting: th.states.waiting.border, running: th.states.running.border, failed: th.states.failed.border, focus: th.focusBorder, muted: th.states.waiting.border };
  BRAND_NAME = th.brandName;
  MARK = th.mark;
}

function to256([r, g, b]: RGB): number {
  const c = (v: number): number => Math.round((v / 255) * 5);
  return 16 + 36 * c(r) + 6 * c(g) + c(b);
}

function sgr(style: Style, level: Level): string {
  if (level === 0) return '';
  const parts: string[] = [];
  if (style.bold) parts.push('1');
  if (style.dim) parts.push('2');
  if (style.underline) parts.push('4');
  const col = (rgb: RGB, base: 38 | 48): string => (level === 2 ? `${base};2;${rgb[0]};${rgb[1]};${rgb[2]}` : `${base};5;${to256(rgb)}`);
  if (style.fg) parts.push(col(style.fg, 38));
  if (style.bg) parts.push(col(style.bg, 48));
  return parts.length === 0 ? '' : `\u001b[${parts.join(';')}m`;
}

function paint(text: string, style: Style, level: Level): string {
  const code = sgr(style, level);
  return code === '' ? text : `${code}${text}\u001b[0m`;
}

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
  lines(level: Level): string[] {
    return this.rows.map((row) => {
      let end = row.length;
      while (end > 0 && row[end - 1]!.ch === ' ') end--;
      let out = '';
      let current = '';
      for (let i = 0; i < end; i++) {
        const cell = row[i]!;
        const code = sgr(cell.style, level);
        if (code !== current) {
          out += current !== '' ? '\u001b[0m' : '';
          out += code;
          current = code;
        }
        out += cell.ch;
      }
      return current !== '' ? `${out}\u001b[0m` : out;
    });
  }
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
  id: string;
  label: string;
  state: NodeState;
  /** Drawn grey and dashed, as "nobody reported this yet". */
  muted?: boolean;
  badge?: number;
  attempt?: string;
  focus?: boolean;
}

const boxWidth = (spec: BoxSpec): number => [...spec.label].length + 6;

function drawBox(c: Canvas, x: number, y: number, w: number, spec: BoxSpec): void {
  const color = spec.muted ? MUTED : COLOR[spec.state];
  const b = spec.focus ? BORDERS.focus : spec.muted ? BORDERS.muted : BORDERS[spec.state];
  const edge: Style = { fg: color, ...(spec.focus ? { bold: true } : {}) };
  c.put(x, y, `${b.tl}${b.h.repeat(w - 2)}${b.tr}`, edge);
  c.put(x, y + 1, b.v, edge);
  c.put(x + w - 1, y + 1, b.v, edge);
  c.put(x, y + 2, `${b.bl}${b.h.repeat(w - 2)}${b.br}`, edge);
  const glyph = spec.muted ? '◌' : GLYPH[spec.state];
  const text = `${glyph} ${spec.label}`;
  const start = x + 1 + Math.max(1, Math.floor((w - 2 - [...text].length) / 2));
  c.put(start, y + 1, glyph, { fg: color, bold: true });
  c.put(start + 2, y + 1, spec.label, spec.muted ? { fg: MUTED } : { bold: spec.state === 'running' || spec.focus === true });
  if (spec.badge !== undefined && spec.badge > 0 && !spec.muted) {
    const tag = ` ×${spec.badge} `;
    c.put(x + w - 1 - [...tag].length, y, tag, { fg: [20, 20, 24], bg: color, bold: true });
  }
  if (spec.attempt && !spec.muted) c.put(x + 2, y, ` ${spec.attempt} `, { fg: color, bold: true });
}

const phaseLabel = (p: FlowPhase): string => (p.repo ? `${p.id} · ${p.repo}` : p.id);

/** Focusable blocks, in reading order (for ↑/↓). */
export function nodeIds(flow: StoryFlow): string[] {
  return ['business', 'technical', 'implementation', ...flow.phases.map((p) => p.id), 'docs', 'pr', 'correction', 'end'];
}

function drawFlow(flow: StoryFlow, options: { width: number; level: Level; focus?: string | undefined }, compact: boolean): Rendered | undefined {
  const phases = flow.phases;
  const n = Math.max(1, phases.length);
  const focus = options.focus;
  const labels = compact
    ? { neg: t('Negócio'), tec: t('Técnico'), impl: t('Impl.'), docs: t('Docs'), pr: t('PR'), end: t('FIM') }
    : { neg: t('Ref. Negocial'), tec: t('Ref. Técnico'), impl: t('Implementação'), docs: t('Documentação'), pr: t('PR'), end: t('FIM') };
  const spec = (id: string, label: string, state: NodeState, extra: Partial<BoxSpec> = {}): BoxSpec => ({ id, label, state, focus: focus === id, ...extra });
  const neg = spec('business', labels.neg, flow.business);
  const tec = spec('technical', labels.tec, flow.technical);
  const impl = spec('implementation', labels.impl, flow.implementation);
  const docs = spec('docs', labels.docs, flow.docs.state, { muted: !flow.docs.reported });
  const pr = spec('pr', labels.pr, flow.pr.state, { muted: !flow.pr.reported });
  const end = spec('end', labels.end, flow.end, { muted: flow.end !== 'done' });
  const phaseSpecs = phases.map((p) =>
    spec(p.id, phaseLabel(p), p.state, {
      ...(p.agents !== undefined && p.agents > 1 ? { badge: p.agents } : {}),
      ...(p.state === 'failed' && p.attempt !== undefined && p.max ? { attempt: `${p.attempt}/${p.max}` } : {}),
    })
  );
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
  const hits: Hit[] = [];
  const mainY = yc - 1;
  const box = (x0: number, y0: number, w: number, s: BoxSpec): void => {
    drawBox(c, x0, y0, w, s);
    hits.push({ id: s.id, x0, y0, x1: x0 + w, y1: y0 + 3 });
  };
  // Lines take the color of the block they leave: green once it is done, grey before that.
  const wire = (state: NodeState): Style => (state === 'done' ? { fg: COLOR.done } : { fg: LINE });
  const arrow = (from: number, to: number, y: number, state: NodeState): void => {
    c.put(from, y, `${'─'.repeat(Math.max(0, to - from - 1))}▶`, wire(state));
  };

  box(x.neg, mainY, boxWidth(neg), neg);
  box(x.tec, mainY, boxWidth(tec), tec);
  box(x.impl, mainY, boxWidth(impl), impl);
  arrow(x.neg + boxWidth(neg), x.tec, yc, flow.business);
  arrow(x.tec + boxWidth(tec), x.impl, yc, flow.technical);

  const mids = phases.map((_, i) => 1 + i * 3);
  const barF = x.fan + 2;
  const barM = x.merge + 2;
  if (phases.length === 0) {
    arrow(x.fan, x.docs, yc, flow.implementation);
  } else {
    phases.forEach((p, i) => {
      box(x.ph, i * 3, phaseW, phaseSpecs[i]!);
      c.put(barF + 1, mids[i]!, '─▶', wire(flow.technical));
      c.put(x.ph + phaseW, mids[i]!, '──', wire(p.state));
    });
    c.put(x.fan, yc, '──', wire(flow.technical));
    const first = mids[0]!;
    const last = mids[mids.length - 1]!;
    for (let y = first; y <= last; y++) {
      const isMid = mids.includes(y);
      c.put(barF, y, junction(y > first, y < last, y === yc, isMid), { fg: LINE });
      c.put(barM, y, junction(y > first, y < last, isMid, y === yc), { fg: LINE });
    }
    if (yc < first || yc > last) c.put(barF, yc, '─', { fg: LINE });
    c.put(barM + 1, yc, `${'─'.repeat(MERGE - 4)}▶`, wire(flow.implementation));
  }
  box(x.docs, mainY, boxWidth(docs), docs);
  box(x.pr, mainY, boxWidth(pr), pr);
  box(x.end, mainY, boxWidth(end), end);
  arrow(x.docs + boxWidth(docs), x.pr, yc, flow.docs.state);
  arrow(x.pr + boxWidth(pr), x.end, yc, flow.pr.state);

  // Correction loop: PR -> Correção -> back to Documentação.
  const dCenter = x.docs + Math.floor(boxWidth(docs) / 2);
  const pCenter = x.pr + Math.floor(boxWidth(pr) / 2);
  const cy = mainY + 3;
  const corr = flow.correction;
  const muted = !corr.reported;
  const cColor = muted ? MUTED : COLOR[corr.state];
  const cStyle: Style = { fg: cColor, ...(focus === 'correction' ? { bold: true } : {}) };
  c.put(dCenter, cy, '▲', cStyle);
  c.put(pCenter, cy, '│', cStyle);
  const span = pCenter - dCenter - 1;
  let text = ` ${muted ? '◌' : GLYPH[corr.state]} ${t('Correção')} `;
  if ([...text].length > span) text = `${[...text].slice(0, Math.max(0, span - 2)).join('').trimEnd()}… `;
  c.put(dCenter, cy + 1, `╰${'─'.repeat(pCenter - dCenter - 1)}╯`, cStyle);
  const at = dCenter + 1 + Math.max(0, Math.floor((span - [...text].length) / 2));
  c.put(at, cy + 1, text, { fg: cColor, bold: corr.state === 'failed' && !muted, ...(focus === 'correction' ? { underline: true } : {}) });
  hits.push({ id: 'correction', x0: dCenter, y0: cy, x1: pCenter + 1, y1: cy + 2 });
  return { lines: c.lines(options.level), hits };
}

/** The flow diagram with its clickable areas, or `undefined` when it does not fit `width` (try the list instead). */
export function renderFlow(flow: StoryFlow, options: { width: number; level: Level; focus?: string | undefined }): Rendered | undefined {
  applyTheme();
  return drawFlow(flow, options, false) ?? drawFlow(flow, options, true);
}

const STATE_TEXT = (): Record<NodeState, string> => ({
  waiting: t('aguardando'),
  running: t('executando'),
  done: t('concluída'),
  failed: t('falhou / em correção'),
});

const tint = (text: string, state: NodeState, level: Level, extra: Style = {}): string => paint(text, { fg: COLOR[state], ...extra }, level);
const faint = (text: string, level: Level): string => paint(text, { fg: MUTED }, level);

/** Vertical fallback for narrow terminals: one line per block. */
function flowList(flow: StoryFlow, level: Level, focus?: string): Rendered {
  const rows: Array<{ id: string; label: string; state: NodeState; muted: boolean }> = [
    { id: 'business', label: t('Ref. Negocial'), state: flow.business, muted: false },
    { id: 'technical', label: t('Ref. Técnico'), state: flow.technical, muted: false },
    { id: 'implementation', label: t('Implementação'), state: flow.implementation, muted: false },
    ...flow.phases.map((p) => ({ id: p.id, label: `  ${phaseLabel(p)}${p.agents && p.agents > 1 ? ` ×${p.agents}` : ''}`, state: p.state, muted: false })),
    { id: 'docs', label: t('Documentação'), state: flow.docs.state, muted: !flow.docs.reported },
    { id: 'pr', label: t('PR'), state: flow.pr.state, muted: !flow.pr.reported },
    ...(flow.correction.reported ? [{ id: 'correction', label: t('Correção'), state: flow.correction.state, muted: false }] : []),
    { id: 'end', label: t('FIM'), state: flow.end, muted: flow.end !== 'done' },
  ];
  const hits: Hit[] = [];
  const lines = rows.map((r, i) => {
    hits.push({ id: r.id, x0: 0, y0: i, x1: 80, y1: i + 1 });
    const mark = focus === r.id ? '▸ ' : '  ';
    return r.muted ? faint(`${mark}◌ ${r.label}`, level) : `${mark}${tint(GLYPH[r.state], r.state, level, { bold: true })} ${paint(r.label, { bold: focus === r.id }, level)}`;
  });
  return { lines, hits };
}

function clock(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 8);
}

function overall(flow: StoryFlow): { text: string; state: NodeState } {
  if (flow.end === 'done') return { text: t('concluída'), state: 'done' };
  if (flow.phases.some((p) => p.state === 'failed') || flow.correction.state === 'failed') return { text: t('em correção'), state: 'failed' };
  if (flow.phases.some((p) => p.state === 'running') || flow.pr.state === 'running' || flow.docs.state === 'running') return { text: t('em execução'), state: 'running' };
  return { text: t('aguardando'), state: 'waiting' };
}

/** What the detail panel says about a block (hover, click or ↑/↓). Up to three lines, plain text. */
export function describeNode(flow: StoryFlow, id: string | undefined): string[] {
  applyTheme();
  const names = STATE_TEXT();
  if (!id) return [t('Passe o mouse (ou use ↑/↓) sobre um bloco para ver os detalhes.')];
  const phase = flow.phases.find((p) => p.id === id);
  if (phase) {
    const bits = [
      phase.repo ? `${t('repositório')} ${phase.repo}` : '',
      names[phase.state],
      phase.attempt !== undefined && phase.state !== 'waiting' ? `${t('tentativa')} ${phase.attempt}${phase.max ? `/${phase.max}` : ''}` : '',
      phase.agents && phase.agents > 1 ? `${phase.agents} ${t('subagentes')}` : '',
    ].filter(Boolean);
    return [
      `${phase.id} · ${phase.name}`,
      bits.join(' · '),
      [phase.dependsOn.length > 0 ? `${t('depende de')} ${phase.dependsOn.join(', ')}` : '', phase.note ?? '', phase.updatedAt ? `${t('último evento')} ${clock(phase.updatedAt)}` : ''].filter(Boolean).join(' · '),
    ];
  }
  const stage = (label: string, s: FlowStage): string[] => [
    label,
    s.reported ? names[s.state] : t('ainda não informado (use `trailspec event`)'),
    [s.note ?? '', s.updatedAt ? `${t('último evento')} ${clock(s.updatedAt)}` : ''].filter(Boolean).join(' · '),
  ];
  switch (id) {
    case 'business':
      return [t('Refinamento negocial'), names[flow.business], flow.businessNote ?? ''];
    case 'technical':
      return [t('Refinamento técnico'), names[flow.technical], ''];
    case 'implementation': {
      const done = flow.phases.filter((p) => p.state === 'done').length;
      return [t('Implementação'), `${done}/${flow.phases.length} ${t('fases')} · ${names[flow.implementation]}`, flow.repos.length > 0 ? `${t('repositórios')} ${flow.repos.join(', ')}` : ''];
    }
    case 'docs':
      return stage(t('Documentação'), flow.docs);
    case 'pr':
      return stage(t('PR'), flow.pr);
    case 'correction':
      return stage(t('Correção'), flow.correction);
    case 'end':
      return [t('FIM'), flow.end === 'done' ? t('história entregue') : t('a história ainda não terminou'), ''];
    default:
      return [id, '', ''];
  }
}

export interface DashboardOptions {
  width: number;
  level: Level;
  /** Block under the mouse / selected with the keyboard. */
  focus?: string | undefined;
  footer?: string | undefined;
}

function rule(width: number, level: Level): string {
  const w = Math.max(10, Math.min(width, 140));
  if (level !== 2) return paint('─'.repeat(w), { fg: LINE }, level);
  return [...'─'.repeat(w)].map((ch, i) => {
    const p = i / (w - 1);
    const mix = (a: number, b: number): number => Math.round(a + (b - a) * p);
    return paint(ch, { fg: [mix(BRAND_DEEP[0], LINE[0]), mix(BRAND_DEEP[1], LINE[1]), mix(BRAND_DEEP[2], LINE[2])] }, level);
  }).join('');
}

function brandMark(level: Level): string {
  // The mark runs from the deep to the light brand color, one color per character.
  const chars = [...MARK];
  return chars
    .map((ch, i) => {
      const p = chars.length <= 1 ? 1 : i / (chars.length - 1);
      const pick = p < 0.34 ? BRAND_DEEP : p < 0.99 ? BRAND_MID : BRAND_LIGHT;
      return paint(ch, { fg: pick }, level);
    })
    .join('');
}

/** The whole dashboard of one story, with the clickable areas in screen coordinates. */
export function layoutDashboard(flow: StoryFlow, options: DashboardOptions): Rendered {
  applyTheme();
  const { level } = options;
  const lines: string[] = [];
  const hits: Hit[] = [];
  const state = overall(flow);
  lines.push(`${brandMark(level)}  ${paint(BRAND_NAME, { fg: BRAND_LIGHT, bold: true }, level)}  ${paint(`${flow.shortId} · ${flow.title}`, { bold: true }, level)}   ${tint(`${GLYPH[state.state]} ${state.text}`, state.state, level, { bold: true })}`);
  lines.push(rule(options.width, level));
  lines.push('');

  const flowOptions = { width: options.width, level, focus: options.focus };
  const drawn = renderFlow(flow, flowOptions) ?? flowList(flow, level, options.focus);
  const top = lines.length;
  lines.push(...drawn.lines);
  for (const h of drawn.hits) hits.push({ ...h, y0: h.y0 + top, y1: h.y1 + top });
  lines.push('');

  // detail panel: always three lines so the screen does not jump when the mouse moves
  const detail = describeNode(flow, options.focus);
  lines.push(options.focus ? paint(detail[0] ?? '', { bold: true, fg: BRAND_LIGHT }, level) : faint(detail[0] ?? '', level));
  lines.push(detail[1] ?? '');
  lines.push(faint(detail[2] ?? '', level));
  lines.push('');

  const done = flow.phases.filter((p) => p.state === 'done').length;
  const retries = flow.phases.reduce((sum, p) => sum + Math.max(0, (p.attempt ?? 1) - 1), 0);
  const subagents = flow.phases.filter((p) => p.state === 'running').reduce((sum, p) => sum + (p.agents ?? 1), 0);
  const total = flow.phases.length;
  const filled = total === 0 ? 0 : Math.round((done / total) * 12);
  const bar = `${tint('█'.repeat(filled), 'done', level)}${faint('░'.repeat(12 - filled), level)}`;
  const sep = faint('  │  ', level);
  lines.push(
    [
      `${bar} ${done}/${total} ${t('fases')}`,
      `${t('repositórios')} ${flow.repos.length > 0 ? flow.repos.join(', ') : '-'}`,
      `${t('em paralelo')} ${flow.parallel}`,
      `${t('subagentes')} ${subagents}`,
      `${t('retentativas')} ${retries}`,
    ].join(sep)
  );

  if (flow.phases.length > 0) {
    lines.push('');
    const names = STATE_TEXT();
    const width = Math.max(...flow.phases.map((p) => phaseLabel(p).length));
    for (const p of flow.phases) {
      const extra = [
        p.agents && p.agents > 1 ? `×${p.agents} ${t('subagentes')}` : '',
        p.attempt !== undefined && p.state !== 'waiting' ? `${t('tentativa')} ${p.attempt}${p.max ? `/${p.max}` : ''}` : '',
        p.state === 'waiting' && p.dependsOn.length > 0 ? `${t('espera')} ${p.dependsOn.join(', ')}` : '',
        p.note ?? '',
      ].filter(Boolean).join(' · ');
      const focused = options.focus === p.id;
      hits.push({ id: p.id, x0: 0, y0: lines.length, x1: 200, y1: lines.length + 1 });
      lines.push(`${focused ? paint('▸', { fg: BRAND_LIGHT, bold: true }, level) : ' '} ${tint(GLYPH[p.state], p.state, level, { bold: true })} ${paint(phaseLabel(p).padEnd(width), { bold: focused }, level)}  ${p.name.padEnd(22)} ${tint(names[p.state].padEnd(22), p.state, level)} ${faint(extra, level)}`.trimEnd());
    }
  }

  if (flow.recent.length > 0) {
    lines.push('');
    lines.push(faint(t('Atividade'), level));
    for (const e of flow.recent.slice(0, 6)) {
      const who = [e.repo, e.target].filter(Boolean).join(' · ');
      lines.push(`${faint(clock(e.ts), level)}  ${tint(GLYPH[e.status], e.status, level, { bold: true })} ${who}${e.note ? faint(` — ${e.note}`, level) : ''}`);
    }
  }
  if (options.footer) {
    lines.push('');
    lines.push(faint(options.footer, level));
  }
  return { lines, hits };
}

export function renderDashboard(flow: StoryFlow, options: DashboardOptions): string[] {
  return layoutDashboard(flow, options).lines;
}

/** One line per story, with a progress bar, for `trailspec monitor` without an id. Rows are clickable. */
export function layoutOverview(flows: StoryFlow[], options: { width: number; level: Level; focus?: string | undefined; footer?: string | undefined }): Rendered {
  applyTheme();
  const { level } = options;
  const lines: string[] = [`${brandMark(level)}  ${paint(BRAND_NAME, { fg: BRAND_LIGHT, bold: true }, level)}  ${paint(t('histórias em andamento'), { bold: true }, level)}`, rule(options.width, level), ''];
  const hits: Hit[] = [];
  if (flows.length === 0) lines.push(faint(t('Nenhuma história em andamento.'), level));
  for (const f of flows) {
    const total = f.phases.length;
    const done = f.phases.filter((p) => p.state === 'done').length;
    const filled = total === 0 ? 0 : Math.round((done / total) * 16);
    const bar = `${tint('█'.repeat(filled), 'done', level)}${faint('░'.repeat(16 - filled), level)}`;
    const state = overall(f);
    const focused = options.focus === f.id;
    hits.push({ id: f.id, x0: 0, y0: lines.length, x1: 200, y1: lines.length + 1 });
    lines.push(`${focused ? paint('▸', { fg: BRAND_LIGHT, bold: true }, level) : ' '} ${paint(f.shortId, { bold: true }, level)}  ${paint(f.title.padEnd(28).slice(0, 28), { bold: focused }, level)}  ${bar}  ${done}/${total}  ${tint(`${GLYPH[state.state]} ${state.text}`, state.state, level)}`);
  }
  if (options.footer) lines.push('', faint(options.footer, level));
  return { lines, hits };
}

export function renderOverview(flows: StoryFlow[], options: { width: number; level: Level; footer?: string | undefined }): string[] {
  return layoutOverview(flows, options).lines;
}

/** The block under a screen position (0-based), if any. */
export function hitTest(hits: Hit[], x: number, y: number): string | undefined {
  return hits.find((h) => x >= h.x0 && x < h.x1 && y >= h.y0 && y < h.y1)?.id;
}

/** The built-in renderer, behind the `DashboardRenderer` contract. */
export const defaultDashboardRenderer: DashboardRenderer = {
  dashboard: layoutDashboard,
  overview: layoutOverview,
};
