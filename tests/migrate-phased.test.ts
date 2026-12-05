import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import yaml from 'js-yaml';
import {
  executeMigrateCleanup,
  executeMigratePlan,
  executeMigrateRollback,
} from '../src/commands/migrate-plan.js';
import type { AgentExecutionResult, AgentExecutor } from '../src/core/agent-adapter.js';
import { queryMemory } from '../src/core/memory-index.js';
import { buildMigrationManifest } from '../src/core/migration-manifest.js';
import { materializeMigrationPlan } from '../src/core/migration-materializer.js';
import { validateMigrationPlan, writePlanSkeleton } from '../src/core/migration-plan.js';
import { buildMigrationUnits } from '../src/core/migration-units.js';
import { createZip, extractZip, verifyZip } from '../src/core/zip.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function buildLegacyRepo(): string {
  const repo = tmp('trailspec-2stage-');
  write(
    repo,
    'plan/executed/fase-1-engine-base/SPEC_FASE_1.md',
    '# Spec fase 1\nEngine base.\n\n## Decisões\n- Engine própria.\n'
  );
  write(repo, 'plan/executed/fase-1-engine-base/screenshots/a.png', Buffer.from([1, 2, 3, 4, 5]));
  write(repo, 'plan/executed/fase-2-protecao-caida/SPEC_FASE_2.md', '# Spec fase 2\n');
  write(repo, 'plan/executed/FASE-2-FINAL-STATUS.md', '# Final status fase 2\n');
  write(repo, 'plan/pending/fase-3-lancamento/SPEC_FASE_3.md', '# Spec fase 3\nLançamento na loja.\n');
  write(repo, 'knowledge/CONTEXT.md', '# Contexto do produto\n\nApp de rotina infantil.\n');
  write(repo, 'content/images/x.png', Buffer.from([9, 9, 9]));
  write(repo, 'content/atividades/pack.json', JSON.stringify({ a: 1 }));
  write(repo, 'INICIO.md', '# Inicio\n');
  return repo;
}

const DOC = {
  spec1: 'plan/executed/fase-1-engine-base/SPEC_FASE_1.md',
  spec3: 'plan/pending/fase-3-lancamento/SPEC_FASE_3.md',
  context: 'knowledge/CONTEXT.md',
};

function validPlanObject(): Record<string, unknown> {
  return {
    version: '1.0',
    constitution: {
      purpose: 'Produto X: rotina infantil.',
      immutable_rules: ['Offline-first'],
      stack: ['Flutter'],
      conventions: [],
      source_files: [DOC.context],
    },
    architecture_map: {
      overview: 'App Flutter com engine própria.',
      modules: [{ name: 'Engine', responsibility: 'Executa atividades' }],
      flows: [],
      integrations: [],
      current_state: 'Em loja',
      source_files: [DOC.context],
    },
    decisions: [
      {
        slug: 'engine-propria',
        title: 'Engine própria',
        status: 'accepted',
        tags: ['engine'],
        summary: 'Engine base própria definida na fase 1.',
        context: 'Precisamos de controle total.',
        decision: 'Construir engine própria.',
        source_files: [DOC.spec1],
      },
    ],
    stories: [
      {
        slug: 'fase-3-lancamento',
        title: 'Lançamento na loja',
        status: 'ready',
        confirmed_facts: ['Lançamento previsto'],
        assumptions: [],
        blocking_questions: ['Qual data de lançamento?'],
        source_files: [DOC.spec3],
      },
    ],
    conflicts: [
      {
        topic: 'Público-alvo',
        version_a: '5-10 anos',
        version_b: '3-16 anos',
        adopted: '3-16 (mais recente)',
        suggested_action: 'Atualizar docs',
        source_files: [DOC.context],
      },
    ],
  };
}

/** Mock agent for stage 2: only writes .trailspec/migration-plan.yaml (never Markdown). */
function planExecutor(prompts: string[], opts: { invalidFirst?: boolean } = {}): AgentExecutor {
  return {
    async execute(input): Promise<AgentExecutionResult> {
      prompts.push(input.prompt);
      const manifest = yaml.load(
        fs.readFileSync(path.join(input.cwd, '.trailspec', 'migration-manifest.yaml'), 'utf8')
      ) as { documents: Array<{ path: string }> };
      assert.ok(manifest.documents.length > 0);
      const plan = validPlanObject();
      if (opts.invalidFirst && prompts.length === 1) {
        (plan.decisions as Array<Record<string, unknown>>)[0]!.source_files = ['nao/existe.md'];
      }
      write(input.cwd, '.trailspec/migration-plan.yaml', yaml.dump(plan));
      return {
        exitCode: 0,
        command: 'mock',
        args: [],
        modelTier: input.modelTier,
        stdout: 'ok',
        stderr: '',
      };
    },
  };
}

describe('zip', () => {
  it('faz roundtrip com verificação de CRC e bloqueia path traversal', async () => {
    const src = tmp('zip-src-');
    write(src, 'a/b.txt', 'olá mundo '.repeat(1000));
    write(src, 'bin.png', Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251)));
    write(src, 'vazio.txt', '');
    const zipPath = path.join(tmp('zip-out-'), 'x.zip');
    const res = await createZip(zipPath, [
      { name: 'a/b.txt', absPath: path.join(src, 'a/b.txt') },
      { name: 'bin.png', absPath: path.join(src, 'bin.png') },
      { name: 'vazio.txt', absPath: path.join(src, 'vazio.txt') },
    ]);
    assert.equal(res.count, 3);
    assert.equal((await verifyZip(zipPath)).length, 3);

    const dest = tmp('zip-dest-');
    await extractZip(zipPath, dest);
    assert.equal(
      fs.readFileSync(path.join(dest, 'a/b.txt'), 'utf8'),
      fs.readFileSync(path.join(src, 'a/b.txt'), 'utf8')
    );
    assert.deepEqual(fs.readFileSync(path.join(dest, 'bin.png')), fs.readFileSync(path.join(src, 'bin.png')));
    assert.equal(fs.readFileSync(path.join(dest, 'vazio.txt'), 'utf8'), '');

    const bytes = fs.readFileSync(zipPath);
    bytes[40] = (bytes[40]! + 1) % 256;
    fs.writeFileSync(zipPath, bytes);
    await assert.rejects(() => verifyZip(zipPath));
  });
});

describe('Etapa 1 — manifesto determinístico', () => {
  it('separa documentos de assets/dados e extrai cabeçalhos e primeiras linhas', () => {
    const repo = buildLegacyRepo();
    write(repo, 'knowledge/produto/decisoes/decisoes_produto.md', '# Decisões\n\n## Público\n\nCrianças de 3 a 16.\n');
    write(repo, 'bulk/dados.yaml', 'k: v\n'.repeat(120_000)); // > 400 KB: dado em massa, não documento
    const legacy = [
      'plan/executed/fase-1-engine-base/SPEC_FASE_1.md',
      'plan/executed/fase-1-engine-base/screenshots/a.png',
      'knowledge/CONTEXT.md',
      'knowledge/produto/decisoes/decisoes_produto.md',
      'content/images/x.png',
      'content/atividades/pack.json',
      'bulk/dados.yaml',
    ].map((relativePath) => ({ relativePath, sizeBytes: fs.statSync(path.join(repo, relativePath)).size }));

    const { manifest, manifestPath } = buildMigrationManifest(repo, legacy);
    assert.ok(fs.existsSync(manifestPath));

    const docPaths = manifest.documents.map((d) => d.path);
    assert.ok(docPaths.includes('knowledge/CONTEXT.md'));
    assert.ok(!docPaths.includes('content/images/x.png'));
    assert.ok(!docPaths.includes('content/atividades/pack.json'));
    assert.ok(!docPaths.includes('bulk/dados.yaml'), 'yaml gigante é dado em massa');
    assert.equal(manifest.summary.assets, 4);
    assert.ok(manifest.assets_by_directory.some((g) => g.dir === 'content/images' && g.files === 1));

    const context = manifest.documents.find((d) => d.path === 'knowledge/CONTEXT.md')!;
    assert.deepEqual(context.headings, ['# Contexto do produto']);
    assert.equal(context.lead, 'App de rotina infantil.');
    const decisions = manifest.documents.find((d) => d.path.endsWith('decisoes_produto.md'))!;
    assert.equal(decisions.decision_candidate, true);
  });

  it('condensa o detalhe quando o manifesto passa do orçamento', () => {
    const repo = tmp('manifest-budget-');
    const legacy = [];
    for (let i = 0; i < 60; i++) {
      write(repo, `docs/d${i}.md`, `# Titulo ${i}\n## Sec A\n## Sec B\n\nTexto de abertura bem longo ${'x'.repeat(200)}\n`);
      legacy.push({ relativePath: `docs/d${i}.md`, sizeBytes: 300 });
    }
    const full = buildMigrationManifest(repo, legacy, [], new Map(), 10_000_000);
    const tight = buildMigrationManifest(repo, legacy, [], new Map(), 5_000);
    assert.equal(full.manifest.summary.detail_level, 0);
    assert.ok(tight.manifest.summary.detail_level > 0);
    assert.ok(tight.yamlChars < full.yamlChars);
  });
});

describe('Etapa 2 — contrato De/Para (validação)', () => {
  const known = new Set([DOC.spec1, DOC.spec3, DOC.context]);

  it('rejeita o esqueleto não preenchido', () => {
    const repo = tmp('skeleton-');
    const skeletonPath = writePlanSkeleton(repo);
    const result = validateMigrationPlan(fs.readFileSync(skeletonPath, 'utf8'), known);
    assert.equal(result.plan, undefined);
    assert.ok(result.errors.some((e) => e.includes('constitution.purpose')));
  });

  it('rejeita caminhos inventados, status inválido e slugs duplicados', () => {
    const plan = validPlanObject();
    const decision = (plan.decisions as Array<Record<string, unknown>>)[0]!;
    decision.source_files = ['nao/existe.md'];
    decision.status = 'maybe';
    (plan.decisions as Array<Record<string, unknown>>).push({ ...decision, source_files: [DOC.spec1], status: 'accepted' });
    const result = validateMigrationPlan(yaml.dump(plan), known);
    assert.equal(result.plan, undefined);
    assert.ok(result.errors.some((e) => e.includes('não existem no manifesto')));
    assert.ok(result.errors.some((e) => e.includes('status') && e.includes('maybe')));
    assert.ok(result.errors.some((e) => e.includes('duplicado')));
  });

  it('aceita um plano válido', () => {
    const result = validateMigrationPlan(yaml.dump(validPlanObject()), known);
    assert.deepEqual(result.errors, []);
    assert.equal(result.plan?.decisions[0]?.slug, 'engine-propria');
  });
});

describe('Etapa 3 — materialização determinística', () => {
  it('gera constitution, architecture-map, ADRs, stories e relatório; é idempotente', () => {
    const repo = buildLegacyRepo();
    const legacy = [DOC.spec1, DOC.spec3, DOC.context, 'content/images/x.png'].map((relativePath) => ({
      relativePath,
      sizeBytes: fs.statSync(path.join(repo, relativePath)).size,
    }));
    const units = buildMigrationUnits(legacy);
    const known = new Set(legacy.map((l) => l.relativePath));
    const plan = validateMigrationPlan(yaml.dump(validPlanObject()), known).plan!;
    const ctx = { planRepo: repo, units, promotedUnitIds: new Set<string>(), storyBase: 100 };

    const first = materializeMigrationPlan(plan, ctx);
    assert.deepEqual(first.adrs, ['memory-bank/decisions/001-engine-propria.md']);
    assert.deepEqual(first.stories, ['stories/100-fase-3-lancamento/spec-negocio.md']);

    const adr = fs.readFileSync(path.join(repo, first.adrs[0]!), 'utf8');
    const adrFm = yaml.load(/^---\n([\s\S]*?)\n---/.exec(adr)![1]!) as Record<string, unknown>;
    assert.equal(adrFm.title, 'ADR-001: Engine própria');
    assert.equal(adrFm.status, 'accepted');
    assert.deepEqual(adrFm.tags, ['engine']);
    assert.ok(adr.includes('## Contexto') && adr.includes('## Decisão') && adr.includes(`origem: \`${DOC.spec1}\``));

    const story = fs.readFileSync(path.join(repo, first.stories[0]!), 'utf8');
    assert.ok(story.includes('status: blocked'), 'perguntas bloqueantes forçam status blocked');
    assert.ok(story.includes('## Fatos Confirmados') && story.includes('## Perguntas Bloqueantes'));
    assert.ok(fs.readFileSync(path.join(repo, 'constitution.md'), 'utf8').includes('Produto X'));
    assert.ok(fs.readFileSync(path.join(repo, 'architecture-map.md'), 'utf8').includes('**Engine**'));

    const report = fs.readFileSync(first.reportPath, 'utf8');
    assert.ok(report.includes(`| \`${DOC.spec1}\` | CONSOLIDADO |`));
    assert.ok(report.includes('| `content/images/x.png` | PRESERVADO_REFERENCIA |'));
    assert.ok(report.includes('C-01'));

    // idempotente: mesmo slug => mesmo número, sem duplicar
    materializeMigrationPlan(plan, ctx);
    assert.deepEqual(fs.readdirSync(path.join(repo, 'memory-bank/decisions')).filter((n) => /^\d/.test(n)), [
      '001-engine-propria.md',
    ]);
    assert.deepEqual(fs.readdirSync(path.join(repo, 'stories')).filter((n) => n.endsWith('fase-3-lancamento')), [
      '100-fase-3-lancamento',
    ]);
  });
});

describe('migrate-plan em 3 etapas (ponta a ponta)', () => {
  it('manifesto -> contrato (com reparo) -> materialização -> índice; retoma sem agente; limpa e faz rollback', async () => {
    const repo = buildLegacyRepo();
    const prompts: string[] = [];

    const first = await executeMigratePlan({
      planRepo: repo,
      adapter: 'gemini',
      executor: planExecutor(prompts, { invalidFirst: true }),
    });

    // Contrato: 1ª tentativa rejeitada (caminho inventado), 2ª corrigida
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1]!.includes('REJEITADA') && prompts[1]!.includes('não existem no manifesto'));
    assert.ok(prompts[0]!.includes('NÃO crie arquivos Markdown'));
    assert.equal(first.materialized?.attempts, 2);
    assert.equal(first.materialized?.reusedPlan, false);

    // Etapa 1: manifesto enxuto — assets só agregados
    const manifest = yaml.load(
      fs.readFileSync(path.join(repo, '.trailspec/migration-manifest.yaml'), 'utf8')
    ) as { documents: Array<{ path: string }>; assets_by_directory: Array<{ dir: string }> };
    assert.ok(!manifest.documents.some((d) => d.path.endsWith('.png') || d.path.endsWith('.json')));
    assert.ok(manifest.assets_by_directory.some((g) => g.dir === 'content/images'));

    // Etapa 3: tudo gerado pelo CLI (o agente só escreveu o plano)
    assert.equal(first.materialized?.promotedPhases, 2, 'fases 1 e 2 promovidas sem agente');
    const spec1 = fs.readFileSync(path.join(repo, 'stories/001-engine-base/spec-negocio.md'), 'utf8');
    assert.ok(spec1.includes('origin: migration-deterministic') && spec1.includes('Engine base.'));
    assert.ok(fs.existsSync(path.join(repo, 'stories/100-fase-3-lancamento/spec-negocio.md')));
    assert.ok(fs.readFileSync(path.join(repo, 'memory-bank/decisions/001-engine-propria.md'), 'utf8').includes('ADR-001'));
    assert.ok(fs.existsSync(path.join(repo, 'migration-coverage.md')));

    // Preservação + relatório cruzando inventário × source_files
    assert.ok(fs.existsSync(path.join(repo, 'stories/001-engine-base/legacy/screenshots/a.png')));
    assert.ok(fs.existsSync(path.join(repo, 'memory-bank/legacy/content/images/x.png')));
    assert.ok(fs.existsSync(path.join(repo, 'INICIO.md')), 'originais intactos');
    const report = fs.readFileSync(path.join(repo, 'migration-report.md'), 'utf8');
    assert.ok(report.includes('memory-bank/decisions/001-engine-propria.md'));
    assert.ok(report.includes('| `content/images/x.png` | PRESERVADO_REFERENCIA |'));
    assert.ok(report.includes('| `INICIO.md` | PRESERVADO_REFERENCIA |'));

    // Índice FTS5: ADR, story e legado; ADR rankeia acima do legado
    const types = new Set(queryMemory(repo, 'engine', 20).results.map((r) => r.doc_type));
    assert.ok(types.has('adr') && types.has('story') && types.has('legacy'));
    assert.equal(queryMemory(repo, 'engine', 1).results[0]?.doc_type, 'adr');
    assert.equal(queryMemory(repo, 'Inicio', 5).results[0]?.file_path, 'memory-bank/legacy/INICIO.md');
    assert.ok(first.indexResult.countsByType.adr === 1 && first.indexResult.countsByType.legacy > 0);

    // Reexecução: plano válido existente => zero chamadas de agente, mesmos números
    const promptsRerun: string[] = [];
    const second = await executeMigratePlan({
      planRepo: repo,
      adapter: 'gemini',
      executor: planExecutor(promptsRerun),
    });
    assert.equal(promptsRerun.length, 0);
    assert.equal(second.materialized?.reusedPlan, true);
    assert.deepEqual(fs.readdirSync(path.join(repo, 'memory-bank/decisions')).filter((n) => /^\d/.test(n)), [
      '001-engine-propria.md',
    ]);

    // --restart refaz o contrato com o agente
    const promptsRestart: string[] = [];
    await executeMigratePlan({
      planRepo: repo,
      adapter: 'gemini',
      restart: true,
      executor: planExecutor(promptsRestart),
    });
    assert.equal(promptsRestart.length, 1);

    // Fluxo compartilhado (migrate-plan e init): sem terminal interativo não higieniza, só avisa
    const { runMigrateCleanupFlow } = await import('../src/commands/migrate-cleanup-flow.js');
    const originalTty = process.stdout.isTTY;
    process.stdout.isTTY = false;
    const hints: string[] = [];
    try {
      assert.equal(await runMigrateCleanupFlow({ planRepo: repo, interactiveOnly: true, log: (m) => hints.push(m) }), null);
    } finally {
      process.stdout.isTTY = originalTty;
    }
    assert.ok(hints[0]?.includes('--cleanup --yes'));
    assert.ok(fs.existsSync(path.join(repo, 'INICIO.md')));

    // Limpeza: cancelável e depois real, com backup verificado
    const aborted = await executeMigrateCleanup({ planRepo: repo, confirm: async () => false });
    assert.equal(aborted.aborted, true);
    assert.ok(fs.existsSync(path.join(repo, 'INICIO.md')));

    const cleaned = await executeMigrateCleanup({ planRepo: repo, confirm: async () => true });
    assert.equal(cleaned.filesArchived, cleaned.filesRemoved);
    assert.ok(fs.existsSync(path.join(repo, '.trailspec', 'backup.zip')));
    assert.ok(!fs.existsSync(path.join(repo, 'INICIO.md')));
    assert.ok(!fs.existsSync(path.join(repo, 'plan')), 'diretórios vazios removidos');
    assert.ok(fs.existsSync(path.join(repo, 'memory-bank/legacy/knowledge/CONTEXT.md')));
    assert.equal(queryMemory(repo, 'Contexto produto', 5).results[0]?.doc_type, 'legacy');

    await assert.rejects(
      () => executeMigratePlan({ planRepo: repo, adapter: 'gemini', executor: planExecutor([]) }),
      /já foi migrado e limpo/
    );

    // Rollback restaura a árvore original
    const rb = await executeMigrateRollback({ planRepo: repo });
    assert.equal(rb.filesRestored, cleaned.filesArchived);
    assert.equal(fs.readFileSync(path.join(repo, 'INICIO.md'), 'utf8'), '# Inicio\n');
    assert.deepEqual(
      fs.readFileSync(path.join(repo, 'plan/executed/fase-1-engine-base/screenshots/a.png')),
      Buffer.from([1, 2, 3, 4, 5])
    );
  });

  it('falha de forma clara (e mantém o plano para ajuste) quando a IA não produz um contrato válido', async () => {
    const repo = buildLegacyRepo();
    const lazy: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        return { exitCode: 0, command: 'mock', args: [], modelTier: input.modelTier, stdout: '', stderr: '' };
      },
    };
    await assert.rejects(
      () => executeMigratePlan({ planRepo: repo, adapter: 'gemini', executor: lazy }),
      /migration-plan\.yaml inválido após 3 tentativa/
    );
    assert.ok(fs.existsSync(path.join(repo, '.trailspec/migration-plan.yaml')));
    await assert.rejects(() => executeMigrateCleanup({ planRepo: repo }), /incompleta/);
  });
});
