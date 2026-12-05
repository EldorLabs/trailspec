#!/usr/bin/env node
import './core/quiet-warnings.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as clack from '@clack/prompts';
import { Command } from 'commander';
import { buildUserPromptContext, resetHookSession } from './commands/hook.js';
import { listAdrs, setAdrStatus } from './commands/adr.js';
import { executeCheckpoint, parseDecisionArg } from './commands/checkpoint.js';
import { executeAnswer, listBlockingQuestions, readStorySpec } from './commands/answer.js';
import { runMigrateCleanupFlow } from './commands/migrate-cleanup-flow.js';
import { executeDoctor } from './commands/doctor.js';
import { executeRefine } from './commands/refine.js';
import { executeBootstrap } from './commands/bootstrap.js';
import {
  executeClackInit,
  executeDualInit,
  executeInit,
  executeInteractiveInit,
  offerClackMigratePlan,
} from './commands/init.js';
import {
  executeMemoryIndex,
  executeMemoryQuery,
  formatMemoryQueryOutput,
} from './commands/memory.js';
import {
  executeMigrateCleanup,
  executeMigratePlan,
  executeMigrateRollback,
} from './commands/migrate-plan.js';
import { executeRun } from './commands/run.js';
import { executePlanStatus, executeStatus } from './commands/status.js';
import { executeValidate } from './commands/validate.js';
import { readTrailspecConfig } from './core/template-installer.js';
import type { AdapterName, PlaneRole, SkillTarget } from './core/types.js';

function parseTargetsOption(raw?: string): SkillTarget[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  const valid: SkillTarget[] = [];
  for (const item of parsed) {
    if (item === 'agent' || item === 'claude' || item === 'opencode') {
      valid.push(item);
    } else {
      throw new Error(`Target de skills inválido: "${item}". Use: agent, claude, opencode.`);
    }
  }
  return valid;
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('trailspec')
    .description(
      'Protocolo aberto e CLI local-first separando Control Plane (*-plan) de Execution Plane (*-code).'
    )
    .version('0.1.0')
    .option('--verbose', 'Exibe logs brutos completos da execução dos agentes no terminal');

  const isVerboseEnabled = (): boolean =>
    Boolean(program.opts<{ verbose?: boolean }>().verbose);

  program.hook('preAction', () => {
    if (isVerboseEnabled()) {
      process.env.TRAILSPEC_VERBOSE = '1';
    }
  });

  program
    .command('init')
    .description(
      'Assistente interativo ou via flags para configurar Control Plane e Execution Plane de forma não-destrutiva.'
    )
    .option('--role <role>', 'Papel único (modo legado): control-plane | execution-plane')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane (com --role execution-plane)')
    .option('--plan-dir <path>', 'Caminho do repositório Control Plane (setup dual sem interatividade)')
    .option('--code-dir <path>', 'Caminho do repositório Execution Plane (setup dual sem interatividade)')
    .option('--dir <path>', 'Diretório alvo (padrão: diretório atual)')
    .option('--adapter <adapter>', 'Adaptador CLI padrão: gemini | claude | opencode')
    .option('--targets <list>', 'Alvos de skills separados por vírgula: agent,claude,opencode')
    .option('--bootstrap', 'Executa trailspec bootstrap ao final do setup dual')
    .action(async (opts: {
      role?: string;
      planRepo?: string;
      planDir?: string;
      codeDir?: string;
      dir?: string;
      adapter?: string;
      targets?: string;
      bootstrap?: boolean;
    }) => {
      const targets = parseTargetsOption(opts.targets);
      const adapter = opts.adapter as AdapterName | undefined;

      if (opts.role) {
        if (opts.role !== 'control-plane' && opts.role !== 'execution-plane') {
          throw new Error(
            `Role inválido: "${opts.role}". Use "control-plane" ou "execution-plane".`
          );
        }
        const result = executeInit({
          role: opts.role as PlaneRole,
          ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
          ...(opts.dir ? { targetDir: opts.dir } : {}),
          ...(targets ? { targets } : {}),
          ...(adapter ? { adapter } : {}),
        });
        console.log(
          `[trailspec init] Papel "${result.role}" configurado em ${result.targetDir} (${result.installedSkills.length} arquivos de skills instalados).`
        );
        if (result.detectedStack && result.detectedStack.manifests.length > 0) {
          console.log(
            `[trailspec init] Stack detectada: ${result.detectedStack.languages.join(', ')} (${result.detectedStack.manifests.join(', ')})`
          );
        }
        if (result.legacyPlanFiles && result.legacyPlanFiles.length > 0) {
          const isTTY = Boolean((process.stdout as { isTTY?: boolean }).isTTY);
          if (isTTY) {
            await offerClackMigratePlan(
              result.targetDir,
              result.legacyPlanFiles,
              adapter ?? 'gemini'
            );
          } else {
            console.log(
              `[trailspec init] Detectados ${result.legacyPlanFiles.length} arquivo(s) legado(s) no Control Plane. Execute \`trailspec migrate-plan --plan-repo "${result.targetDir}"\` para adequar a documentação.`
            );
          }
        }
        return;
      }

      if (opts.planDir || opts.codeDir) {
        if (!opts.planDir || !opts.codeDir) {
          throw new Error(
            'Para setup dual não-interativo, informe ambas as flags --plan-dir <path> e --code-dir <path>.'
          );
        }
        const dual = executeDualInit({
          planDir: opts.planDir,
          codeDir: opts.codeDir,
          ...(targets ? { targets } : {}),
          ...(adapter ? { adapter } : {}),
        });
        console.log(
          `[trailspec init] Setup dual concluído:\n- Control Plane: ${dual.planResult.targetDir}\n- Execution Plane: ${dual.codeResult.targetDir}`
        );
        if (dual.codeResult.detectedStack && dual.codeResult.detectedStack.manifests.length > 0) {
          console.log(
            `[trailspec init] Stack detectada: ${dual.codeResult.detectedStack.languages.join(', ')} (${dual.codeResult.detectedStack.manifests.join(', ')})`
          );
        }
        if (opts.bootstrap) {
          const boot = await executeBootstrap({
            codeRepo: dual.codeResult.targetDir,
            planRepo: dual.planResult.targetDir,
            ...(adapter ? { adapter } : {}),
            ...(isVerboseEnabled() ? { verbose: true } : {}),
          });
          console.log(
            `[trailspec bootstrap] Gerados:\n- ${boot.constitutionPath}\n- ${boot.architectureMapPath}`
          );
        }
        return;
      }

      // Use rich @clack TUI when stdout is a real TTY; fall back to plain readline otherwise.
      const isTTY = Boolean((process.stdout as { isTTY?: boolean }).isTTY);
      if (isTTY) {
        await executeClackInit({
          ...(opts.dir ? { cwd: opts.dir } : {}),
          ...(targets ? { targets } : {}),
          ...(adapter ? { adapter } : {}),
        });
      } else {
        await executeInteractiveInit({
          ...(opts.dir ? { cwd: opts.dir } : {}),
          ...(targets ? { targets } : {}),
          ...(adapter ? { adapter } : {}),
        });
      }
    });

  program
    .command('bootstrap')
    .description(
      'Executa o Cartographer em modo read-only para mapear um repositório existente e gerar constitution.md + architecture-map.md.'
    )
    .option('--code-repo <path>', 'Caminho do repositório Execution Plane (padrão: diretório atual)')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .option('--adapter <adapter>', 'Adaptador CLI: gemini | claude | opencode')
    .option('--model <model>', 'Modelo a usar (sobrescreve .trailspec/config.yaml)')
    .action(async (opts: { codeRepo?: string; planRepo?: string; adapter?: string; model?: string }) => {
      const result = await executeBootstrap({
        ...(opts.codeRepo ? { codeRepo: opts.codeRepo } : {}),
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
        ...(opts.adapter ? { adapter: opts.adapter } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(isVerboseEnabled() ? { verbose: true } : {}),
      });
      console.log(
        `[trailspec bootstrap] Concluído via ${result.adapter}. Gerados:\n- ${result.constitutionPath}\n- ${result.architectureMapPath}`
      );
      if (result.logPath) {
        console.log(`[trailspec bootstrap] Log completo salvo em: ${result.logPath}`);
      }
    });

  program
    .command('hook')
    .description('Hooks determinísticos para agentes (uso interno). Eventos: user-prompt, session-start.')
    .argument('<event>', 'Evento do hook (user-prompt | session-start)')
    .action(async (event: string) => {
      if (event !== 'user-prompt' && event !== 'session-start') {
        throw new Error(`Evento de hook desconhecido: ${event}`);
      }
      let raw = '';
      if (!process.stdin.isTTY) {
        for await (const chunk of process.stdin) raw += String(chunk);
      }
      if (event === 'session-start') {
        resetHookSession(raw);
        return;
      }
      const context = buildUserPromptContext(raw);
      if (context) process.stdout.write(`${context}\n`);
    });

  program
    .command('checkpoint')
    .description('Registra na memória o resultado de uma conversa (nota na história e/ou ADR proposto) para poder limpar o chat (/clear) sem perder nada.')
    .option('--story <história>', 'História que recebe a nota (pasta em stories/)')
    .option('--note <texto>', 'Resumo do que foi decidido, respondido e os próximos passos')
    .option('--decision <título::decisão[::contexto]>', 'Decisão a registrar como ADR proposto (repetível)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .action((opts: { story?: string; note?: string; decision?: string[]; planRepo?: string }) => {
      const result = executeCheckpoint({
        planRepo: opts.planRepo,
        story: opts.story,
        note: opts.note,
        decisions: (opts.decision ?? []).map(parseDecisionArg),
      });
      if (result.progressPath) console.log(`[trailspec checkpoint] Nota registrada em ${result.progressPath}`);
      for (const adr of result.adrs) console.log(`[trailspec checkpoint] ADR proposto: ${adr} (revisar e aceitar)`);
      console.log('[trailspec checkpoint] Memória reindexada. Já é seguro usar /clear.');
    });

  const adrCommand = program
    .command('adr')
    .description('Ciclo de vida dos ADRs (normalmente acionado pela skill navigator após sua confirmação).');
  adrCommand
    .command('list')
    .description('Lista os ADRs (use --status proposed para os que aguardam revisão).')
    .option('--status <status>', 'Filtra por status (proposed | accepted | deprecated | superseded)')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .action((opts: { status?: string; planRepo?: string }) => {
      const adrs = listAdrs({ planRepo: opts.planRepo, status: opts.status });
      if (adrs.length === 0) console.log('[trailspec adr] Nenhum ADR encontrado.');
      for (const a of adrs) console.log(`${a.number} [${a.status}] ${a.title}${a.summary ? ` — ${a.summary}` : ''}`);
    });
  for (const [name, status, label] of [
    ['accept', 'accepted', 'Aceita'],
    ['deprecate', 'deprecated', 'Marca como obsoleto'],
  ] as const) {
    adrCommand
      .command(`${name} <adr>`)
      .description(`${label} o ADR (número ou parte do nome) e reindexa a memória.`)
      .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
      .action((adr: string, opts: { planRepo?: string }) => {
        const r = setAdrStatus(adr, status, { planRepo: opts.planRepo });
        console.log(`[trailspec adr] ADR-${r.number}: ${r.previous} → ${r.status} (${r.file}). Memória reindexada.`);
      });
  }

  program
    .command('answer')
    .description(
      'Responde as perguntas bloqueantes de uma história: viram fatos confirmados e, sem pendências, a história sai de blocked.'
    )
    .argument('<story-path>', 'Pasta da história (ex: stories/100-lancamento)')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .option(
      '--answer <n=texto...>',
      'Resposta à pergunta n (repetível). Sem esta opção, pergunta interativamente.'
    )
    .action(async (storyPath: string, opts: { planRepo?: string; answer?: string[] }) => {
      const base = { storyPath, ...(opts.planRepo ? { planRepo: opts.planRepo } : {}) };
      const answers: Record<number, string> = {};
      for (const item of opts.answer ?? []) {
        const at = item.indexOf('=');
        const n = Number(item.slice(0, at));
        if (at < 1 || !Number.isInteger(n)) throw new Error(`Formato inválido em --answer: "${item}" (use n=texto).`);
        answers[n] = item.slice(at + 1);
      }
      if (!opts.answer?.length) {
        const { text } = readStorySpec(base);
        const questions = listBlockingQuestions(text);
        if (questions.length === 0) {
          console.log('[trailspec answer] Nenhuma pergunta bloqueante em aberto.');
          return;
        }
        if (!process.stdout.isTTY) {
          console.log(questions.map((q) => `${q.index}. ${q.text}`).join('\n'));
          console.log('[trailspec answer] Use --answer "n=texto" para responder em modo não interativo.');
          return;
        }
        for (const q of questions) {
          const reply = await clack.text({ message: `${q.index}. ${q.text}`, placeholder: '(Enter para deixar em aberto)' });
          if (clack.isCancel(reply)) return;
          if (String(reply ?? '').trim()) answers[q.index] = String(reply);
        }
      }
      const result = executeAnswer({ ...base, answers });
      console.log(
        `[trailspec answer] ${result.answered} resposta(s) registrada(s); ${result.remaining} pergunta(s) em aberto${result.statusChanged ? '; história desbloqueada (status: ready)' : ''}.`
      );
    });

  program
    .command('doctor')
    .description('Verifica a instalação do Trailspec (skills, instruções, hook, binários, índice); --fix corrige.')
    .option('--dir <path>', 'Diretório do repositório (padrão: diretório atual)')
    .option('--fix', 'Corrige o que for corrigível, de forma não destrutiva')
    .action((opts: { dir?: string; fix?: boolean }) => {
      const result = executeDoctor({
        ...(opts.dir ? { dir: opts.dir } : {}),
        ...(opts.fix ? { fix: true } : {}),
      });
      if (result.failures > 0) process.exitCode = 1;
    });

  program
    .command('refine')
    .description(
      'Aciona automaticamente scout ou surveyor conforme os artefatos da história.'
    )
    .argument('<story-path>', 'Pasta da história (ex: stories/001-checkout)')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .option('--adapter <adapter>', 'Adaptador CLI: gemini | claude | opencode | ide-manual')
    .option('--model <model>', 'Modelo a usar (sobrescreve .trailspec/config.yaml)')
    .action(async (storyPath: string, opts: { planRepo?: string; adapter?: string; model?: string }) => {
      const result = await executeRefine({
        storyPath,
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
        ...(opts.adapter ? { adapter: opts.adapter } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(isVerboseEnabled() ? { verbose: true } : {}),
      });
      console.log(`[trailspec refine] ${result.message}`);
      if (result.logPath) console.log(`[trailspec refine] Log completo salvo em: ${result.logPath}`);
    });

  program
    .command('migrate-plan')
    .description(
      'Inventaria documentação legada no Control Plane e normaliza para o padrão Trailspec via skill pathfinder.'
    )
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .option('--adapter <adapter>', 'Adaptador CLI: gemini | claude | opencode | ide-manual')
    .option('--model <model>', 'Modelo a usar (sobrescreve .trailspec/config.yaml)')
    .option('--restart', 'Ignora o estado salvo e o migration-plan.yaml existente; a IA preenche o contrato novamente')
    .option('--no-promote', 'Não promove sem agente as fases executadas que já seguem o padrão Spec')
    .option(
      '--cleanup',
      'Após migração completa: gera .trailspec/backup.zip, verifica e remove os arquivos legados originais'
    )
    .option('--no-cleanup', 'Não arquiva/remove os originais ao final da migração (padrão: pergunta e higieniza)')
    .option('--rollback', 'Restaura os arquivos legados originais a partir de .trailspec/backup.zip')
    .option('--yes', 'Não pede confirmação ao higienizar os originais (--cleanup ou ao final da migração)')
    .action(
      async (opts: {
        planRepo?: string;
        adapter?: string;
        model?: string;
        restart?: boolean;
        promote?: boolean;
        cleanup?: boolean;
        rollback?: boolean;
        yes?: boolean;
      }) => {
        if (opts.rollback) {
          const rb = await executeMigrateRollback({
            ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
          });
          console.log(
            `[trailspec migrate-plan] Rollback concluído: ${rb.filesRestored} arquivo(s) restaurado(s) de ${rb.zipPath}.`
          );
          return;
        }
        const runCleanup = async (interactiveOnly: boolean): Promise<void> => {
          await runMigrateCleanupFlow({
            planRepo: opts.planRepo,
            yes: opts.yes,
            interactiveOnly,
          });
        };

        if (opts.cleanup) {
          await runCleanup(false);
          return;
        }

        const result = await executeMigratePlan({
          ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
          ...(opts.adapter ? { adapter: opts.adapter } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.restart ? { restart: true } : {}),
          ...(opts.promote === false ? { noPromote: true } : {}),
          ...(isVerboseEnabled() ? { verbose: true } : {}),
        });
        if (result.ideHandoff) {
          console.log(
            `[trailspec migrate-plan] Modo IDE ativado. Inventário preparado em: ${result.migrationTaskPath}`
          );
        } else if (result.materialized) {
          const m = result.materialized;
          console.log(
            `[trailspec migrate-plan] ${m.filesPreserved} arquivo(s) preservado(s) em legacy/ · ${m.consolidatedFiles} consolidado(s) · ${m.conflicts} conflito(s) para curadoria. Relatório: ${result.migrationReportPath}`
          );
          console.log(
            `[trailspec migrate-plan] Decisões: ${m.decisionSources} fonte(s) detectada(s), ${m.decisionSourcesWithoutAdr} sem ADR (continuam pesquisáveis como "legacy"; ver migration-coverage.md).`
          );
          console.log(
            `[trailspec migrate-plan] Contrato: ${m.planPath} (edite e rode novamente para rematerializar sem agente).`
          );
        } else {
          console.log(
            `[trailspec migrate-plan] Concluído via ${result.adapter} (${result.legacyFiles.length} arquivo(s) legado(s) inventariado(s)).`
          );
        }
        if (result.logPath) {
          console.log(`[trailspec migrate-plan] Log completo salvo em: ${result.logPath}`);
        }
        console.log(
          `[trailspec memory] Índice FTS5 atualizado em ${result.indexResult.indexPath}: ${result.indexResult.indexedCount} documento(s).`
        );
        if (result.materialized && opts.cleanup !== false) {
          await runCleanup(true);
        }
      }
    );

  program
    .command('validate')
    .description('Valida o schema do handoff.yaml e as regras de File-Affinity Scheduling.')
    .argument('<story-path>', 'Caminho da pasta da história ou do arquivo handoff.yaml')
    .action((storyPath: string) => {
      const result = executeValidate(storyPath);
      console.log(
        `[trailspec validate] OK: ${result.handoff.story_id} (${result.orderedPhases.length} fases válidas, max_retries=${result.handoff.quality_gates.max_retries}).`
      );
    });

  program
    .command('run')
    .description('Executa o ciclo completo determinístico de uma história a partir do handoff.yaml.')
    .argument('<story-path>', 'Caminho da pasta da história ou do arquivo handoff.yaml')
    .option('--adapter <adapter>', 'Adaptador CLI: gemini | claude | opencode')
    .option('--model <model>', 'Modelo a usar (sobrescreve .trailspec/config.yaml)')
    .action(async (storyPath: string, opts: { adapter?: string; model?: string }) => {
      const result = await executeRun({
        storyPath,
        ...(opts.adapter ? { adapter: opts.adapter } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(isVerboseEnabled() ? { verbose: true } : {}),
      });
      console.log(
        `[trailspec run] História "${result.storyId}" concluída na branch "${result.featureBranch}".`
      );
      if (result.resultYamlPath) {
        console.log(`[trailspec run] Result gravado em: ${result.resultYamlPath}`);
      }
    });

  program
    .command('status')
    .description(
      'Control Plane: estágio de cada história, índice FTS5 e próximo passo (sem LLM). Execution Plane: configuração e Ledger.'
    )
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .option('--dir <path>', 'Diretório alvo (padrão: diretório atual)')
    .option('--json', 'Saída JSON (somente visão Execution Plane)')
    .action((opts: { planRepo?: string; dir?: string; json?: boolean }) => {
      const dir = path.resolve(opts.dir ?? process.cwd());
      const isControlPlane = Boolean(opts.planRepo) || readTrailspecConfig(dir)?.role === 'control-plane';
      if (isControlPlane && !opts.json) {
        executePlanStatus({
          ...(opts.planRepo ? { planRepo: opts.planRepo } : { planRepo: dir }),
        });
        return;
      }
      console.log(JSON.stringify(executeStatus(opts.dir), null, 2));
    });

  const memoryCmd = program
    .command('memory')
    .description(
      'Indexa e consulta o índice efêmero FTS5 (<plan-repo>/.trailspec/index.db) do Control Plane.'
    );

  memoryCmd
    .command('index')
    .description('Reconstrói .trailspec/index.db a partir dos arquivos Markdown do Control Plane.')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .action((opts: { planRepo?: string }) => {
      const result = executeMemoryIndex({
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
      });
      console.log(
        `[trailspec memory] Índice reconstruído em ${result.indexPath}: ${result.indexedCount} documento(s) indexado(s) (constitution=${result.countsByType.constitution}, architecture=${result.countsByType.architecture}, adr=${result.countsByType.adr}).`
      );
    });

  memoryCmd
    .command('query')
    .description('Busca documentos relevantes no índice FTS5 retornando apenas metadados e trechos.')
    .argument('<term>', 'Termos de busca (ex: "jwt auth")')
    .option('--limit <n>', 'Número máximo de resultados (padrão: 5)', '5')
    .option('--json', 'Retorna saída estruturada em JSON enxuto')
    .option('--plan-repo <path>', 'Caminho do repositório Control Plane')
    .action(
      (
        term: string,
        opts: { limit?: string; json?: boolean; planRepo?: string }
      ) => {
        const parsedLimit = opts.limit ? Number.parseInt(opts.limit, 10) : 5;
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          throw new Error(`Valor inválido para --limit: "${opts.limit}". Informe um inteiro >= 1.`);
        }
        const result = executeMemoryQuery({
          term,
          limit: parsedLimit,
          ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatMemoryQueryOutput(result));
        }
      }
    );

  return program;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return argvReal === selfPath;
  } catch {
    return (
      process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts')
    );
  }
})();

if (isMain) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[trailspec error] ${message}`);
      process.exitCode = 1;
    });
}
