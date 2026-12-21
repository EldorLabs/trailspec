import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProgram } from '../src/cli.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/core/version.js';
import { colorLevel, logoArt, logoBlock, markGlyph } from '../src/core/brand.js';

const help = (): string => buildProgram().helpInformation();

test('root help is grouped, branded and lists every public command', () => {
  const program = buildProgram();
  const text = program.helpInformation();
  for (const title of ['Começar', 'Fluxo da história', 'Memória e decisões', 'Manutenção']) {
    assert.ok(text.includes(title), `missing group ${title}`);
  }
  assert.ok(text.includes('●──●──◆'), 'brand mark missing');
  for (const c of program.commands) {
    if ((c as unknown as { _hidden?: boolean })._hidden || c.name() === 'help') continue;
    assert.ok(new RegExp(String.raw`^\s+${c.name()}\b`, 'm').test(text), `command not listed: ${c.name()}`);
  }
});

test('the internal hook command is hidden from the overview', () => {
  assert.ok(!/^\s+hook\b/m.test(help()));
});

test('help has no color codes when output is not a terminal', () => {
  assert.ok(!help().includes('\u001b['));
});

test('help follows the interface language', () => {
  const previous = process.env.TRAILSPEC_LANG;
  process.env.TRAILSPEC_LANG = 'en';
  try {
    const text = help();
    assert.ok(text.includes('Get started'));
    assert.ok(text.includes('Usage:'));
    assert.ok(!text.includes('Começar'));
  } finally {
    process.env.TRAILSPEC_LANG = previous;
  }
});

test('color level honors NO_COLOR, pipes and FORCE_COLOR', () => {
  assert.equal(colorLevel({ env: { NO_COLOR: '1' }, isTTY: true }), 0);
  assert.equal(colorLevel({ env: {}, isTTY: false }), 0);
  assert.equal(colorLevel({ env: { TERM: 'dumb' }, isTTY: true }), 0);
  assert.equal(colorLevel({ env: { COLORTERM: 'truecolor' }, isTTY: true }), 2);
  assert.equal(colorLevel({ env: { FORCE_COLOR: '1' }, isTTY: false }), 1);
  assert.equal(markGlyph(0), '●──●──◆');
});

test('pixel-art logo is colored, aligned and falls back without color', () => {
  const art = logoArt(2);
  assert.equal(art.length, 6);
  assert.ok(art.some((l) => l.includes('\u001b[38;2;')));
  assert.deepEqual(logoArt(0), []);
  assert.equal(logoBlock('1.2.3', 'tagline', 0), `  ${markGlyph(0)}  Trailspec  v1.2.3\n  Trailspec · EldorLabs · eldorlabs.com`);
  const block = logoBlock('1.2.3', 'tagline', 2);
  assert.ok(block.includes('Trailspec') && block.includes('v1.2.3') && block.includes('tagline'));
});

test('--version prints only the number when output is not a terminal', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const out = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(out, `${VERSION}\n`);
});
