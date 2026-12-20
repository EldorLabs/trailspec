import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { buildProgram } from '../src/cli.js';
import { executeBootstrap } from '../src/commands/bootstrap.js';
import {
  buildSetupModeChoices,
  detectInitContext,
  executeInit,
  executeInteractiveInit,
} from '../src/commands/init.js';
import {
  detectLegacyPlanFiles,
  executeMigratePlan,
} from '../src/commands/migrate-plan.js';
import {
  CircuitBreakerError,
  ScopeViolationError,
  executeRun,
} from '../src/commands/run.js';
import type {
  AgentExecutionResult,
  AgentExecutor,
  AgentInvocationInput,
} from '../src/core/agent-adapter.js';
import {
  CliAgentExecutor,
  formatAgentContextHeader,
  isBinaryAvailable,
  resolveBinaryExecutable,
} from '../src/core/agent-runner.js';
import { isGitRepository } from '../src/core/git-ops.js';
import { HandoffValidationError } from '../src/core/handoff-validator.js';
import { loadLedger } from '../src/core/ledger.js';
import {
  getMemoryIndexPath,
  queryMemory,
} from '../src/core/memory-index.js';
import { readTrailspecConfig } from '../src/core/template-installer.js';
import type { ResultContract } from '../src/core/types.js';

const tempDirs: string[] = [];

function createTempWorkspace(): { root: string; planRepo: string; codeRepo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-test-'));
  tempDirs.push(root);
  const planRepo = path.join(root, 'demo-plan');
  const codeRepo = path.join(root, 'demo-code');
  fs.mkdirSync(planRepo, { recursive: true });
  fs.mkdirSync(codeRepo, { recursive: true });
  return { root, planRepo, codeRepo };
}

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'trailspec-test@example.com'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Trailspec Test'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
}

function commitAll(repoDir: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Trailspec MVP Integration Suite', () => {
  it('trailspec init configura control-plane e execution-plane de forma não-destrutiva', () => {
    const { planRepo, codeRepo } = createTempWorkspace();

    const planInit = executeInit({
      role: 'control-plane',
      targetDir: planRepo,
    });
    assert.equal(planInit.role, 'control-plane');
    assert.ok(fs.existsSync(path.join(planRepo, 'constitution.md')));
    assert.ok(fs.existsSync(path.join(planRepo, 'architecture-map.md')));
    assert.ok(fs.existsSync(path.join(planRepo, 'memory-bank', 'decisions')));
    assert.ok(fs.existsSync(path.join(planRepo, 'stories')));
    for (const target of ['.agent', '.claude', '.opencode']) {
      assert.ok(
        fs.existsSync(path.join(
          planRepo,
          target,
          'skills',
          'surveyor',
          'SKILL.md'
        )),
        `Skill esperada em ${target}/skills/`
      );
    }

    // Conteúdo pré-existente no execution-plane que NÃO pode ser sobrescrito
    fs.writeFileSync(path.join(codeRepo, 'AGENTS.md'), '# Minhas Regras Locais\nREGRA-42\n', 'utf8');
    fs.writeFileSync(path.join(codeRepo, 'GEMINI.md'), '# Gemini Custom\nKEEP-ME\n', 'utf8');
    fs.writeFileSync(path.join(codeRepo, 'CLAUDE.md'), '# Claude Custom\nKEEP-CLAUDE\n', 'utf8');
    fs.writeFileSync(path.join(codeRepo, '.gitignore'), 'dist/\n', 'utf8');
    fs.writeFileSync(
      path.join(codeRepo, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: { test: 'node --test', lint: 'eslint .' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(codeRepo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');

    const codeInit1 = executeInit({
      role: 'execution-plane',
      targetDir: codeRepo,
      planRepo,
    });

    assert.deepEqual(codeInit1.detectedStack?.manifests, ['package.json', 'pyproject.toml']);
    assert.ok(codeInit1.detectedStack?.suggestedTestCommands.includes('npm test'));
    assert.ok(codeInit1.detectedStack?.suggestedLintCommands.includes('npm run lint'));
    assert.ok(fs.existsSync(path.join(codeRepo, 'docs', 'arch-changelog.md')));
    assert.ok(fs.existsSync(path.join(codeRepo, '.agent', 'skills', 'trailblazer', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(codeRepo, '.claude', 'skills', 'sentinel', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(codeRepo, '.opencode', 'skills', 'warden', 'SKILL.md')));

    const agentsContent = fs.readFileSync(path.join(codeRepo, 'AGENTS.md'), 'utf8');
    assert.ok(agentsContent.includes('REGRA-42'));
    assert.ok(agentsContent.includes('<!-- trailspec:start -->'));
    assert.ok(fs.readFileSync(path.join(codeRepo, 'GEMINI.md'), 'utf8').includes('KEEP-ME'));
    assert.ok(fs.readFileSync(path.join(codeRepo, 'CLAUDE.md'), 'utf8').includes('KEEP-CLAUDE'));

    const gitignoreContent = fs.readFileSync(path.join(codeRepo, '.gitignore'), 'utf8');
    assert.ok(gitignoreContent.includes('dist/'));
    assert.ok(gitignoreContent.includes('.trailspec/'));

    // Idempotência: executar novamente não deve duplicar marcadores
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });
    const agentsAfterSecondRun = fs.readFileSync(path.join(codeRepo, 'AGENTS.md'), 'utf8');
    assert.equal(agentsAfterSecondRun.match(/<!-- trailspec:start -->/g)?.length, 1);
  });

  it('trailspec bootstrap executa cartographer em modo read-only e preenche constitution + architecture-map', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    executeInit({ role: 'control-plane', targetDir: planRepo });
    fs.writeFileSync(
      path.join(codeRepo, 'package.json'),
      JSON.stringify({ name: 'brownfield-api', scripts: { test: 'node --test' } }),
      'utf8'
    );
    fs.mkdirSync(path.join(codeRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(codeRepo, 'src', 'server.ts'), 'export const port = 3000;\n', 'utf8');
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });

    const invocations: AgentInvocationInput[] = [];
    const mockExecutor: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        invocations.push(input);
        return {
          exitCode: 0,
          command: 'gemini',
          args: ['-p', input.prompt],
          modelTier: input.modelTier,
          stderr: '',
          stdout: [
            '<!-- trailspec:constitution -->',
            '# Constitution (L0)',
            'Stack oficial: Node.js + TypeScript.',
            '<!-- /trailspec:constitution -->',
            '<!-- trailspec:architecture-map -->',
            '# Architecture Map (L1)',
            '- src/server.ts: HTTP server entrypoint',
            '<!-- /trailspec:architecture-map -->',
          ].join('\n'),
        };
      },
    };

    const boot = await executeBootstrap({
      codeRepo,
      planRepo,
      adapter: 'gemini',
      executor: mockExecutor,
    });

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0]?.role, 'cartographer');
    assert.equal(invocations[0]?.readOnly, true);
    assert.ok(fs.readFileSync(boot.constitutionPath, 'utf8').includes('Node.js + TypeScript'));
    assert.ok(fs.readFileSync(boot.architectureMapPath, 'utf8').includes('src/server.ts'));
  });

  it('trailspec run aborta imediatamente quando há sobreposição de allowed_files entre fases distintas', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    initGitRepo(codeRepo);
    fs.writeFileSync(path.join(codeRepo, 'README.md'), 'init\n', 'utf8');
    commitAll(codeRepo, 'chore: init');

    executeInit({ role: 'control-plane', targetDir: planRepo });
    const storyDir = path.join(planRepo, 'stories', '001-overlap');
    fs.mkdirSync(storyDir, { recursive: true });

    const invalidHandoff = {
      version: '1.0',
      scope: 'files',
      story_id: '001-overlap',
      target_repo: '../demo-code',
      base_branch: 'main',
      feature_branch: 'feat/001-overlap',
      context_slice: {
        summary: 'Testar colisão de File-Affinity',
        architectural_constraints: ['Manter isolamento'],
      },
      phases: [
        {
          id: 'phase-1',
          name: 'Fase 1',
          agent_role: 'trailblazer',
          file_affinity_group: 'core',
          allowed_files: ['src/shared.ts', 'src/a.ts'],
          instructions: 'Editar shared e a',
          acceptance_commands: ['node -e "process.exit(0)"'],
        },
        {
          id: 'phase-2',
          name: 'Fase 2',
          agent_role: 'trailblazer',
          file_affinity_group: 'api',
          depends_on: ['phase-1'],
          allowed_files: ['src/b.ts', './src/shared.ts'],
          instructions: 'Editar b e shared',
          acceptance_commands: ['node -e "process.exit(0)"'],
        },
      ],
      quality_gates: {
        code_review: false,
        max_retries: 3,
      },
      documentation: {
        update_files: ['docs/arch-changelog.md'],
        sync_back_to_plan: true,
      },
    };
    fs.writeFileSync(path.join(storyDir, 'handoff.yaml'), yaml.dump(invalidHandoff), 'utf8');

    let executorCalled = false;
    const mockExecutor: AgentExecutor = {
      async execute() {
        executorCalled = true;
        throw new Error('Executor não deveria ser chamado');
      },
    };

    await assert.rejects(
      () => executeRun({ storyPath: storyDir, executor: mockExecutor }),
      (err: unknown) => {
        assert.ok(err instanceof HandoffValidationError);
        assert.ok(err.message.includes('src/shared.ts'));
        return true;
      }
    );
    assert.equal(executorCalled, false);
  });

  it('trailspec run bloqueia violação de escopo quando trailblazer altera arquivo fora de allowed_files', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    initGitRepo(codeRepo);
    fs.mkdirSync(path.join(codeRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(codeRepo, 'src', 'allowed.js'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(codeRepo, 'src', 'forbidden.js'), 'export const x = 0;\n', 'utf8');
    commitAll(codeRepo, 'chore: base');

    executeInit({ role: 'control-plane', targetDir: planRepo });
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });

    const storyDir = path.join(planRepo, 'stories', '002-scope');
    fs.mkdirSync(storyDir, { recursive: true });
    fs.writeFileSync(
      path.join(storyDir, 'handoff.yaml'),
      yaml.dump({
        version: '1.0',
        scope: 'files',
        story_id: '002-scope',
        target_repo: '../demo-code',
        base_branch: 'main',
        feature_branch: 'feat/002-scope',
        context_slice: {
          summary: 'Validar scope guard',
          architectural_constraints: ['Apenas src/allowed.js'],
        },
        phases: [
          {
            id: 'phase-1',
            name: 'Fase única',
            agent_role: 'trailblazer',
            file_affinity_group: 'core',
            allowed_files: ['src/allowed.js'],
            instructions: 'Atualizar allowed.js',
            acceptance_commands: ['node -e "process.exit(0)"'],
          },
        ],
        quality_gates: { code_review: false, max_retries: 3 },
        documentation: { update_files: ['docs/arch-changelog.md'], sync_back_to_plan: true },
      }),
      'utf8'
    );

    const mockExecutor: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        fs.writeFileSync(path.join(input.cwd, 'src', 'forbidden.js'), 'hacked!\n', 'utf8');
        return {
          exitCode: 0,
          command: 'gemini',
          args: [],
          modelTier: input.modelTier,
          stdout: 'done',
          stderr: '',
        };
      },
    };

    await assert.rejects(
      () => executeRun({ storyPath: storyDir, executor: mockExecutor }),
      (err: unknown) => {
        assert.ok(err instanceof ScopeViolationError);
        assert.deepEqual(err.violations, ['src/forbidden.js']);
        return true;
      }
    );

    const ledger = loadLedger(codeRepo);
    assert.equal(ledger?.status, 'failed');
    assert.equal(ledger?.phases[0]?.scope_check?.passed, false);
  });

  it('trailspec run detecta progresso no Circuit Breaker (erros distintos), aplica model tiering e sincroniza result.yaml', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    initGitRepo(codeRepo);
    fs.mkdirSync(path.join(codeRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(codeRepo, 'src', 'calc.js'), 'export const add = (a, b) => 0;\n', 'utf8');
    fs.writeFileSync(path.join(codeRepo, 'src', 'helper.js'), 'export const id = (x) => x;\n', 'utf8');
    fs.writeFileSync(
      path.join(codeRepo, 'check.mjs'),
      [
        'import { add } from "./src/calc.js";',
        'const v = add(2, 3);',
        'if (v === 0) { console.error("ERR_PHASE_A: soma ainda retorna zero"); process.exit(1); }',
        'if (v === 4) { console.error("ERR_PHASE_B: soma incorreta esperada 5"); process.exit(1); }',
        'if (v !== 5) { console.error("ERR_OTHER"); process.exit(1); }',
        'console.log("PASS calc");',
      ].join('\n'),
      'utf8'
    );
    commitAll(codeRepo, 'chore: initial');

    executeInit({ role: 'control-plane', targetDir: planRepo });
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });

    const storyDir = path.join(planRepo, 'stories', '003-progress');
    fs.mkdirSync(storyDir, { recursive: true });
    fs.writeFileSync(
      path.join(storyDir, 'handoff.yaml'),
      yaml.dump({
        version: '1.0',
        story_id: '003-progress',
        target_repo: '../demo-code',
        base_branch: 'main',
        feature_branch: 'feat/003-progress',
        context_slice: {
          summary: 'Implementar soma correta com tiering e circuit breaker',
          architectural_constraints: ['ESM puro'],
        },
        phases: [
          {
            id: 'phase-1',
            name: 'Lógica mecânica',
            agent_role: 'trailblazer',
            exec_effort: 'mechanical',
            file_affinity_group: 'calc',
            allowed_files: ['src/calc.js'],
            instructions: 'Implementar add(a, b)',
            acceptance_commands: ['node check.mjs'],
          },
          {
            id: 'phase-2',
            name: 'Helper com julgamento',
            agent_role: 'trailblazer',
            exec_effort: 'needs-judgment',
            file_affinity_group: 'helper',
            depends_on: ['phase-1'],
            allowed_files: ['src/helper.js'],
            instructions: 'Refinar helper',
            acceptance_commands: ['node -e "import(\'./src/helper.js\')"'],
          },
        ],
        quality_gates: {
          code_review: true,
          secops_check_command: 'node -e "console.log(\'secops ok\')"',
          max_retries: 3,
        },
        documentation: {
          update_files: ['docs/arch-changelog.md'],
          sync_back_to_plan: true,
        },
      }),
      'utf8'
    );

    const calls: AgentInvocationInput[] = [];
    const mockExecutor: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        calls.push(input);
        if (input.role === 'trailblazer' && input.phaseId === 'phase-1') {
          // Primeira entrega falha com ERR_PHASE_A
          fs.writeFileSync(path.join(input.cwd, 'src', 'calc.js'), 'export const add = (a, b) => 0;\n', 'utf8');
        } else if (input.role === 'sentinel' && input.attempt === 1) {
          // Lê last-error.log e muda para 4 (progresso -> gera ERR_PHASE_B)
          const log = fs.readFileSync(path.join(input.cwd, '.trailspec', 'last-error.log'), 'utf8');
          assert.ok(log.includes('ERR_PHASE_A'));
          fs.writeFileSync(path.join(input.cwd, 'src', 'calc.js'), 'export const add = (a, b) => 4;\n', 'utf8');
        } else if (input.role === 'sentinel' && input.attempt === 2) {
          const log = fs.readFileSync(path.join(input.cwd, '.trailspec', 'last-error.log'), 'utf8');
          assert.ok(log.includes('ERR_PHASE_B'));
          fs.writeFileSync(path.join(input.cwd, 'src', 'calc.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
        } else if (input.role === 'trailblazer' && input.phaseId === 'phase-2') {
          const taskYaml = yaml.load(
            fs.readFileSync(path.join(input.cwd, '.trailspec', 'current-task.yaml'), 'utf8')
          ) as { phase: { id: string } };
          assert.equal(taskYaml.phase.id, 'phase-2');
          fs.writeFileSync(
            path.join(input.cwd, 'src', 'helper.js'),
            'export const id = (x) => x ?? null;\n',
            'utf8'
          );
        } else if (input.role === 'warden') {
          return {
            exitCode: 0,
            command: 'claude',
            args: [],
            modelTier: input.modelTier,
            stdout: 'verdict: "APPROVED"',
            stderr: '',
          };
        }

        return {
          exitCode: 0,
          command: 'claude',
          args: [],
          modelTier: input.modelTier,
          stdout: 'ok',
          stderr: '',
        };
      },
    };

    const runResult = await executeRun({
      storyPath: storyDir,
      adapter: 'claude',
      executor: mockExecutor,
    });

    assert.equal(runResult.storyId, '003-progress');
    assert.equal(runResult.featureBranch, 'feat/003-progress');

    // Verifica Model Tiering (mechanical -> fast, needs-judgment -> reasoning)
    const phase1Builder = calls.find((c) => c.role === 'trailblazer' && c.phaseId === 'phase-1');
    const phase2Builder = calls.find((c) => c.role === 'trailblazer' && c.phaseId === 'phase-2');
    assert.equal(phase1Builder?.modelTier, 'fast');
    assert.equal(phase2Builder?.modelTier, 'reasoning');

    // Verifica Ledger final
    assert.equal(runResult.ledger.phases[0]?.retries_used, 2);
    assert.equal(runResult.ledger.code_review, 'APPROVED');
    assert.equal(runResult.ledger.result_yaml_written, true);
    assert.equal(runResult.ledger.architecture_map_updated, true);

    // Verifica limpeza de arquivos efêmeros em .trailspec/
    assert.equal(fs.existsSync(path.join(codeRepo, '.trailspec', 'current-task.yaml')), false);
    assert.equal(fs.existsSync(path.join(codeRepo, '.trailspec', 'last-error.log')), false);
    assert.equal(fs.existsSync(path.join(codeRepo, '.trailspec', 'state.json')), false);

    // Verifica result.yaml, architecture-map.md e docs/arch-changelog.md
    assert.ok(runResult.resultYamlPath && fs.existsSync(runResult.resultYamlPath));
    const parsedResult = yaml.load(
      fs.readFileSync(runResult.resultYamlPath, 'utf8')
    ) as ResultContract;
    assert.equal(parsedResult.status, 'completed');
    assert.equal(parsedResult.verification.code_review, 'APPROVED');
    assert.equal(parsedResult.verification.secops_check, 'PASS');
    assert.ok(
      fs.readFileSync(path.join(planRepo, 'architecture-map.md'), 'utf8').includes('003-progress')
    );
    assert.ok(
      fs.readFileSync(path.join(codeRepo, 'docs', 'arch-changelog.md'), 'utf8').includes('003-progress')
    );
    // Verifica sincronização automática do índice FTS5 no Control Plane pós-run
    const postRunIndexPath = getMemoryIndexPath(planRepo);
    assert.ok(fs.existsSync(postRunIndexPath), 'index.db deve ser atualizado automaticamente após trailspec run');
    const postRunMemory = queryMemory(planRepo, '003-progress', 5);
    assert.ok(
      postRunMemory.results.some((r) => r.file_path === 'architecture-map.md'),
      'architecture-map.md atualizado deve estar pesquisável no índice pós-run'
    );
  });

  it('trailspec run aborta por travamento quando o mesmo erro exato se repete 2 vezes consecutivas', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    initGitRepo(codeRepo);
    fs.mkdirSync(path.join(codeRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(codeRepo, 'src', 'broken.js'), 'export const ok = false;\n', 'utf8');
    commitAll(codeRepo, 'chore: init');

    executeInit({ role: 'control-plane', targetDir: planRepo });
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });

    const storyDir = path.join(planRepo, 'stories', '004-stall');
    fs.mkdirSync(storyDir, { recursive: true });
    fs.writeFileSync(
      path.join(storyDir, 'handoff.yaml'),
      yaml.dump({
        version: '1.0',
        story_id: '004-stall',
        target_repo: '../demo-code',
        base_branch: 'main',
        feature_branch: 'feat/004-stall',
        context_slice: {
          summary: 'Detectar travamento de erro idêntico',
          architectural_constraints: ['Nenhum'],
        },
        phases: [
          {
            id: 'phase-1',
            name: 'Fase travada',
            agent_role: 'trailblazer',
            file_affinity_group: 'core',
            allowed_files: ['src/broken.js'],
            instructions: 'Corrigir broken.js',
            acceptance_commands: [
              'node -e "console.error(\'FATAL_IDENTICAL_ERROR\'); process.exit(1)"',
            ],
          },
        ],
        quality_gates: { code_review: false, max_retries: 3 },
        documentation: { update_files: ['docs/arch-changelog.md'], sync_back_to_plan: true },
      }),
      'utf8'
    );

    let fixerCalls = 0;
    const mockExecutor: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        if (input.role === 'sentinel') {
          fixerCalls += 1;
        }
        return {
          exitCode: 0,
          command: 'opencode',
          args: [],
          modelTier: input.modelTier,
          stdout: 'no-op',
          stderr: '',
        };
      },
    };

    await assert.rejects(
      () => executeRun({ storyPath: storyDir, adapter: 'opencode', executor: mockExecutor }),
      (err: unknown) => {
        assert.ok(err instanceof CircuitBreakerError);
        assert.equal(err.mode, 'abort_stall');
        return true;
      }
    );

    // Só deve ter tentado 1 vez antes de detectar o mesmo erro consecutivo na re-checagem
    assert.equal(fixerCalls, 1);
    const ledger = loadLedger(codeRepo);
    assert.equal(ledger?.status, 'escalated');
    assert.equal(ledger?.phases[0]?.consecutive_same_error_count, 2);
  });

  it('trailspec init suporta setup dual (--plan-dir + --code-dir) em pastas vazias, projeto existente e modo interativo', async () => {
    // 1. Setup dual via flags do CLI em pastas vazias
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-dual-empty-'));
    tempDirs.push(emptyRoot);
    const emptyPlan = path.join(emptyRoot, 'novo-plan');
    const emptyCode = path.join(emptyRoot, 'novo-code');

    await buildProgram().parseAsync([
      'node',
      'trailspec',
      'init',
      '--plan-dir',
      emptyPlan,
      '--code-dir',
      emptyCode,
      '--adapter',
      'claude',
    ]);

    assert.equal(isGitRepository(emptyPlan), true);
    assert.equal(isGitRepository(emptyCode), true);
    assert.ok(fs.existsSync(path.join(emptyPlan, 'constitution.md')));
    assert.ok(fs.existsSync(path.join(emptyPlan, '.agent', 'skills', 'scout', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(emptyCode, 'docs', 'arch-changelog.md')));
    assert.ok(fs.existsSync(path.join(emptyCode, '.claude', 'skills', 'trailblazer', 'SKILL.md')));
    assert.equal(readTrailspecConfig(emptyCode)?.plan_repo, path.resolve(emptyPlan));
    assert.equal(readTrailspecConfig(emptyPlan)?.code_repo, path.resolve(emptyCode));
    assert.equal(readTrailspecConfig(emptyCode)?.default_adapter, 'claude');

    // 2. Setup dual via flags do CLI em projeto existente (brownfield não-destrutivo)
    const brownRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-dual-brown-'));
    tempDirs.push(brownRoot);
    const brownPlan = path.join(brownRoot, 'legacy-plan');
    const brownCode = path.join(brownRoot, 'legacy-app');
    fs.mkdirSync(path.join(brownCode, 'src'), { recursive: true });
    initGitRepo(brownCode);
    fs.writeFileSync(
      path.join(brownCode, 'package.json'),
      JSON.stringify({ name: 'legacy-app', scripts: { test: 'node --test', lint: 'eslint .' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(brownCode, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(brownCode, 'AGENTS.md'), '# Regras Legadas\nPRESERVAR-ESTE-TEXTO\n', 'utf8');
    fs.writeFileSync(path.join(brownCode, '.gitignore'), 'coverage/\n', 'utf8');
    commitAll(brownCode, 'chore: legacy baseline');

    await buildProgram().parseAsync([
      'node',
      'trailspec',
      'init',
      '--plan-dir',
      brownPlan,
      '--code-dir',
      brownCode,
    ]);

    assert.equal(isGitRepository(brownPlan), true);
    assert.equal(isGitRepository(brownCode), true);
    const preservedAgents = fs.readFileSync(path.join(brownCode, 'AGENTS.md'), 'utf8');
    assert.ok(preservedAgents.includes('PRESERVAR-ESTE-TEXTO'));
    assert.ok(preservedAgents.includes('<!-- trailspec:start -->'));
    const preservedGitignore = fs.readFileSync(path.join(brownCode, '.gitignore'), 'utf8');
    assert.ok(preservedGitignore.includes('coverage/'));
    assert.ok(preservedGitignore.includes('.trailspec/'));
    assert.equal(readTrailspecConfig(brownCode)?.plan_repo, path.resolve(brownPlan));

    // 3. Fluxo interativo brownfield com sugestão ../<pasta>-plan + bootstrap opcional
    const tuiRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-tui-'));
    tempDirs.push(tuiRoot);
    const tuiCode = path.join(tuiRoot, 'meu-servico');
    fs.mkdirSync(path.join(tuiCode, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tuiCode, 'package.json'),
      JSON.stringify({ name: 'meu-servico', scripts: { test: 'node --test' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(tuiCode, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let capturedOut = '';
    stdout.on('data', (chunk: Buffer) => {
      capturedOut += chunk.toString('utf8');
    });

    // Aceita opção padrão (b), aceita ../meu-servico-plan padrão, responde "s" ao bootstrap e escolhe "gemini"
    stdin.end('\n\ns\ngemini\n');

    let bootstrapCalledWith: { codeRepo?: string; planRepo?: string; adapter?: string } | null = null;
    const interactiveResult = await executeInteractiveInit({
      cwd: tuiCode,
      stdin,
      stdout,
      runBootstrap: async (opts) => {
        bootstrapCalledWith = {
          ...(opts.codeRepo ? { codeRepo: opts.codeRepo } : {}),
          ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
          ...(opts.adapter ? { adapter: String(opts.adapter) } : {}),
        };
        return {
          codeRepo: path.resolve(tuiCode),
          planRepo: path.resolve(tuiRoot, 'meu-servico-plan'),
          constitutionPath: path.resolve(tuiRoot, 'meu-servico-plan', 'constitution.md'),
          architectureMapPath: path.resolve(tuiRoot, 'meu-servico-plan', 'architecture-map.md'),
          adapter: 'gemini',
        };
      },
    });

    assert.equal(interactiveResult.mode, 'brownfield');
    assert.ok(capturedOut.includes('meu-servico-plan'));
    assert.equal(
      interactiveResult.dualResult.planResult.targetDir,
      path.resolve(tuiRoot, 'meu-servico-plan')
    );
    assert.deepEqual(bootstrapCalledWith, {
      codeRepo: path.resolve(tuiCode),
      planRepo: path.resolve(tuiRoot, 'meu-servico-plan'),
      adapter: 'gemini',
    });
  });

  it('detecção de CLI ausente ativa Modo Antigravity IDE sem estourar erro no Windows', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    executeInit({ role: 'control-plane', targetDir: planRepo });
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo });

    // Testa verificação de binário existente vs inexistente
    assert.equal(isBinaryAvailable('node'), true);
    assert.equal(isBinaryAvailable('non_existent_cli_xyz_123'), false);

    const runner = new CliAgentExecutor();

    // 1. Caso Bootstrap com CLI ausente
    const bootResult = await executeBootstrap({
      codeRepo,
      planRepo,
      adapter: 'ide-manual',
      executor: runner,
    });

    assert.equal(bootResult.ideHandoff, true);
    const bootstrapTaskFile = path.join(codeRepo, '.trailspec', 'bootstrap-task.md');
    assert.ok(fs.existsSync(bootstrapTaskFile), 'Arquivo .trailspec/bootstrap-task.md deve ser criado');
    const bootstrapTaskContent = fs.readFileSync(bootstrapTaskFile, 'utf8');
    assert.ok(bootstrapTaskContent.includes('Modo Antigravity IDE'));
    assert.ok(bootstrapTaskContent.includes('Cartographer'));
    assert.ok(fs.existsSync(bootResult.constitutionPath));
    assert.ok(fs.existsSync(bootResult.architectureMapPath));

    // 2. Caso Story Run com CLI ausente
    const storyExecution = await runner.execute({
      adapter: 'ide-manual',
      role: 'trailblazer',
      cwd: codeRepo,
      execEffort: 'needs-judgment',
      modelTier: 'reasoning',
      prompt: 'Implementar funcionalidade X no arquivo src/index.ts',
      readOnly: false,
      storyId: '005-ide-mode',
      phaseId: 'phase-1',
      allowedFiles: ['src/index.ts'],
      planRepo,
    });

    assert.equal(storyExecution.exitCode, 0);
    assert.equal(storyExecution.ideHandoff, true);
    assert.ok(storyExecution.stdout.includes('MODO ANTIGRAVITY IDE ATIVADO'));
    const currentTaskYaml = path.join(codeRepo, '.trailspec', 'current-task.yaml');
    assert.ok(fs.existsSync(currentTaskYaml), 'Arquivo .trailspec/current-task.yaml deve estar pronto');

    // 3. Caso CLI ausente (ex: opencode): NÃO deve usar fallback para IDE! Deve exibir erro real do CLI.
    const opencodeExecution = await runner.execute({
      adapter: 'opencode',
      role: 'trailblazer',
      cwd: codeRepo,
      execEffort: 'needs-judgment',
      modelTier: 'reasoning',
      prompt: 'Implementar com opencode',
      readOnly: false,
      storyId: '006-opencode-test',
      phaseId: 'phase-1',
      allowedFiles: ['src/index.ts'],
      planRepo,
    });

    assert.equal(opencodeExecution.ideHandoff, undefined, 'Não deve ativar modo IDE para opencode');
    assert.equal(opencodeExecution.exitCode, 127);
    assert.ok(opencodeExecution.stderr.includes('não foi encontrado no PATH'));

    // 4. Caso Claude instalado no Windows: resolve caminho absoluto do executável
    if (isBinaryAvailable('claude')) {
      const resolved = resolveBinaryExecutable('claude');
      assert.ok(resolved.toLowerCase().includes('claude'));
    }

    // 5. Caso ide-manual explícito: ativa modo IDE diretamente
    const manualExecution = await runner.execute({
      adapter: 'ide-manual',
      role: 'trailblazer',
      cwd: codeRepo,
      execEffort: 'needs-judgment',
      modelTier: 'reasoning',
      prompt: 'Implementar manualmente via IDE',
      readOnly: false,
      storyId: '007-manual-test',
      phaseId: 'phase-1',
      allowedFiles: ['src/index.ts'],
      planRepo,
    });
    assert.equal(manualExecution.ideHandoff, true);
    assert.equal(manualExecution.exitCode, 0);
  });

  it('trailspec memory index e query (SQLite FTS5) indexam frontmatter, ranqueiam resultados e reconstroem índice automaticamente se apagado', async () => {
    const { planRepo } = createTempWorkspace();

    executeInit({ role: 'control-plane', targetDir: planRepo });

    // 1. Verifica .gitignore com .trailspec/ e template de ADR com YAML Frontmatter
    const gitignore = fs.readFileSync(path.join(planRepo, '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('.trailspec/'));

    const templatePath = path.join(planRepo, 'memory-bank', 'decisions', '_template.md');
    assert.ok(fs.existsSync(templatePath), 'Template de ADR deve ser criado no Control Plane');
    const templateContent = fs.readFileSync(templatePath, 'utf8');
    assert.ok(templateContent.includes('title:'));
    assert.ok(templateContent.includes('status:'));
    assert.ok(templateContent.includes('tags:'));
    assert.ok(templateContent.includes('summary:'));

    // 2. Cria ADRs com YAML Frontmatter e um ADR legado sem frontmatter (fallback gracioso)
    const decisionsDir = path.join(planRepo, 'memory-bank', 'decisions');
    fs.writeFileSync(
      path.join(decisionsDir, '001-jwt-stateless.md'),
      [
        '---',
        'title: "ADR-001: Autenticação Stateless com JWT"',
        'status: "accepted"',
        'tags:',
        '  - auth',
        '  - jwt',
        '  - security',
        'summary: "Tokens JWT assinados com RS256 para autenticação stateless entre microserviços."',
        '---',
        '',
        '# ADR-001: Autenticação Stateless com JWT',
        '',
        'Decidimos adotar autenticação stateless com JWT e rotação de chaves JWKS.',
        '',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(decisionsDir, '002-postgres-pool.md'),
      [
        '---',
        'title: "ADR-002: Pool de Conexões PostgreSQL"',
        'status: "accepted"',
        'tags:',
        '  - database',
        '  - postgres',
        'summary: "Configuração de pool PgBouncer com limite máximo de 20 conexões por réplica."',
        '---',
        '',
        '# ADR-002: Pool de Conexões PostgreSQL',
        '',
        'O banco PostgreSQL não armazena sessões de usuário (que ficam no payload jwt).',
        '',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(decisionsDir, '003-legacy-cache.md'),
      [
        '# Cache Local em Memória',
        '',
        'Decisão legada sem frontmatter YAML utilizando TTL de 60 segundos para catálogo.',
        '',
      ].join('\n'),
      'utf8'
    );

    // 3. Indexação via CLI `trailspec memory index`
    const capturedLogs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(' '));
    };

    try {
      await buildProgram().parseAsync([
        'node',
        'trailspec',
        'memory',
        'index',
        '--plan-repo',
        planRepo,
      ]);

      const indexLog = capturedLogs.join('\n');
      assert.ok(indexLog.includes('5 documento(s) indexado(s)'), `Log inesperado: ${indexLog}`);

      const indexDbPath = getMemoryIndexPath(planRepo);
      assert.ok(fs.existsSync(indexDbPath), '.trailspec/index.db deve existir após indexação');

      // 4. Consulta ranqueada via CLI `trailspec memory query --json --limit`
      capturedLogs.length = 0;
      await buildProgram().parseAsync([
        'node',
        'trailspec',
        'memory',
        'query',
        'jwt auth',
        '--limit',
        '2',
        '--json',
        '--plan-repo',
        planRepo,
      ]);

      const parsedJson = JSON.parse(capturedLogs.join('\n')) as {
        rebuiltAutomatically: boolean;
        totalMatches: number;
        results: Array<{
          file_path: string;
          doc_type: string;
          title: string;
          status: string;
          tags: string[];
          summary: string;
          snippet: string;
        }>;
      };

      assert.equal(parsedJson.rebuiltAutomatically, false);
      assert.ok(parsedJson.results.length >= 1 && parsedJson.results.length <= 2);
      assert.equal(parsedJson.results[0]?.file_path, 'memory-bank/decisions/001-jwt-stateless.md');
      assert.equal(parsedJson.results[0]?.doc_type, 'adr');
      assert.equal(parsedJson.results[0]?.status, 'accepted');
      assert.deepEqual(parsedJson.results[0]?.tags, ['auth', 'jwt', 'security']);
      assert.ok(parsedJson.results[0]?.snippet.length > 0);

      // Verifica fallback gracioso no documento sem frontmatter
      const legacyResult = queryMemory(planRepo, 'TTL catálogo', 5);
      assert.equal(legacyResult.results[0]?.file_path, 'memory-bank/decisions/003-legacy-cache.md');
      assert.equal(legacyResult.results[0]?.title, 'Cache Local em Memória');
      assert.ok(legacyResult.results[0]?.summary.includes('TTL de 60 segundos'));

      // 5. Resiliência: apaga .trailspec/index.db e confirma reconstrução automática na query
      fs.unlinkSync(indexDbPath);
      assert.equal(fs.existsSync(indexDbPath), false);

      capturedLogs.length = 0;
      await buildProgram().parseAsync([
        'node',
        'trailspec',
        'memory',
        'query',
        'postgres pool',
        '--json',
        '--plan-repo',
        planRepo,
      ]);

      const rebuiltJson = JSON.parse(capturedLogs.join('\n')) as {
        rebuiltAutomatically: boolean;
        results: Array<{ file_path: string; title: string }>;
      };
      assert.equal(rebuiltJson.rebuiltAutomatically, true);
      assert.equal(fs.existsSync(indexDbPath), true, 'index.db deve ser recriado automaticamente');
      assert.equal(rebuiltJson.results[0]?.file_path, 'memory-bank/decisions/002-postgres-pool.md');
    } finally {
      console.log = originalLog;
    }
  });

  it('trailspec migrate-plan detecta e normaliza legacy plan repo de forma não-destrutiva e atualiza o memory-index', async () => {
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-legacy-plan-'));
    tempDirs.push(legacyRoot);
    const legacyPlanDir = path.join(legacyRoot, 'produto-legado-plan');
    const codeDir = path.join(legacyRoot, 'produto-legado-code');
    fs.mkdirSync(path.join(legacyPlanDir, 'docs'), { recursive: true });
    fs.mkdirSync(codeDir, { recursive: true });

    // 1. Documentos soltos em repositório legado
    fs.writeFileSync(
      path.join(legacyPlanDir, 'PRD-antigo.md'),
      '# PRD Checkout v1\n\nRequisito: Checkout deve suportar pagamento via PIX e cartão.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(legacyPlanDir, 'notas-arquitetura.md'),
      '# Notas\n\nUsamos RabbitMQ para processar webhooks assíncronos de pagamento.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(legacyPlanDir, 'docs', 'rfc-fila.txt'),
      'RFC 01: Dead-letter queue obrigatória após 5 tentativas.\n',
      'utf8'
    );

    // Detecção antes e durante init
    const detectedBefore = detectLegacyPlanFiles(legacyPlanDir);
    assert.deepEqual(detectedBefore, [
      'docs/rfc-fila.txt',
      'notas-arquitetura.md',
      'PRD-antigo.md',
    ]);

    const initResult = executeInit({
      role: 'control-plane',
      targetDir: legacyPlanDir,
    });
    assert.deepEqual(initResult.legacyPlanFiles, detectedBefore);
    assert.ok(
      fs.existsSync(path.join(legacyPlanDir, '.agent', 'skills', 'pathfinder', 'SKILL.md')),
      'Skill pathfinder.md deve ser instalada no Control Plane'
    );

    // 2. Executa migrate-plan com executor mockado
    const invocations: AgentInvocationInput[] = [];
    const mockMigradorExecutor: AgentExecutor = {
      async execute(input): Promise<AgentExecutionResult> {
        invocations.push(input);
        const taskFile = fs.readFileSync(
          path.join(input.cwd, '.trailspec', 'migration-task.md'),
          'utf8'
        );
        assert.ok(taskFile.includes('PRD-antigo.md'));
        assert.ok(taskFile.includes('notas-arquitetura.md'));
        assert.ok(taskFile.includes('docs/rfc-fila.txt'));

        // Contrato De/Para: a IA preenche SOMENTE o plano; o CLI materializa os .md.
        const manifestRaw = fs.readFileSync(
          path.join(input.cwd, '.trailspec', 'migration-manifest.yaml'),
          'utf8'
        );
        assert.ok(manifestRaw.includes('PRD-antigo.md'));
        fs.writeFileSync(
          path.join(input.cwd, '.trailspec', 'migration-plan.yaml'),
          yaml.dump({
            version: '1.0',
            constitution: {
              purpose: 'Checkout com pagamentos via PIX e Cartão; webhooks assíncronos via RabbitMQ.',
              immutable_rules: ['Pagamentos via PIX e Cartão'],
              stack: ['RabbitMQ'],
              conventions: [],
              source_files: ['PRD-antigo.md'],
            },
            architecture_map: {
              overview: 'Checkout Service -> RabbitMQ -> Webhook Worker (DLQ).',
              modules: [{ name: 'Webhook Worker', responsibility: 'Processa webhooks com DLQ' }],
              flows: [],
              integrations: [{ name: 'RabbitMQ', description: 'Fila de webhooks' }],
              current_state: '',
              source_files: ['notas-arquitetura.md'],
            },
            decisions: [
              {
                slug: 'fila-mensageria',
                title: 'Mensageria Assíncrona com RabbitMQ e DLQ',
                status: 'accepted',
                tags: ['rabbitmq', 'webhooks', 'dlq'],
                summary:
                  'Processamento assíncrono de webhooks de pagamento com Dead-Letter Queue após 5 tentativas.',
                context: 'Webhooks de pagamento precisam ser processados de forma assíncrona.',
                decision: 'Usar RabbitMQ com Dead-Letter Queue obrigatória após 5 tentativas.',
                source_files: ['notas-arquitetura.md', 'docs/rfc-fila.txt'],
              },
            ],
            stories: [
              {
                slug: 'checkout-pix',
                title: 'Checkout com PIX',
                status: 'blocked',
                confirmed_facts: ['Suportar PIX e cartão.'],
                assumptions: [],
                blocking_questions: ['Definir gateway PIX.'],
                source_files: ['PRD-antigo.md'],
              },
            ],
            conflicts: [],
          }),
          'utf8'
        );

        return {
          exitCode: 0,
          command: 'gemini',
          args: ['-p'],
          modelTier: input.modelTier,
          stdout: 'migration completed',
          stderr: '',
        };
      },
    };

    const migrateResult = await executeMigratePlan({
      planRepo: legacyPlanDir,
      adapter: 'gemini',
      executor: mockMigradorExecutor,
    });

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0]?.role, 'pathfinder');
    assert.equal(migrateResult.legacyFiles.length, 3);
    assert.ok(fs.existsSync(migrateResult.migrationTaskPath));
    assert.ok(fs.existsSync(migrateResult.migrationReportPath));

    // Regra não-destrutiva: arquivos originais preservados
    assert.ok(fs.existsSync(path.join(legacyPlanDir, 'PRD-antigo.md')));
    assert.ok(fs.existsSync(path.join(legacyPlanDir, 'notas-arquitetura.md')));
    assert.ok(fs.existsSync(path.join(legacyPlanDir, 'docs', 'rfc-fila.txt')));

    // Verifica que o índice SQLite FTS5 foi reconstruído automaticamente após migrate-plan
    assert.ok(fs.existsSync(getMemoryIndexPath(legacyPlanDir)));
    assert.equal(migrateResult.indexResult.countsByType.adr, 1);

    const searchResult = queryMemory(legacyPlanDir, 'rabbitmq dlq', 5);
    assert.equal(
      searchResult.results[0]?.file_path,
      'memory-bank/decisions/001-fila-mensageria.md'
    );
    assert.equal(searchResult.results[0]?.status, 'accepted');

    // 3. Verifica oferta interativa no trailspec init ao detectar legacy plan repo
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let capturedOut = '';
    stdout.on('data', (chunk: Buffer) => {
      capturedOut += chunk.toString('utf8');
    });

    // Modo c (custom), informa legacyPlanDir, informa codeDir, responde 's' para migrate-plan
    stdin.end(`c\n${legacyPlanDir}\n${codeDir}\ns\n`);

    let migrateCallbackPlanRepo: string | null = null;
    const interactiveInit = await executeInteractiveInit({
      cwd: legacyRoot,
      stdin,
      stdout,
      runMigratePlan: async (opts) => {
        migrateCallbackPlanRepo = opts.planRepo ?? null;
        return migrateResult;
      },
    });

    assert.equal(interactiveInit.mode, 'custom');
    assert.equal(migrateCallbackPlanRepo, path.resolve(legacyPlanDir));
    assert.ok(capturedOut.includes('trailspec migrate-plan'));
    assert.ok(interactiveInit.migratePlanResult !== undefined);
  });

  it('observabilidade exibe cabeçalho (modelo/executor), faz streaming stream-json e grava log em .trailspec/logs/', async () => {
    const { planRepo, codeRepo } = createTempWorkspace();
    executeInit({ role: 'control-plane', targetDir: planRepo, adapter: 'claude' });
    fs.writeFileSync(
      path.join(codeRepo, 'package.json'),
      JSON.stringify({ name: 'obs-app', scripts: { test: 'node --test' } }),
      'utf8'
    );
    executeInit({ role: 'execution-plane', targetDir: codeRepo, planRepo, adapter: 'claude' });

    // Configura modelo explícito para validar exibição do Modelo / Tier no cabeçalho
    const configPath = path.join(codeRepo, '.trailspec', 'config.yaml');
    const cfg = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    cfg.adapters = {
      claude: {
        models: {
          'needs-judgment': 'claude-opus-test',
          standard: 'claude-sonnet-4-test',
          mechanical: 'claude-haiku-test',
        },
      },
    };
    fs.writeFileSync(configPath, yaml.dump(cfg), 'utf8');

    // Cria shim temporário de claude no PATH emitindo stream-json
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-fakebin-'));
    tempDirs.push(fakeBinDir);

    const fakeScriptPath = path.join(fakeBinDir, 'fake-claude.mjs');
    fs.writeFileSync(
      fakeScriptPath,
      [
        'import fs from "node:fs";',
        'const stdinData = fs.readFileSync(0, "utf8");',
        'if (!stdinData.includes("cartographer")) { process.stderr.write("missing prompt"); process.exit(2); }',
        'const events = [',
        '  { type: "system", subtype: "init", model: "claude-sonnet-4-test" },',
        '  { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "package.json" } }] } },',
        '  { type: "assistant", message: { content: [{ type: "text", text: "<!-- trailspec:constitution -->\\n# Constitution (L0)\\nExtraido via stream-json\\n<!-- /trailspec:constitution -->\\n<!-- trailspec:architecture-map -->\\n# Architecture Map (L1)\\n- package.json\\n<!-- /trailspec:architecture-map -->" }] } },',
        '  { type: "result", subtype: "success", is_error: false, duration_ms: 42, result: "ok" }',
        '];',
        'for (const ev of events) { process.stdout.write(JSON.stringify(ev) + "\\n"); }',
      ].join('\n'),
      'utf8'
    );

    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(fakeBinDir, 'claude.cmd'),
        `@echo off\r\n"${process.execPath}" "${fakeScriptPath}" %*\r\n`,
        'utf8'
      );
    } else {
      const shPath = path.join(fakeBinDir, 'claude');
      fs.writeFileSync(shPath, `#!/bin/sh\n"${process.execPath}" "${fakeScriptPath}" "$@"\n`, 'utf8');
      fs.chmodSync(shPath, 0o755);
    }

    // Testa helper de cabeçalho sem modelo configurado ("padrão do CLI")
    const defaultHeader = formatAgentContextHeader({
      adapter: 'claude',
      role: 'trailblazer',
      cwd: codeRepo,
      execEffort: 'mechanical',
      modelTier: 'fast',
      prompt: 'hi',
      readOnly: false,
      storyId: '001',
    });
    assert.ok(defaultHeader.includes('padrão do CLI'));
    assert.ok(defaultHeader.includes('effort: mechanical'));

    const originalPath = process.env.PATH ?? '';
    const originalVerbose = process.env.TRAILSPEC_VERBOSE;
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    let capturedStderr = '';

    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      capturedStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write;

    try {
      const bootResult = await executeBootstrap({
        codeRepo,
        planRepo,
        adapter: 'claude',
        verbose: true,
      });

      // 1. Verifica cabeçalho exibido antes do subprocesso
      assert.ok(capturedStderr.includes('Agente/Skill:          cartographer'));
      assert.ok(capturedStderr.includes('Executor:              claude'));
      assert.ok(capturedStderr.includes('claude-sonnet-4-test (effort: standard | tier: reasoning)'));
      assert.ok(capturedStderr.includes(`Diretório de Trabalho: ${codeRepo}`));

      // 2. Verifica streaming em tempo real de atividades do Claude e modo verbose
      assert.ok(capturedStderr.includes('│ [claude] Sessão iniciada (modelo ativo: claude-sonnet-4-test)'));
      assert.ok(capturedStderr.includes('│ [claude] ⚙ Lendo arquivo: package.json'));
      assert.ok(capturedStderr.includes('│ [claude:raw]'));
      assert.ok(capturedStderr.includes('│ [claude] ✓ Concluído em 42ms'));

      // 3. Verifica que o texto limpo reconstruído do stream-json alimentou o bootstrap
      assert.ok(
        fs.readFileSync(bootResult.constitutionPath, 'utf8').includes('Extraido via stream-json')
      );
      assert.ok(
        fs.readFileSync(bootResult.architectureMapPath, 'utf8').includes('- package.json')
      );

      // 4. Verifica gravação do log integral em .trailspec/logs/<timestamp>-<skill>.log
      assert.ok(bootResult.logPath && fs.existsSync(bootResult.logPath));
      assert.ok(bootResult.logPath.includes(path.join('.trailspec', 'logs')));
      assert.ok(bootResult.logPath.endsWith('-cartographer.log'));
      const logContent = fs.readFileSync(bootResult.logPath, 'utf8');
      assert.ok(logContent.includes('Agente/Skill:          cartographer'));
      assert.ok(logContent.includes('"type":"tool_use","name":"Read"'));
      assert.ok(logContent.includes('EXIT CODE: 0'));
    } finally {
      process.stderr.write = originalStderrWrite;
      process.env.PATH = originalPath;
      if (originalVerbose === undefined) {
        delete process.env.TRAILSPEC_VERBOSE;
      } else {
        process.env.TRAILSPEC_VERBOSE = originalVerbose;
      }
    }
  });

  it('trailspec init classifica cwd em empty / code / docs e ordena opções evitando redigitar caminho atual', async () => {
    const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-ctx-'));
    tempDirs.push(baseRoot);

    // 1. Diretório Vazio
    const emptyDir = path.join(baseRoot, 'novo-espaco');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyCtx = detectInitContext(emptyDir);
    assert.equal(emptyCtx.cwdCategory, 'empty');
    assert.equal(emptyCtx.hasCode, false);
    assert.equal(emptyCtx.hasDocs, false);
    const emptyChoices = buildSetupModeChoices(emptyCtx);
    assert.equal(emptyChoices.defaultMode, 'new-project');
    assert.equal(emptyChoices.choices[0]?.value, 'new-project');
    assert.equal(emptyChoices.choices[0]?.label, 'Criar novo projeto completo aqui');

    // 2. Diretório de Código (Execution Plane via pom.xml + src/)
    const javaDir = path.join(baseRoot, 'billing-service');
    fs.mkdirSync(path.join(javaDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(javaDir, 'pom.xml'), '<project></project>\n', 'utf8');
    const codeCtx = detectInitContext(javaDir);
    assert.equal(codeCtx.cwdCategory, 'code');
    assert.equal(codeCtx.hasCode, true);
    assert.equal(codeCtx.suggestedPlanDir, path.join(baseRoot, 'billing-service-plan'));
    const codeChoices = buildSetupModeChoices(codeCtx);
    assert.equal(codeChoices.defaultMode, 'brownfield');
    assert.equal(codeChoices.choices[0]?.value, 'brownfield');
    assert.equal(
      codeChoices.choices[0]?.label,
      'Usar este diretório como Execution Plane (Código)'
    );

    // 3. Diretório de Documentação/Planejamento (sem manifestos de código)
    const docsDir = path.join(baseRoot, 'portal-vendas-plan');
    fs.mkdirSync(path.join(docsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'PRD.md'), '# PRD Portal\n', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'roadmap.yaml'), 'items: []\n', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'docs', 'schema.json'), '{"type":"object"}\n', 'utf8');
    const docsCtx = detectInitContext(docsDir);
    assert.equal(docsCtx.cwdCategory, 'docs');
    assert.equal(docsCtx.hasCode, false);
    assert.equal(docsCtx.hasDocs, true);
    // Retira sufixo -plan para sugerir ../portal-vendas-code
    assert.equal(docsCtx.suggestedCodeDir, path.join(baseRoot, 'portal-vendas-code'));
    const docsChoices = buildSetupModeChoices(docsCtx);
    assert.equal(docsChoices.defaultMode, 'control-plane-here');
    assert.equal(docsChoices.choices[0]?.value, 'control-plane-here');
    assert.equal(
      docsChoices.choices[0]?.label,
      'Usar este diretório como Control Plane (Planejamento)'
    );
    assert.equal(docsChoices.choices[docsChoices.choices.length - 1]?.value, 'custom');

    // 4. Fluxo interativo dentro de diretório de docs assume cwd automaticamente como Control Plane
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let outText = '';
    stdout.on('data', (chunk: Buffer) => {
      outText += chunk.toString('utf8');
    });

    // Aceita opção padrão (d = control-plane-here), aceita suggestedCodeDir (../portal-vendas-code) e recusa migrate-plan (n)
    stdin.end('\n\nn\n');
    const interactiveDocs = await executeInteractiveInit({
      cwd: docsDir,
      stdin,
      stdout,
    });

    assert.equal(interactiveDocs.mode, 'control-plane-here');
    assert.equal(interactiveDocs.dualResult.planResult.targetDir, path.resolve(docsDir));
    assert.equal(
      interactiveDocs.dualResult.codeResult.targetDir,
      path.join(baseRoot, 'portal-vendas-code')
    );
    assert.ok(outText.includes('repositório de documentação/planejamento'));
  });
});
