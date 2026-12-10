import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { executeInit } from '../src/commands/init.js';
import { executeRefine } from '../src/commands/refine.js';
import { executePlanStatus } from '../src/commands/status.js';
import type { AgentExecutionResult, AgentExecutor } from '../src/core/agent-adapter.js';
import { rebuildIndex } from '../src/core/memory-index.js';
import { detectStoryStatus, listStories } from '../src/core/story-stage.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function buildPlan(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-status-'));
  tempDirs.push(dir);
  executeInit({ role: 'control-plane', targetDir: dir, targets: ['claude'], adapter: 'claude' });
  const spec = (status: string, q = ''): string =>
    `---\nstatus: ${status}\n---\n\n# S\n\n## Fatos Confirmados\n- a\n\n## Perguntas Bloqueantes\n${q || '- *(nenhum registrado)*'}\n`;
  write(dir, 'stories/001-sem-spec/notas.md', '# notas\n');
  write(dir, 'stories/002-so-negocio/spec-negocio.md', spec('blocked', '- Qual gateway?\n- Qual prazo?'));
  write(dir, 'stories/003-pronta/spec-negocio.md', spec('ready'));
  write(dir, 'stories/003-pronta/spec-tecnica.md', '# tec\n');
  write(dir, 'stories/003-pronta/handoff.yaml', 'version: "1.0"\n');
  write(dir, 'stories/004-feita/spec-negocio.md', spec('done'));
  write(dir, 'stories/004-feita/handoff.yaml', 'version: "1.0"\n');
  write(dir, 'stories/004-feita/result.yaml', 'status: completed\n');
  write(dir, 'stories/006-so-legado/legacy/antigo.md', '# antigo\n');
  write(dir, 'stories/007-entregue-antiga/spec-negocio.md', spec('done'));
  write(dir, 'stories/005-parcial/handoff.yaml', 'version: "1.0"\n');
  write(dir, 'stories/005-parcial/result.yaml', 'status: partial\n');
  return dir;
}

function writerExecutor(files: Record<string, string>, roles: string[]): AgentExecutor {
  return {
    async execute(input): Promise<AgentExecutionResult> {
      roles.push(input.role);
      for (const [rel, content] of Object.entries(files)) write(input.cwd, rel, content);
      return { exitCode: 0, command: 'mock', args: [], modelTier: input.modelTier, stdout: '', stderr: '' };
    },
  };
}

describe('detecção de estágio da história', () => {
  it('identifica o estágio pela presença dos artefatos', () => {
    const plan = buildPlan();
    const stage = (id: string) => detectStoryStatus(path.join(plan, 'stories', id));
    assert.equal(stage('001-sem-spec').stage, 'needs-business-spec');
    const onlyBusiness = stage('002-so-negocio');
    assert.equal(onlyBusiness.stage, 'needs-technical-spec');
    assert.equal(onlyBusiness.blockingQuestions, 2);
    assert.equal(onlyBusiness.specStatus, 'blocked');
    assert.equal(stage('003-pronta').stage, 'ready-to-run');
    assert.equal(stage('003-pronta').next, 'trailspec run stories/003-pronta');
    assert.equal(stage('004-feita').stage, 'completed');
    assert.equal(stage('005-parcial').stage, 'attention');
    assert.equal(stage('007-entregue-antiga').stage, 'completed', 'spec done sem result.yaml = entregue');
    assert.ok(!listStories(plan).some((s) => s.id === '006-so-legado'), 'pasta só com legacy/ não é trabalho');
  });
});

describe('trailspec status', () => {
  it('conta estágios, reporta o índice e recomenda o próximo passo', () => {
    const plan = buildPlan();
    const before = executePlanStatus({ planRepo: plan, silent: true });
    assert.deepEqual(before.counts, {
      completed: 2,
      'ready-to-run': 1,
      'needs-technical-spec': 1,
      'needs-business-spec': 1,
      attention: 1,
    });
    assert.equal(before.index.exists, false);
    assert.ok(before.nextStep.includes('005-parcial'), 'histórias que requerem atenção vêm primeiro');
    assert.ok(before.nextStep.includes('trailspec memory index'));

    rebuildIndex(plan);
    const after = executePlanStatus({ planRepo: plan, silent: true });
    assert.equal(after.index.exists, true);
    assert.ok(!after.nextStep.includes('índice ausente'));
  });
});

describe('trailspec refine', () => {
  it('sem spec-negocio.md aciona scout', async () => {
    const plan = buildPlan();
    const roles: string[] = [];
    const result = await executeRefine({
      storyPath: 'stories/001-sem-spec',
      planRepo: plan,
      adapter: 'claude',
      executor: writerExecutor({ 'stories/001-sem-spec/spec-negocio.md': '# S\n' }, roles),
    });
    assert.deepEqual(roles, ['scout']);
    assert.equal(result.skill, 'scout');
    assert.equal(result.after.stage, 'needs-technical-spec');
  });

  it('com spec-negocio.md e sem handoff.yaml aciona surveyor e termina pronta para run', async () => {
    const plan = buildPlan();
    const roles: string[] = [];
    const result = await executeRefine({
      storyPath: '002-so-negocio',
      planRepo: plan,
      adapter: 'claude',
      executor: writerExecutor(
        {
          'stories/002-so-negocio/spec-tecnica.md': '# tec\n',
          'stories/002-so-negocio/handoff.yaml': 'version: "1.0"\n',
        },
        roles
      ),
    });
    assert.deepEqual(roles, ['surveyor']);
    assert.equal(result.readyToRun, true);
    assert.ok(result.message.includes('trailspec run'));
  });

  it('com handoff.yaml pronto não chama agente e aponta trailspec run', async () => {
    const plan = buildPlan();
    const roles: string[] = [];
    const result = await executeRefine({
      storyPath: 'stories/003-pronta',
      planRepo: plan,
      adapter: 'claude',
      executor: writerExecutor({}, roles),
    });
    assert.deepEqual(roles, []);
    assert.equal(result.readyToRun, true);
    assert.ok(result.message.includes('trailspec run stories/003-pronta'));
  });

  it('os arquivos de instrução do Control Plane trazem o roteamento automático', () => {
    const plan = buildPlan();
    const claude = fs.readFileSync(path.join(plan, 'CLAUDE.md'), 'utf8');
    assert.ok(claude.includes('Roteamento Automático por Estado'));
    assert.ok(claude.includes('scout') && claude.includes('surveyor'));
    assert.ok(claude.includes('Nunca exija'));
  });
});

describe('hook determinístico do Claude Code', () => {
  it('injeta roteamento, estado das histórias e memória relacionada; ignora fora do Control Plane', async () => {
    const { buildUserPromptContext } = await import('../src/commands/hook.js');
    const plan = buildPlan();
    write(plan, 'memory-bank/decisions/001-gateway.md', '---\ntitle: "ADR-001: Gateway PIX"\nstatus: accepted\nsummary: Usar o gateway Pagar.me para PIX.\n---\n\n# ADR\n\nPagar.me para PIX.\n');
    rebuildIndex(plan);

    const ctx = buildUserPromptContext(JSON.stringify({ prompt: 'qual gateway PIX decidimos usar?' }), plan);
    assert.ok(ctx.includes('navigator') && ctx.includes('scout'));
    assert.ok(ctx.includes('002-so-negocio') && ctx.includes('2 pergunta(s) bloqueante(s)'));
    assert.ok(ctx.includes('memory-bank/decisions/001-gateway.md'), 'memória relacionada à pergunta');
    assert.ok(ctx.length <= 3500);

    assert.equal(buildUserPromptContext(JSON.stringify({ prompt: '/help' }), plan), '');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-outside-'));
    tempDirs.push(outside);
    assert.equal(buildUserPromptContext(JSON.stringify({ prompt: 'oi tudo bem?' }), outside), '');
  });

  it('registra o hook em .claude/settings.json sem perder configurações existentes e sem duplicar', async () => {
    const { ensureClaudeHooks, TRAILSPEC_HOOK_COMMAND } = await import('../src/core/claude-hooks.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-hooks-'));
    tempDirs.push(dir);
    write(dir, '.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo x' }] }] } }));
    assert.equal(ensureClaudeHooks(dir), 'updated');
    assert.equal(ensureClaudeHooks(dir), 'unchanged');
    const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
    assert.deepEqual(settings.permissions.allow, ['Bash(ls)']);
    // the user's own PreToolUse hook is kept first; the Trailspec guard is appended once
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'echo x');
    assert.equal(settings.hooks.UserPromptSubmit.length, 1);
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, TRAILSPEC_HOOK_COMMAND);

    write(dir, '.claude/settings.json', '{ quebrado');
    assert.equal(ensureClaudeHooks(dir), 'unchanged');
    assert.equal(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), '{ quebrado');
  });

  it('init do Control Plane com Claude instala o hook', () => {
    const plan = buildPlan();
    const settings = JSON.parse(fs.readFileSync(path.join(plan, '.claude/settings.json'), 'utf8'));
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, 'trailspec hook user-prompt');
  });
});

describe('trailspec answer', () => {
  it('responde perguntas bloqueantes: viram fatos, pendências somem e a história é desbloqueada', async () => {
    const { executeAnswer, listBlockingQuestions } = await import('../src/commands/answer.js');
    const plan = buildPlan();
    const specPath = path.join(plan, 'stories/002-so-negocio/spec-negocio.md');
    assert.deepEqual(
      listBlockingQuestions(fs.readFileSync(specPath, 'utf8')).map((q) => q.text),
      ['Qual gateway?', 'Qual prazo?']
    );

    const partial = executeAnswer({ storyPath: 'stories/002-so-negocio', planRepo: plan, answers: { 1: 'Pagar.me' } });
    assert.equal(partial.answered, 1);
    assert.equal(partial.remaining, 1);
    assert.equal(partial.statusChanged, false);
    let text = fs.readFileSync(specPath, 'utf8');
    assert.ok(text.includes('Decisão do PO: Qual gateway? → Pagar.me'));
    assert.ok(text.includes('- Qual prazo?'));
    assert.ok(!text.includes('- Qual gateway?'));
    assert.ok(text.includes('status: blocked'));

    const rest = executeAnswer({ storyPath: '002-so-negocio', planRepo: plan, answers: { 1: 'Fim de dezembro' } });
    assert.equal(rest.remaining, 0);
    assert.equal(rest.statusChanged, true);
    text = fs.readFileSync(specPath, 'utf8');
    assert.ok(text.includes('status: ready'));
    assert.ok(text.includes('Qual prazo? → Fim de dezembro'));
    assert.ok(text.includes('nenhum registrado'));
    assert.deepEqual(listBlockingQuestions(text), []);

    const none = executeAnswer({ storyPath: '002-so-negocio', planRepo: plan, answers: { 1: 'x' } });
    assert.equal(none.answered, 0);
  });

  it('recusa história sem spec-negocio.md', async () => {
    const { executeAnswer } = await import('../src/commands/answer.js');
    const plan = buildPlan();
    assert.throws(() => executeAnswer({ storyPath: '001-sem-spec', planRepo: plan, answers: { 1: 'x' } }), /não tem spec-negocio/);
  });
});

describe('consumo de tokens', () => {
  it('lê usage e custo do evento result do Claude e formata/soma', async () => {
    const { ClaudeStreamJsonProcessor, formatUsage, sumUsage } = await import('../src/core/agent-adapter.js');
    const processor = new ClaudeStreamJsonProcessor(false, () => undefined);
    processor.processLine(
      JSON.stringify({
        type: 'result',
        result: 'ok',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 10000, output_tokens: 2500 },
        total_cost_usd: 0.1234,
      })
    );
    assert.deepEqual(processor.usage, { inputTokens: 1500, outputTokens: 2500, cacheReadTokens: 10000, costUsd: 0.1234 });
    assert.equal(formatUsage(processor.usage!), '11.5k entrada / 2.5k saída · ~US$0.12');
    const total = sumUsage([processor.usage, undefined, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 }]);
    assert.equal(total?.inputTokens, 1600);
    assert.equal(total?.outputTokens, 2550);
    assert.equal(sumUsage([undefined]), undefined);
  });
});

describe('busca da memória ignora palavras vazias', () => {
  it('"qual a decisão sobre assinatura e trial" acha o documento certo, não os que só repetem "que/o/de"', async () => {
    const { queryMemory } = await import('../src/core/memory-index.js');
    const plan = buildPlan();
    write(plan, 'memory-bank/decisions/001-trial.md', '---\ntitle: "ADR-001: Trial de 30 dias"\nstatus: accepted\nsummary: Assinatura com trial de 30 dias.\n---\n\n# Trial\n\nA assinatura tem trial de 30 dias.\n');
    write(plan, 'memory-bank/decisions/002-ruido.md', '---\ntitle: "ADR-002: Ruído"\nstatus: accepted\nsummary: o que é a decisão sobre o que.\n---\n\nO que é qual a de sobre e o que.\n');
    rebuildIndex(plan);
    const top = queryMemory(plan, 'qual a decisão sobre assinatura e trial', 3).results;
    assert.equal(top[0]?.file_path, 'memory-bank/decisions/001-trial.md');
    // consulta só com palavras vazias não vira busca vazia
    assert.ok(queryMemory(plan, 'o que é', 3).totalMatches >= 0);
  });
});

describe('trailspec doctor', () => {
  it('detecta skills antigas/ausentes, bloco e hook faltando, índice ausente — e --fix corrige sem apagar conteúdo do usuário', async () => {
    const { executeDoctor } = await import('../src/commands/doctor.js');
    const plan = buildPlan();
    rebuildIndex(plan);
    assert.equal(executeDoctor({ dir: plan, silent: true }).checks.find((c) => c.id === 'skills')?.level, 'ok');

    // estraga a instalação
    fs.rmSync(path.join(plan, '.claude/skills/scout'), { recursive: true });
    write(plan, '.claude/skills/navigator.md', '# formato antigo\n'); // cópia solta que o Claude Code ignora
    fs.writeFileSync(path.join(plan, '.claude/skills/surveyor/SKILL.md'), '# editada\n');
    fs.writeFileSync(path.join(plan, 'CLAUDE.md'), '# Minhas regras\n\nNão apagar.\n');
    fs.rmSync(path.join(plan, '.claude/settings.json'));
    fs.rmSync(path.join(plan, '.trailspec/index.db'));

    const broken = executeDoctor({ dir: plan, silent: true });
    const level = (id: string) => broken.checks.find((c) => c.id === id)?.level;
    assert.equal(level('skills'), 'warn');
    assert.equal(level('instructions'), 'warn');
    assert.equal(level('hook'), 'warn');
    assert.equal(level('index'), 'warn');
    assert.ok(broken.checks.find((c) => c.id === 'skills')!.message.includes('scout'));
    assert.equal(broken.failures, 0);

    const fixed = executeDoctor({ dir: plan, fix: true, silent: true });
    assert.equal(fixed.fixed, true);
    for (const id of ['skills', 'instructions', 'hook', 'index']) {
      assert.equal(fixed.checks.find((c) => c.id === id)?.level, 'ok', `${id} deveria estar ok`);
    }
    assert.ok(fs.existsSync(path.join(plan, '.claude/skills/scout/SKILL.md')));
    assert.ok(!fs.existsSync(path.join(plan, '.claude/skills/navigator.md')));
    const claude = fs.readFileSync(path.join(plan, 'CLAUDE.md'), 'utf8');
    assert.ok(claude.includes('Não apagar.') && claude.includes('Roteamento Automático por Estado'));
  });

  it('falha de forma clara fora de um repositório Trailspec', async () => {
    const { executeDoctor } = await import('../src/commands/doctor.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-nodoctor-'));
    tempDirs.push(dir);
    const result = executeDoctor({ dir, silent: true });
    assert.equal(result.failures, 1);
    assert.ok(result.checks[0]!.message.includes('trailspec init'));
  });

  it('execution-plane: acusa plan_repo inexistente', async () => {
    const { executeDoctor } = await import('../src/commands/doctor.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-docexec-'));
    tempDirs.push(dir);
    executeInit({ role: 'execution-plane', targetDir: dir, targets: ['claude'], adapter: 'claude', planRepo: path.join(dir, 'nao-existe-plan') });
    const result = executeDoctor({ dir, silent: true });
    assert.equal(result.checks.find((c) => c.id === 'plan-repo')?.level, 'fail');
  });
});

describe('busca da memória completa com correspondências parciais', () => {
  it('um termo raro na pergunta não esconde o ADR certo, e quem casa tudo vem primeiro', async () => {
    const { queryMemory } = await import('../src/core/memory-index.js');
    const plan = buildPlan();
    write(plan, 'memory-bank/decisions/001-audio.md', '---\ntitle: "ADR-001: Áudio pré-gravado, não TTS"\nstatus: accepted\nsummary: Usamos áudio pré-gravado em vez de TTS nativo.\n---\n\nDecisão: áudio pré-gravado.\n');
    write(plan, 'memory-bank/decisions/002-outro.md', '---\ntitle: "ADR-002: Outro"\nstatus: accepted\nsummary: sobre tts e zebra e quiabo e pangolim.\n---\n\ntts zebra quiabo pangolim\n');
    rebuildIndex(plan);
    const hits = queryMemory(plan, 'por que usamos tts zebra quiabo pangolim', 5).results.map((r) => r.file_path);
    assert.equal(hits[0], 'memory-bank/decisions/002-outro.md'); // casa tudo → primeiro
    assert.ok(hits.includes('memory-bank/decisions/001-audio.md')); // parcial → completa a lista
    assert.equal(new Set(hits).size, hits.length); // sem duplicatas
  });
});

describe('busca da memória reserva vagas para decisões curadas', () => {
  it('ADR curto aparece mesmo quando documentos legados longos pontuam mais', async () => {
    const { queryMemory } = await import('../src/core/memory-index.js');
    const plan = buildPlan();
    const longLegacy = (n: number) => `# Nota ${n}\n\n` + 'faixa etária público faixa etária público idade. '.repeat(60);
    for (let i = 1; i <= 6; i++) write(plan, `memory-bank/legacy/nota${i}.md`, longLegacy(i));
    write(plan, 'memory-bank/decisions/001-publico.md', '---\ntitle: "ADR-001: Público 3 a 16"\nstatus: accepted\nsummary: Faixa etária final.\n---\n\nPúblico de 3 a 16 anos.\n');
    rebuildIndex(plan);
    const hits = queryMemory(plan, 'qual a faixa etária do público', 5).results.map((r) => r.file_path);
    assert.ok(hits.includes('memory-bank/decisions/001-publico.md'), hits.join(', '));
    assert.equal(hits.length, 5);
    assert.equal(new Set(hits).size, hits.length);
  });
});

describe('hook sem repetir contexto (economia de tokens)', () => {
  it('manda o bloco completo só quando vale a pena e depois só o que é novo', async () => {
    const { buildUserPromptContext, FULL_EVERY_TURNS } = await import('../src/commands/hook.js');
    const plan = buildPlan();
    write(plan, 'memory-bank/decisions/001-gateway.md', '---\ntitle: "ADR-001: Gateway PIX"\nstatus: accepted\nsummary: Usar o gateway Pagar.me para PIX.\n---\n\nPagar.me para PIX.\n');
    write(plan, 'memory-bank/decisions/002-prazo.md', '---\ntitle: "ADR-002: Prazo de entrega"\nstatus: accepted\nsummary: Entrega do lançamento em dezembro.\n---\n\nPrazo de dezembro para o lançamento.\n');
    rebuildIndex(plan);
    const ask = (prompt: string, session = 's1'): string =>
      buildUserPromptContext(JSON.stringify({ prompt, session_id: session }), plan);

    const first = ask('qual gateway PIX decidimos usar?');
    assert.ok(first.includes('Regras desta conversa') && first.includes('001-gateway.md'));

    // mesma conversa, mesma pergunta: nada de bloco completo nem de repetir o mesmo documento
    const second = ask('qual gateway PIX decidimos usar mesmo?');
    assert.ok(!second.includes('Regras desta conversa') && !second.includes('002-so-negocio'));
    assert.ok(!second.includes('001-gateway.md'), 'documento já mostrado não repete');
    assert.ok(second.length < 300, `lembrete curto, veio ${second.length}`);

    // pergunta nova traz só o documento novo
    const third = ask('qual o prazo de entrega do lançamento em dezembro?');
    assert.ok(third.includes('002-prazo.md') && !third.includes('Regras desta conversa'));

    // outra sessão começa completa; sem session_id é sempre completo
    assert.ok(ask('qual gateway PIX decidimos usar?', 's2').includes('Regras desta conversa'));
    const stateless = buildUserPromptContext(JSON.stringify({ prompt: 'qual gateway PIX?' }), plan);
    assert.ok(stateless.includes('Regras desta conversa'));

    // estado das histórias mudou: completo de novo
    write(plan, 'stories/001-sem-spec/spec-negocio.md', '---\ntitle: Nova\nstatus: ready\n---\n\n# Nova\n');
    assert.ok(ask('e agora, como estamos?').includes('Regras desta conversa'));

    // reenvio periódico (uma compactação pode ter descartado o bloco)
    let reinjected = -1;
    for (let i = 1; i <= FULL_EVERY_TURNS + 2; i++) {
      if (ask(`pergunta número ${i} sobre qualquer coisa`).includes('Regras desta conversa')) {
        reinjected = i;
        break;
      }
    }
    assert.equal(reinjected, FULL_EVERY_TURNS);
  });

  it('em 20 mensagens injeta bem menos caracteres do que repetir o bloco completo', async () => {
    const { buildUserPromptContext } = await import('../src/commands/hook.js');
    const plan = buildPlan();
    rebuildIndex(plan);
    let withSession = 0;
    let stateless = 0;
    for (let i = 1; i <= 20; i++) {
      const prompt = `mensagem ${i} sobre o andamento do projeto`;
      withSession += buildUserPromptContext(JSON.stringify({ prompt, session_id: 'longa' }), plan).length;
      stateless += buildUserPromptContext(JSON.stringify({ prompt }), plan).length;
    }
    assert.ok(withSession < stateless * 0.5, `${withSession} vs ${stateless}`);
  });
});

describe('checkpoint e SessionStart', () => {
  it('grava nota na história e ADR proposto, reindexa, e a memória passa a achá-los', async () => {
    const { executeCheckpoint, parseDecisionArg } = await import('../src/commands/checkpoint.js');
    const { queryMemory } = await import('../src/core/memory-index.js');
    const plan = buildPlan();
    rebuildIndex(plan);
    const now = new Date('2026-12-04T22:40:00Z');

    const r = executeCheckpoint({
      planRepo: plan,
      story: '002-so-negocio',
      note: 'Decidimos lançar com Pagar.me; prazo fim de dezembro; falta definir o texto legal.',
      decisions: [parseDecisionArg('Gateway: Pagar.me :: Usar Pagar.me para PIX e cartão :: Menor taxa e suporte local')],
      now,
    });
    assert.equal(r.indexed, true);
    assert.ok(fs.readFileSync(r.progressPath!, 'utf8').includes('## Checkpoint 2026-12-04 22:40 UTC'));
    assert.deepEqual(r.adrs.length, 1);
    const adr = fs.readFileSync(path.join(plan, r.adrs[0]!), 'utf8');
    assert.ok(adr.includes('status: proposed') && adr.includes('Menor taxa') && adr.includes('002-so-negocio'));
    assert.ok(/^memory-bank\/decisions\/\d{3}-gateway-pagar-me\.md$/.test(r.adrs[0]!));

    // memória acha nota e ADR
    const hits = queryMemory(plan, 'Pagar.me texto legal', 8).results.map((h) => h.file_path);
    assert.ok(hits.includes('stories/002-so-negocio/progress.md'));
    assert.ok(hits.includes(r.adrs[0]!));

    // segundo checkpoint: acrescenta (não sobrescreve), ADR ganha o número seguinte, nota repetida não duplica
    const again = executeCheckpoint({ planRepo: plan, story: '002-so-negocio', note: 'Decidimos lançar com Pagar.me; prazo fim de dezembro; falta definir o texto legal.', decisions: [parseDecisionArg('Outra :: decisão')], noIndex: true, now });
    const progress = fs.readFileSync(again.progressPath!, 'utf8');
    assert.equal(progress.split('texto legal').length - 1, 1, 'nota repetida não duplica');
    assert.notEqual(again.adrs[0], r.adrs[0]);

    assert.throws(() => executeCheckpoint({ planRepo: plan }), /Nada para registrar/);
    assert.throws(() => executeCheckpoint({ planRepo: plan, note: 'sem história' }), /--story/);
    assert.throws(() => parseDecisionArg('só título'), /--decision inválida/);
  });

  it('SessionStart esquece o que já foi mostrado: a próxima mensagem volta completa', async () => {
    const { buildUserPromptContext, resetHookSession } = await import('../src/commands/hook.js');
    const plan = buildPlan();
    rebuildIndex(plan);
    const ask = (prompt: string): string => buildUserPromptContext(JSON.stringify({ prompt, session_id: 'sx' }), plan);
    assert.ok(ask('primeira pergunta sobre o projeto').includes('Regras desta conversa'));
    assert.ok(!ask('segunda pergunta sobre o projeto').includes('Regras desta conversa'));
    assert.equal(resetHookSession(JSON.stringify({ session_id: 'sx', source: 'compact' }), plan), true);
    assert.ok(ask('terceira pergunta sobre o projeto').includes('Regras desta conversa'));
    assert.equal(resetHookSession(JSON.stringify({ session_id: 'inexistente' }), plan), false);
  });

  it('ensureClaudeHooks registra UserPromptSubmit e SessionStart, sem duplicar nem perder hooks do usuário', async () => {
    const { ensureClaudeHooks } = await import('../src/core/claude-hooks.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-hooks2-'));
    tempDirs.push(dir);
    write(dir, '.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'meu-hook' }] }] } }));
    assert.equal(ensureClaudeHooks(dir), 'updated');
    assert.equal(ensureClaudeHooks(dir), 'unchanged');
    const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
    assert.equal(settings.hooks.SessionStart!.length, 2);
    assert.ok(settings.hooks.SessionStart!.some((e) => e.hooks[0]!.command === 'meu-hook'));
    assert.ok(settings.hooks.SessionStart!.some((e) => e.hooks[0]!.command === 'trailspec hook session-start' && e.matcher === 'clear|compact|resume'));
    assert.equal(settings.hooks.UserPromptSubmit!.length, 1);
  });
});

describe('ciclo de vida dos ADRs', () => {
  it('lista propostos, aceita por número, reindexa e o hook avisa quantos aguardam revisão', async () => {
    const { listAdrs, setAdrStatus, countProposedAdrs } = await import('../src/commands/adr.js');
    const { executeCheckpoint, parseDecisionArg } = await import('../src/commands/checkpoint.js');
    const { buildUserPromptContext } = await import('../src/commands/hook.js');
    const plan = buildPlan();
    write(plan, 'memory-bank/decisions/001-antigo.md', '---\ntitle: "ADR-001: Antigo"\nstatus: accepted\nsummary: já aceito\n---\n\nTexto.\n');
    executeCheckpoint({ planRepo: plan, decisions: [parseDecisionArg('Usar Pagar.me :: Pagar.me para PIX')], noIndex: true });
    rebuildIndex(plan);

    const proposed = listAdrs({ planRepo: plan, status: 'proposed' });
    assert.equal(proposed.length, 1);
    assert.equal(countProposedAdrs(plan), 1);
    const ctx = buildUserPromptContext(JSON.stringify({ prompt: 'o que falta aprovar por aqui?', session_id: 'adr1' }), plan);
    assert.ok(ctx.includes('ADRs propostos aguardando revisão: 1'));

    const done = setAdrStatus('002', 'accepted', { planRepo: plan });
    assert.equal(done.previous, 'proposed');
    const text = fs.readFileSync(path.join(plan, done.file), 'utf8');
    assert.ok(text.includes('status: accepted') && !text.includes('status: proposed'));
    assert.ok(text.includes('# ADR-002: Usar Pagar.me'), 'corpo intacto');
    assert.equal(listAdrs({ planRepo: plan, status: 'proposed' }).length, 0);
    assert.equal(countProposedAdrs(plan), 0);

    // por parte do nome; ambíguo/inexistente falham de forma clara
    assert.equal(setAdrStatus('antigo', 'deprecated', { planRepo: plan, noIndex: true }).status, 'deprecated');
    assert.throws(() => setAdrStatus('999', 'accepted', { planRepo: plan }), /não encontrado/);
    assert.throws(() => setAdrStatus('a', 'accepted', { planRepo: plan }), /ambígua/);
  });
});
