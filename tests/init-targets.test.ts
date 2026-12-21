import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { executeInit } from '../src/commands/init.js';
import { customToolFromPreset, parseArgs, slugifyToolId } from '../src/commands/init.js';
import { buildAdapterCommand, resolveAdapterName } from '../src/core/agent-adapter.js';
import { truncateLine } from '../src/core/prompt.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-targets-'));
  tempDirs.push(dir);
  return dir;
}

describe('init gera apenas os arquivos das ferramentas escolhidas', () => {
  it('execution-plane com só Claude cria CLAUDE.md e .claude, sem GEMINI.md/AGENTS.md/.agent/.opencode', () => {
    const dir = tmp();
    executeInit({ role: 'execution-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
    assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(dir, '.claude', 'skills')));
    assert.ok(!fs.existsSync(path.join(dir, 'GEMINI.md')));
    assert.ok(!fs.existsSync(path.join(dir, 'AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.agent')));
    assert.ok(!fs.existsSync(path.join(dir, '.opencode')));
    assert.deepEqual(readTrailspecConfig(dir)?.targets, ['claude']);
  });

  it('control-plane com só Antigravity cria AGENTS.md (não GEMINI.md) e não cria CLAUDE.md', () => {
    const dir = tmp();
    executeInit({ role: 'control-plane', targetDir: dir, targets: ['agent'], adapter: 'agy' });
    assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(dir, 'GEMINI.md')));
    assert.ok(fs.existsSync(path.join(dir, '.agent', 'skills', 'navigator', 'SKILL.md')), 'Antigravity only loads <name>/SKILL.md');
    assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.claude')));
  });

  it('control-plane instala navigator só nas ferramentas escolhidas e o aponta como padrão nas instruções', () => {
    const dir = tmp();
    executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude', 'opencode'], adapter: 'claude' });
    for (const skillsDir of ['.claude', '.opencode']) {
      const skill = path.join(dir, skillsDir, 'skills', 'navigator', 'SKILL.md');
      assert.ok(fs.existsSync(skill));
      assert.ok(fs.readFileSync(skill, 'utf8').includes('Nunca escreva ou edite código-fonte'));
    }
    assert.ok(!fs.existsSync(path.join(dir, '.agent')));
    for (const file of ['CLAUDE.md', 'AGENTS.md']) {
      assert.ok(fs.readFileSync(path.join(dir, file), 'utf8').includes('navigator'));
    }
  });
});

describe('arquivos de instrução existentes', () => {
  it('anexa/atualiza o bloco do Trailspec sem perder o conteúdo do usuário', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Meu projeto\n\nRegra minha.\n', 'utf8');
    executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
    const first = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(first.startsWith('# Meu projeto'));
    assert.ok(first.includes('Regra minha.'));
    assert.ok(first.includes('Roteamento Automático por Estado'));

    // segunda execução: bloco atualizado no lugar, sem duplicar
    executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
    const second = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
    assert.equal(second.split('Roteamento Automático por Estado').length - 1, 1);
    assert.ok(second.includes('Regra minha.'));
  });
});

describe('seletor próprio', () => {
  it('trunca cada linha na largura do terminal (uma linha por opção)', () => {
    assert.equal(truncateLine('curto', 40), 'curto');
    const cut = truncateLine('x'.repeat(200), 40);
    assert.equal([...cut].length, 40);
    assert.ok(cut.endsWith('…'));
  });
});

describe('opção "Outros" (CLI personalizada)', () => {
  const tool = {
    id: 'agy',
    label: 'Antigravity CLI',
    command: 'agy',
    args: ['-p'],
    model_flag: '--model',
    skills_dir: '.agy/skills',
    instruction_file: 'AGY.md',
  };

  it('control-plane: registra no config, instala skills e instruções só da CLI informada', () => {
    const dir = tmp();
    executeInit({ role: 'control-plane', targetDir: dir, targets: [], customTools: [tool], adapter: 'custom:agy' });
    assert.ok(fs.existsSync(path.join(dir, '.agy', 'skills', 'navigator.md')));
    assert.ok(fs.readFileSync(path.join(dir, 'AGY.md'), 'utf8').includes('Roteamento Automático por Estado'));
    assert.ok(!fs.existsSync(path.join(dir, '.claude')));
    assert.ok(!fs.existsSync(path.join(dir, 'GEMINI.md')));
    const config = readTrailspecConfig(dir);
    assert.equal(config?.default_adapter, 'custom:agy');
    assert.deepEqual(config?.custom_tools, [tool]);
  });

  it('execution-plane: instala skills da CLI informada', () => {
    const dir = tmp();
    executeInit({ role: 'execution-plane', targetDir: dir, targets: [], customTools: [tool], adapter: 'custom:agy' });
    assert.ok(fs.existsSync(path.join(dir, '.agy', 'skills', 'trailblazer.md')));
    assert.ok(fs.readFileSync(path.join(dir, 'AGY.md'), 'utf8').includes('Trailspec'));
    assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')));
  });

  it('o adaptador custom:<id> monta o comando a partir do config', () => {
    const dir = tmp();
    executeInit({ role: 'control-plane', targetDir: dir, targets: [], customTools: [tool], adapter: 'custom:agy' });
    assert.equal(resolveAdapterName('custom:agy', null), 'custom:agy');
    assert.throws(() => resolveAdapterName('custom:', null));
    const built = buildAdapterCommand({
      adapter: 'custom:agy',
      role: 'x',
      cwd: dir,
      execEffort: 'standard',
      modelTier: 'reasoning',
      model: 'm1',
      prompt: 'p',
      readOnly: false,
      storyId: 's',
    });
    assert.deepEqual(built, { command: 'agy', args: ['-p', '--model', 'm1'] });
    assert.throws(
      () => buildAdapterCommand({ adapter: 'custom:nope', role: 'x', cwd: dir, execEffort: 'standard', modelTier: 'reasoning', prompt: '', readOnly: false, storyId: 's' }),
      /não encontrada/
    );
  });

  it('fork do OpenCode (acme-code): herda só o modo de execução; binário e pasta são os do usuário', () => {
    const dir = tmp();
    const fork = customToolFromPreset('opencode', { label: 'Acme Code' });
    assert.deepEqual(fork, {
      id: 'acme-code',
      label: 'Acme Code',
      based_on: 'opencode',
      command: 'acme-code',
      args: ['run'],
      model_flag: '-m',
      skills_dir: '.acme-code/skills',
      instruction_file: 'AGENTS.md',
    });
    executeInit({ role: 'control-plane', targetDir: dir, targets: [], customTools: [fork], adapter: 'custom:acme-code' });
    assert.ok(fs.existsSync(path.join(dir, '.acme-code', 'skills', 'scout.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.opencode')));
    const built = buildAdapterCommand({
      adapter: 'custom:acme-code', role: 'x', cwd: dir, execEffort: 'standard', modelTier: 'reasoning',
      model: 'm1', prompt: 'p', readOnly: false, storyId: 's',
    });
    assert.deepEqual(built, { command: 'acme-code', args: ['run', '-m', 'm1'] });

    const custom = customToolFromPreset('opencode', { label: 'Open Claw', command: 'openclaw', skillsDir: '.claw/skills' });
    assert.equal(custom.id, 'open-claw');
    assert.equal(custom.command, 'openclaw');
    assert.equal(custom.skills_dir, '.claw/skills');
  });

  it('helpers de entrada', () => {
    assert.deepEqual(parseArgs('-p --name "meu agente" --yes'), ['-p', '--name', 'meu agente', '--yes']);
    assert.deepEqual(parseArgs(''), []);
    assert.equal(slugifyToolId('Minha CLI Nova!'), 'minha-cli-nova');
  });
});
