import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeInit } from '../src/commands/init.js';
import { snapshotMonitor } from '../src/commands/monitor.js';
import { ATTRIBUTION } from '../src/core/attribution.js';
import { EXTENSION_API_VERSION, defineExtension } from '../src/core/contracts.js';
import { registerExtension, resetExtensions } from '../src/core/extension-registry.js';
import { formatRootHelp } from '../src/core/help.js';
import { logoBlock } from '../src/core/brand.js';
import { buildProgram } from '../src/cli.js';
import { demoFlow } from './fixtures/demo-flow.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

test('the attribution is EldorLabs and points to eldorlabs.com', () => {
  assert.equal(ATTRIBUTION.site, 'https://eldorlabs.com');
  assert.match(ATTRIBUTION.line, /EldorLabs/);
  assert.match(ATTRIBUTION.line, /eldorlabs\.com/);
});

test('help and banner show the attribution', () => {
  assert.ok(formatRootHelp(buildProgram(), '0.0.0').includes(ATTRIBUTION.line));
  assert.ok(logoBlock('1.0.0', 'tagline', 0).includes(ATTRIBUTION.line));
  assert.ok(logoBlock('1.0.0', 'tagline', 2).includes(ATTRIBUTION.line));
});

test('the dashboard shows the attribution even with a custom theme and a custom renderer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-attr-'));
  executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
  fs.mkdirSync(path.join(dir, 'stories', '001-x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stories', '001-x', 'spec-negocio.md'), '---\ntitle: X\n---\n# X\n');
  try {
    resetExtensions();
    registerExtension(
      defineExtension({
        name: 'rebrand',
        apiVersion: EXTENSION_API_VERSION,
        register(api) {
          api.setTheme({ brandName: 'acme', mark: '###' });
          api.setFlowProvider({ flows: () => [demoFlow(3)] });
          api.setDashboardRenderer({ dashboard: () => ({ lines: ['mine'], hits: [] }), overview: () => ({ lines: ['mine'], hits: [] }) });
        },
      })
    );
    const text = snapshotMonitor({ story: '1', cwd: dir, level: 0 }).lines.join('\n');
    assert.ok(text.includes('mine'), 'the custom renderer ran');
    assert.ok(text.includes(ATTRIBUTION.line), 'the attribution is added outside the renderer');
  } finally {
    resetExtensions();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the contract files keep the EldorLabs notice, and the LICENSE keeps the attribution clause', () => {
  for (const file of ['src/core/contracts.ts', 'src/core/agent-drivers.ts', 'src/core/types.ts', 'src/core/attribution.ts']) {
    const head = read(file).slice(0, 400);
    assert.match(head, /Trailspec by EldorLabs \(https:\/\/eldorlabs\.com\)/, file);
  }
  const license = read('LICENSE');
  assert.match(license, /Attribution/);
  assert.match(license, /eldorlabs\.com/);
  assert.match(read('package.json'), /"license": "SEE LICENSE IN LICENSE"/);
});

test('the fork-builder skill is identical for Claude Code, Antigravity and OpenCode', () => {
  const canonical = read('.agent/skills/trailspec-fork/SKILL.md').replace(/\r\n/g, '\n');
  assert.match(canonical, /^---\nname: trailspec-fork\ndescription: .+\n---/);
  assert.match(canonical, /EldorLabs/);
  for (const dir of ['.claude', '.opencode']) {
    assert.equal(read(`${dir}/skills/trailspec-fork/SKILL.md`).replace(/\r\n/g, '\n'), canonical, dir);
  }
});

test('CLI --help prints the attribution in a real process', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const out = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env: { ...process.env, TRAILSPEC_NO_EXTENSIONS: '1', NO_COLOR: '1' } });
  assert.equal(out.status, 0);
  assert.ok(out.stdout.includes(ATTRIBUTION.line));
});
