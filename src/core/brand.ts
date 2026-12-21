/**
 * Terminal branding: the Trailspec mark (two nodes and a diamond joined by a trail)
 * rendered as text, with the brand gradient when the terminal supports color.
 */

type ColorLevel = 0 | 1 | 2; // 0 = none, 1 = 256 colors, 2 = truecolor

export interface BrandEnv {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
}

import { ATTRIBUTION } from './attribution.js';

const ESC = '\u001b[';
const RESET = `${ESC}0m`;

// Brand palette (same as assets/mark.svg).
const DEEP: [number, number, number] = [0x8e, 0x1a, 0x31];
const MID: [number, number, number] = [0xb8, 0x21, 0x3d];
const LIGHT: [number, number, number] = [0xd4, 0x2c, 0x49];

function currentEnv(): BrandEnv {
  return { env: process.env, isTTY: Boolean(process.stdout.isTTY) };
}

/** Color support: off for pipes, NO_COLOR and dumb terminals; FORCE_COLOR turns it on. */
export function colorLevel(ctx: BrandEnv = currentEnv()): ColorLevel {
  const { env } = ctx;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0;
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0';
  if (!forced && (!ctx.isTTY || env.TERM === 'dumb')) return 0;
  const colorterm = (env.COLORTERM ?? '').toLowerCase();
  if (colorterm.includes('truecolor') || colorterm.includes('24bit') || env.WT_SESSION) return 2;
  return 1;
}

function fg(rgb: [number, number, number], level: ColorLevel): string {
  if (level === 2) return `${ESC}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  return `${ESC}38;5;167m`;
}

function paint(text: string, rgb: [number, number, number], level: ColorLevel): string {
  return level === 0 ? text : `${fg(rgb, level)}${text}${RESET}`;
}

export function bold(text: string, level: ColorLevel = colorLevel()): string {
  return level === 0 ? text : `${ESC}1m${text}${RESET}`;
}

export function dim(text: string, level: ColorLevel = colorLevel()): string {
  return level === 0 ? text : `${ESC}2m${text}${RESET}`;
}

export function accent(text: string, level: ColorLevel = colorLevel()): string {
  return paint(text, LIGHT, level);
}

/** The mark as one line of text: `●──●──◆`. Plain text when color is off. */
export function markGlyph(level: ColorLevel = colorLevel()): string {
  return [
    paint('●', DEEP, level),
    paint('──', MID, level),
    paint('●', MID, level),
    paint('──', MID, level),
    paint('◆', LIGHT, level),
  ].join('');
}

/** `●──●──◆  Trailspec  v0.1.0` */
export function banner(version: string, level: ColorLevel = colorLevel()): string {
  return `${markGlyph(level)}  ${bold('Trailspec', level)}  ${dim(`v${version}`, level)}`;
}

// The mark from assets/mark.svg rasterized to 24x24 dots and packed into braille characters (2x4 dots each).
const ART: string[] = [
  '         ⣀⡀ ',
  '        ⢾⣿⣿⠆',
  '    ⢠⣶⣶⣄⣴⠏⠁ ',
  '   ⢠⡿⠛⠋⠉⠁   ',
  ' ⣾⣿⡟⠁       ',
  ' ⠈⠉         ',
];

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

/**
 * The full pixel-art mark (6 lines) with the brand gradient running from the bottom-left
 * (deep rose) to the top-right (brand red), like the SVG. Empty when color is off.
 */
export function logoArt(level: ColorLevel = colorLevel()): string[] {
  if (level === 0) return [];
  const rows = ART.length;
  return ART.map((line, y) => {
    let out = '';
    for (let x = 0; x < line.length; x++) {
      const ch = line[x]!;
      if (ch === ' ') {
        out += ch;
        continue;
      }
      const t = Math.min(1, Math.max(0, (x / line.length + (1 - y / (rows - 1))) / 2));
      const rgb: [number, number, number] = [
        lerp(DEEP[0], LIGHT[0], t),
        lerp(DEEP[1], LIGHT[1], t),
        lerp(DEEP[2], LIGHT[2], t),
      ];
      out += paint(ch, rgb, level);
    }
    return out;
  });
}

/**
 * Pixel-art mark with the name, tagline and version beside it. Falls back to the one-line
 * banner when the terminal has no color.
 */
export function logoBlock(version: string, tagline: string, level: ColorLevel = colorLevel()): string {
  const art = logoArt(level);
  if (art.length === 0) return [`  ${banner(version, level)}`, `  ${dim(ATTRIBUTION.line, level)}`].join('\n');
  const label: Record<number, string> = {
    2: bold('Trailspec', level),
    3: dim(tagline, level),
    4: dim(`v${version}`, level),
  };
  const rows = art.map((line, i) => `  ${line}${label[i] ? `  ${label[i]}` : ''}`);
  rows.push(`  ${dim(ATTRIBUTION.line, level)}`);
  return rows.join('\n');
}
