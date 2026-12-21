#!/usr/bin/env node
import './core/quiet-warnings.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as clack from '@clack/prompts';
import { Command } from 'commander';
import { buildPreToolUseBlock, buildUserPromptContext, resetHookSession } from './commands/hook.js';
import { driverForHookFlag, listDrivers } from './core/agent-drivers.js';
import { inputCwd } from './core/agent-hooks.js';
import { listAdrs, setAdrStatus } from './commands/adr.js';
import { executeCheckpoint, parseDecisionArg } from './commands/checkpoint.js';
import { executeAnswer, listBlockingQuestions, readStorySpec } from './commands/answer.js';
import { executeClose, type CloseStatus } from './commands/close.js';
import { executeGuard, type GuardAction } from './commands/guard.js';
import { executeRepos, type ReposAction } from './commands/repos.js';
import { executeRoles } from './commands/roles.js';
import { ROUTABLE_ROLES, isRoutableRole } from './core/roles.js';
import { executeUpdate } from './commands/update.js';
import { checkPhase, finishStory, nearestConfig, phaseStatus, resolveStoryFromCwd, startPhase, type PhaseOutcome } from './commands/phase.js';
import { resolveLink } from './core/code-repos.js';
import { runMigrateCleanupFlow } from './commands/migrate-cleanup-flow.js';
import { executeDoctor } from './commands/doctor.js';
import { executeConfigExport, executeConfigImport } from './commands/config.js';
import { executeDocs } from './commands/docs.js';
import { extensionFiles, loadExtensions } from './core/extension-loader.js';
import { registry } from './core/extension-registry.js';
import { executeEvent, executeMonitor } from './commands/monitor.js';
import { createStoryFromSource } from './core/story-intake.js';
import { executeLaunch, type LaunchKind } from './commands/launch.js';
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
import { executePlanStatus, executeStatus } from './commands/status.js';
import { executeValidate } from './commands/validate.js';
import { readTrailspecConfig } from './core/template-installer.js';
import type { AdapterName, PlaneRole, RoleRoute, SkillTarget } from './core/types.js';
import { t } from './core/i18n.js';
import { formatRootHelp } from './core/help.js';
import { executionPlaneNotice } from './core/setup-notice.js';
import { VERSION } from './core/version.js';
import { colorLevel, logoBlock } from './core/brand.js';

/** `--role-agent scout=meu-refinador` (repeatable) → roles handed to the user's own agents. */
interface LaunchCliOptions {
  planRepo?: string;
  agent?: string;
  model?: string;
  repo?: string;
  dryRun?: boolean;
}

/** `trailspec run|bootstrap|refine`: opens the agent's own session with the slash command typed. */
async function launchShortcut(kind: LaunchKind, storyPath: string | undefined, opts: LaunchCliOptions): Promise<void> {
  const result = await executeLaunch({
    kind,
    ...(storyPath ? { storyPath } : {}),
    ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
  });
  if (!result.launched) {
    console.log(t('[trailspec {kind}] Abriria {label} em {cwd}:\n  {command} {args}', { kind, label: result.plan.driver.label, cwd: result.plan.cwd, command: result.plan.command, args: result.plan.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ') }));
    return;
  }
  process.exitCode = result.exitCode;
}

interface IntakeCliOptions extends LaunchCliOptions {
  title?: string;
  launch: boolean;
}

/** `trailspec refine <arquivo>`: a business story that is already written goes straight to technical refinement. */
async function intakeShortcut(arquivo: string | undefined, opts: IntakeCliOptions): Promise<void> {
    const near = opts.planRepo ? undefined : nearestConfig(process.cwd());
    const config = near?.config;
    const planDir = opts.planRepo
      ? path.resolve(opts.planRepo)
      : config?.role === 'control-plane'
        ? near!.dir
        : config?.plan_repo
          ? resolveLink(near!.dir, config.plan_repo)
          : undefined;
    if (!planDir) {
      throw new Error(t('Não achei o repositório de planejamento. Rode a partir dele (ou do repositório de código vinculado) ou use --plan-repo.'));
    }
    let storyRel: string | undefined;
    if (arquivo || opts.title) {
      if (opts.dryRun) {
        storyRel = 'stories/<NNN>-<título>';
      } else {
        const created = createStoryFromSource({ planRepo: planDir, ...(arquivo ? { source: path.resolve(arquivo) } : {}), ...(opts.title ? { title: opts.title } : {}) });
        storyRel = created.storyRel;
        console.log(t('História criada: {story}', { story: path.join(planDir, created.storyRel) }));
        console.log(t('ID da história: {id} (acompanhe com: trailspec monitor {id})', { id: path.basename(created.storyDir).split('-')[0]! }));
      }
    }
    if (opts.launch === false) {
      if (storyRel) console.log(t('Próximo passo: abra o agente no plano e rode /trailspec-intake {story}', { story: storyRel }));
      return;
    }
    await launchShortcut('intake', storyRel, { ...opts, planRepo: planDir });
}

function parseRoleAgentOptions(raw?: string[]): Record<string, RoleRoute> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const roles: Record<string, RoleRoute> = {};
  for (const item of raw) {
    const eq = item.indexOf('=');
    const role = (eq === -1 ? item : item.slice(0, eq)).trim();
    const agent = (eq === -1 ? '' : item.slice(eq + 1)).trim();
    if (!isRoutableRole(role) || !agent) {
      throw new Error(t('--role-agent inválido: "{item}". Use papel=agente com um papel entre: {roles}.', { item, roles: ROUTABLE_ROLES.join(', ') }));
    }
    roles[role] = { agent };
  }
  return roles;
}

function parseTargetsOption(raw?: string): SkillTarget[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  const valid: SkillTarget[] = [];
  for (const item of parsed) {
    const known = listDrivers().map((driver) => driver.id);
    if (known.includes(item)) {
      valid.push(item);
    } else {
      throw new Error(t(`Target de skills inválido: "{item}". Use: {known}.`, { item, known: known.join(', ') }));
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
    .version(VERSION)
    .option('--verbose', t('Exibe logs brutos completos da execução dos agentes no terminal'));

  // `--version`: the pixel-art mark on a color terminal, the bare number everywhere else (scripts).
  (program as unknown as NodeJS.EventEmitter).prependListener('option:version', () => {
    const block = colorLevel() > 0 ? logoBlock(VERSION, t('Planejamento separado da execução, versionado no Git.')) : '';
    process.stdout.write(block ? ['', block, '', ''].join('\n') : `${VERSION}\n`);
    process.exit(0);
  });

  // Grouped, branded overview instead of commander's flat list; per-command help is unchanged.
  program.helpInformation = () => formatRootHelp(program, VERSION);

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
      t('Assistente interativo ou via flags para configurar Control Plane e Execution Plane de forma não-destrutiva.')
    )
    .option('--role <role>', t('Papel único (modo legado): control-plane | execution-plane'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane (com --role execution-plane)'))
    .option('--plan-dir <path>', t('Caminho do repositório Control Plane (setup dual sem interatividade)'))
    .option('--code-dir <path>', t('Caminho do repositório Execution Plane (setup dual sem interatividade; repetível e aceita curingas como services/* para 1:N)'), (value: string, previous: string[] = []) => [...previous, value])
    .option('--guard-allow <path>', t('Caminho extra que o agente de planejamento pode editar (repetível)'), (value: string, previous: string[] = []) => [...previous, value])
    .option('--dir <path>', t('Diretório alvo (padrão: diretório atual)'))
    .option('--adapter <adapter>', t('Adaptador CLI padrão: agy | claude | opencode'))
    .option('--targets <list>', t('Alvos de skills separados por vírgula: agent,claude,opencode'))
    .option('--role-agent <papel=agente>', t('Usa um agente seu no lugar do padrão para um papel (repetível), ex: scout=meu-refinador'), (value: string, previous: string[] = []) => [...previous, value])
    .option('--bootstrap', 'Abre a sessão do agente com /trailspec-bootstrap ao final do setup dual')
    .action(async (opts: {
      role?: string;
      planRepo?: string;
      planDir?: string;
      codeDir?: string[];
      guardAllow?: string[];
      dir?: string;
      adapter?: string;
      targets?: string;
      bootstrap?: boolean;
      roleAgent?: string[];
    }) => {
      const targets = parseTargetsOption(opts.targets);
      const roles = parseRoleAgentOptions(opts.roleAgent);
      const adapter = opts.adapter as AdapterName | undefined;

      if (opts.role) {
        if (opts.role !== 'control-plane' && opts.role !== 'execution-plane') {
          throw new Error(
            t(`Role inválido: "{role}". Use "control-plane" ou "execution-plane".`, { role: opts.role })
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
          t(`[trailspec init] Papel "{role}" configurado em {targetDir} ({installedSkills} arquivos de skills instalados).`, { role: result.role, targetDir: result.targetDir, installedSkills: result.installedSkills.length })
        );
        if (result.detectedStack && result.detectedStack.manifests.length > 0) {
          console.log(
            `[trailspec init] Stack detectada: ${result.detectedStack.languages.join(', ')} (${result.detectedStack.manifests.join(', ')})`
          );
        }
        for (const [role, route] of Object.entries(roles ?? {})) {
          executeRoles({ action: 'use', role, agent: route.agent, cwd: result.targetDir });
        }
        const notice = result.role === 'execution-plane' ? executionPlaneNotice(result) : undefined;
        if (notice) console.log(`\n${notice}`);
        if (result.legacyPlanFiles && result.legacyPlanFiles.length > 0) {
          const isTTY = Boolean((process.stdout as { isTTY?: boolean }).isTTY);
          if (isTTY) {
            await offerClackMigratePlan(
              result.targetDir,
              result.legacyPlanFiles,
              adapter ?? 'agy'
            );
          } else {
            console.log(
              t(`[trailspec init] Detectados {legacyPlanFiles} arquivo(s) legado(s) no Control Plane. Execute \`trailspec migrate-plan --plan-repo "{targetDir}"\` para adequar a documentação.`, { legacyPlanFiles: result.legacyPlanFiles.length, targetDir: result.targetDir })
            );
          }
        }
        return;
      }

      if (opts.planDir || opts.codeDir) {
        if (!opts.planDir || !opts.codeDir || opts.codeDir.length === 0) {
          throw new Error(
            t('Para setup dual não-interativo, informe ambas as flags --plan-dir <path> e --code-dir <path>.')
          );
        }
        const dual = executeDualInit({
          planDir: opts.planDir,
          codeDir: opts.codeDir[0]!,
          ...(opts.codeDir.length > 1 || opts.codeDir[0]!.includes('*') ? { codeDirs: opts.codeDir } : {}),
          ...(opts.guardAllow && opts.guardAllow.length > 0 ? { guardAllow: opts.guardAllow } : {}),
          ...(targets ? { targets } : {}),
          ...(adapter ? { adapter } : {}),
          ...(roles ? { roles } : {}),
        });
        console.log(
          t(`[trailspec init] Setup dual concluído:\n- Control Plane: {targetDir}\n- Execution Plane: {targetDir2}`, { targetDir: dual.planResult.targetDir, targetDir2: dual.codeResult.targetDir })
        );
        if (dual.codeResult.detectedStack && dual.codeResult.detectedStack.manifests.length > 0) {
          console.log(
            `[trailspec init] Stack detectada: ${dual.codeResult.detectedStack.languages.join(', ')} (${dual.codeResult.detectedStack.manifests.join(', ')})`
          );
        }
        const codeNotice = executionPlaneNotice(dual.codeResult);
        if (codeNotice) console.log(`\n${codeNotice}`);
        if (opts.bootstrap) {
          await launchShortcut('bootstrap', undefined, { planRepo: dual.planResult.targetDir, ...(adapter ? { agent: adapter } : {}) });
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
      t('Abre a sessão do seu agente (ex.: Claude Code) com /trailspec-bootstrap já pedido, para mapear o código existente.')
    )
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .option('--agent <id>', t('Agente a abrir (claude, agent/agy, opencode ou um driver seu); padrão: o do config'))
    .option('--model <model>', t('Modelo a usar na sessão'))
    .option('--dry-run', t('Só mostra o que seria aberto'))
    .action(async (opts: LaunchCliOptions) => launchShortcut('bootstrap', undefined, opts));

  program
    .command('hook', { hidden: true })
    .description(t('Hooks determinísticos para agentes (uso interno). Eventos: user-prompt, session-start, pre-tool-use.'))
    .argument('<event>', 'Evento do hook (user-prompt | session-start | pre-tool-use)')
    .option('--agent <nome>', 'Agente que chama o hook (o `flag` do driver; padrão: claude)', 'claude')
    .action(async (event: string, opts: { agent: string }) => {
      if (event !== 'user-prompt' && event !== 'session-start' && event !== 'pre-tool-use') {
        throw new Error(`Evento de hook desconhecido: ${event}`);
      }
      // The driver of the calling CLI decides everything that differs between CLIs.
      const hooks = driverForHookFlag(opts.agent, process.cwd())?.hooks;
      if (!hooks) {
        throw new Error(`Agente de hook desconhecido: ${opts.agent}`);
      }
      let raw = '';
      if (!process.stdin.isTTY) {
        for await (const chunk of process.stdin) raw += String(chunk);
      }
      raw = hooks.normalizeInput(event, raw);
      const cwd = inputCwd(raw) ?? process.cwd();
      if (event === 'pre-tool-use') {
        const blocked = buildPreToolUseBlock(raw, cwd);
        if (!blocked) return;
        if (hooks.denyOutput) {
          // CLIs that decide from stdout JSON with exit 0 (any other exit code fails open there).
          process.stdout.write(`${hooks.denyOutput(blocked)}\n`);
          return;
        }
        // Default protocol: exit code 2 blocks and stderr goes to the model.
        process.stderr.write(`${blocked}\n`);
        process.exitCode = 2;
        return;
      }
      if (event === 'session-start') {
        resetHookSession(raw, cwd);
        return;
      }
      const context = buildUserPromptContext(raw, cwd, {
        skipRepeatedPrompt: hooks.prompt?.skipRepeatedPrompt === true,
        alwaysFull: hooks.prompt?.alwaysFull === true,
      });
      if (!context) return;
      process.stdout.write(`${hooks.contextOutput ? hooks.contextOutput(context) : context}\n`);
    });

  program
    .command('checkpoint')
    .description(t('Registra na memória o resultado de uma conversa (nota na história e/ou ADR proposto) para poder limpar o chat (/clear) sem perder nada.'))
    .option(t('--story <história>'), t('História que recebe a nota (pasta em stories/)'))
    .option('--note <texto>', t('Resumo do que foi decidido, respondido e os próximos passos'))
    .option(t('--decision <título::decisão[::contexto]>'), t('Decisão a registrar como ADR proposto (repetível)'), (v: string, prev: string[] = []) => [...prev, v])
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action((opts: { story?: string; note?: string; decision?: string[]; planRepo?: string }) => {
      const result = executeCheckpoint({
        planRepo: opts.planRepo,
        story: opts.story,
        note: opts.note,
        decisions: (opts.decision ?? []).map(parseDecisionArg),
      });
      if (result.progressPath) console.log(`[trailspec checkpoint] Nota registrada em ${result.progressPath}`);
      for (const adr of result.adrs) console.log(`[trailspec checkpoint] ADR proposto: ${adr} (revisar e aceitar)`);
      console.log(t('[trailspec checkpoint] Memória reindexada. Já é seguro usar /clear.'));
    });

  const adrCommand = program
    .command('adr')
    .description(t('Ciclo de vida dos ADRs (normalmente acionado pela skill navigator após sua confirmação).'));
  adrCommand
    .command('list')
    .description(t('Lista os ADRs (use --status proposed para os que aguardam revisão).'))
    .option('--status <status>', 'Filtra por status (proposed | accepted | deprecated | superseded)')
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action((opts: { status?: string; planRepo?: string }) => {
      const adrs = listAdrs({ planRepo: opts.planRepo, status: opts.status });
      if (adrs.length === 0) console.log(t('[trailspec adr] Nenhum ADR encontrado.'));
      for (const a of adrs) console.log(`${a.number} [${a.status}] ${a.title}${a.summary ? ` — ${a.summary}` : ''}`);
    });
  for (const [name, status, label] of [
    ['accept', 'accepted', 'Aceita'],
    ['deprecate', 'deprecated', 'Marca como obsoleto'],
  ] as const) {
    adrCommand
      .command(`${name} <adr>`)
      .description(t(`{label} o ADR (número ou parte do nome) e reindexa a memória.`, { label: label }))
      .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
      .action((adr: string, opts: { planRepo?: string }) => {
        const r = setAdrStatus(adr, status, { planRepo: opts.planRepo });
        console.log(t(`[trailspec adr] ADR-{number}: {previous} → {status} ({file}). Memória reindexada.`, { number: r.number, previous: r.previous, status: r.status, file: r.file }));
      });
  }

  program
    .command('answer')
    .description(
      t('Responde as perguntas bloqueantes de uma história: viram fatos confirmados e, sem pendências, a história sai de blocked.')
    )
    .argument('<story-path>', t('Pasta da história (ex: stories/100-lancamento)'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .option(
      '--answer <n=texto...>',
      t('Resposta à pergunta n (repetível). Sem esta opção, pergunta interativamente.')
    )
    .action(async (storyPath: string, opts: { planRepo?: string; answer?: string[] }) => {
      const base = { storyPath, ...(opts.planRepo ? { planRepo: opts.planRepo } : {}) };
      const answers: Record<number, string> = {};
      for (const item of opts.answer ?? []) {
        const at = item.indexOf('=');
        const n = Number(item.slice(0, at));
        if (at < 1 || !Number.isInteger(n)) throw new Error(t(`Formato inválido em --answer: "{item}" (use n=texto).`, { item: item }));
        answers[n] = item.slice(at + 1);
      }
      if (!opts.answer?.length) {
        const { text } = readStorySpec(base);
        const questions = listBlockingQuestions(text);
        if (questions.length === 0) {
          console.log(t('[trailspec answer] Nenhuma pergunta bloqueante em aberto.'));
          return;
        }
        if (!process.stdout.isTTY) {
          console.log(questions.map((q) => `${q.index}. ${q.text}`).join('\n'));
          console.log(t('[trailspec answer] Use --answer "n=texto" para responder em modo não interativo.'));
          return;
        }
        for (const q of questions) {
          const reply = await clack.text({ message: `${q.index}. ${q.text}`, placeholder: t('(Enter para deixar em aberto)') });
          if (clack.isCancel(reply)) return;
          if (String(reply ?? '').trim()) answers[q.index] = String(reply);
        }
      }
      const result = executeAnswer({ ...base, answers });
      console.log(
        t(`[trailspec answer] {answered} resposta(s) registrada(s); {remaining} pergunta(s) em aberto{v}.`, { answered: result.answered, remaining: result.remaining, v: result.statusChanged ? t('; história desbloqueada (status: ready)') : '' })
      );
    });

  program
    .command('close')
    .description(
      t('Fecha uma história executada fora do `trailspec run` (por exemplo, por uma sessão de código), registrando result.yaml manual com as evidências.')
    )
    .argument('<story-path>', t('Pasta da história (ex: stories/100-lancamento)'))
    .requiredOption('--note <texto>', t('O que foi feito e como foi verificado (obrigatório)'))
    .option('--status <status>', t('completed | partial | blocked (padrão: completed)'))
    .option('--pr <ref...>', t('Pull request(s) relacionados (URL ou número)'))
    .option('--commit <sha...>', t('Commit(s) relacionados'))
    .option('--branch <nome>', t('Branch da entrega'))
    .option('--force', t('Substitui um result.yaml existente'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action(
      (
        storyPath: string,
        opts: { note: string; status?: string; pr?: string[]; commit?: string[]; branch?: string; force?: boolean; planRepo?: string }
      ) => {
        const result = executeClose({
          storyPath,
          note: opts.note,
          ...(opts.status ? { status: opts.status as CloseStatus } : {}),
          ...(opts.pr?.length ? { pullRequests: opts.pr } : {}),
          ...(opts.commit?.length ? { commits: opts.commit } : {}),
          ...(opts.branch ? { branch: opts.branch } : {}),
          ...(opts.force ? { force: true } : {}),
          ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
        });
        console.log(
          t(`[trailspec close] {storyId}: {status} (result.yaml manual {action}){v}.`, {
            storyId: result.storyId,
            status: result.status,
            action: result.replaced ? t('substituído') : t('gravado'),
            v: result.specStatusSet ? t(`; spec marcada como {specStatus}`, { specStatus: result.specStatusSet }) : '',
          })
        );
        if (result.hadHandoff) {
          console.log(t('Aviso: esta história tem handoff.yaml; o caminho padrão é `trailspec run`. O fechamento manual fica registrado como execution: manual.'));
        }
      }
    );

  const phaseCommand = program
    .command('phase')
    .description(
      t('Execução interativa: a sessão do seu agente é o executor e estes comandos são as ferramentas determinísticas dela (start, check, finish, status).')
    );
  const emit = (outcome: PhaseOutcome): void => {
    console.log(outcome.text);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
  };
  phaseCommand
    .command('start')
    .description(t('Abre a próxima fase pendente e mostra o que fazer (retoma de onde parou)'))
    .argument('[story-path]', t('Pasta da história (omita para retomar a execução em andamento)'))
    .option('--continue', t('Tenta de novo uma fase parada pelo circuit breaker, depois que o usuário decidiu como seguir'))
    .option('--repo <nome>', t('História com vários repositórios: qual deles (padrão: o repositório em que você está)'))
    .action((storyPath: string | undefined, opts: { continue?: boolean; repo?: string }) =>
      emit(
        startPhase({
          ...(storyPath ? { storyPath } : {}),
          ...(opts.continue ? { continueHalted: true } : {}),
          ...(opts.repo ? { repo: opts.repo } : {}),
        })
      )
    );
  phaseCommand
    .command('check')
    .description(t('Confere escopo, critérios de aceite e secops da fase aberta'))
    .action(async () => emit(await checkPhase()));
  phaseCommand.addHelpText(
    'after',
    `\n${t('Onde rodar: dentro do repositório de CÓDIGO, na sessão do seu agente (o comando /trailspec-run faz isso por você).')}\n\n${t('Exemplo:')}\n  trailspec phase start stories/001-nome   ${t('abre a primeira fase')}\n  trailspec phase check                    ${t('confere escopo e critérios de aceite')}\n  trailspec phase start                    ${t('próxima fase (ou retoma a execução)')}\n  trailspec phase finish --review APPROVED ${t('encerra a história')}\n`
  );
  phaseCommand
    .command('finish')
    .description(t('Encerra a história: documentação, result.yaml e limpeza (todas as fases devem estar aprovadas)'))
    .option('--review <veredito>', t('APPROVED ou CHANGES_REQUESTED, quando o handoff exige code review'))
    .action((opts: { review?: string }) => emit(finishStory({ ...(opts.review ? { review: opts.review } : {}) })));
  phaseCommand
    .command('status')
    .description(t('Mostra as fases e o estado da execução em andamento'))
    .action(() => emit(phaseStatus()));

  const guardCommand = program
    .command('guard')
    .description(t('Gerencia os caminhos extras que o agente pode alterar além do repositório (guard.allow em .trailspec/config.yaml).'));
  const runGuard = (action: GuardAction, paths: string[] = []): void => {
    try {
      const result = executeGuard({ action, paths });
      if (action === 'list') {
        console.log(result.enabled ? t('Guarda ativa em {repo}.', { repo: result.repo }) : t('Guarda desligada em {repo} (guard: false).', { repo: result.repo }));
        if (result.allow.length === 0) console.log(t('Nenhum caminho extra permitido.'));
        for (const entry of result.allow) console.log(`  ${entry}`);
        return;
      }
      if (result.changed.length === 0) console.log(t('Nada mudou.'));
      for (const entry of result.changed) console.log(`${action === 'allow' ? '+' : '-'} ${entry}`);
      if (!result.enabled) console.log(t('Aviso: a guarda está desligada (guard: false); a lista não tem efeito.'));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
  guardCommand
    .command('allow')
    .description(t('Permite alterar também estes caminhos (aceita curingas; relativos partem da raiz do repositório)'))
    .argument('<paths...>', t('Caminhos ou globs, ex: ../shared/** ou docs/*'))
    .action((paths: string[]) => runGuard('allow', paths));
  guardCommand
    .command('remove')
    .description(t('Remove caminhos extras da lista'))
    .argument('<paths...>', t('Os mesmos textos usados em allow'))
    .action((paths: string[]) => runGuard('remove', paths));
  guardCommand
    .command('list')
    .description(t('Mostra a política efetiva da guarda'))
    .action(() => runGuard('list'));

  const rolesCommand = program
    .command('roles')
    .description(
      t('Roteia papéis do Trailspec (scout, surveyor, trailblazer, sentinel, warden, chronicler) para agentes que você já tem e confia; o resto do Trailspec (memória, validação, fases, gates) continua igual.')
    );
  const rolesAction = (fn: () => ReturnType<typeof executeRoles>): void => {
    try {
      fn();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
  rolesCommand
    .command('list')
    .description(t('Mostra quais papéis usam o agente embutido e quais foram roteados'))
    .action(() =>
      rolesAction(() => {
        const result = executeRoles({ action: 'list' });
        for (const role of ROUTABLE_ROLES) {
          const route = result.routes[role];
          console.log(`  ${role.padEnd(12)} ${route ? `→ ${route.agent} (${route.kind ?? 'other'})` : t('embutido')}`);
        }
        return result;
      })
    );
  rolesCommand
    .command('detect')
    .description(t('Lista os agentes, subagentes e skills que já existem neste workspace e na sua pasta de usuário'))
    .action(() =>
      rolesAction(() => {
        const result = executeRoles({ action: 'detect' });
        if (result.detected.length === 0) console.log(t('Nenhum agente encontrado.'));
        for (const agent of result.detected) console.log(`  ${agent.name} (${agent.kind}) — ${agent.source}${agent.description ? `\n      ${agent.description.slice(0, 110)}` : ''}`);
        return result;
      })
    );
  rolesCommand
    .command('use')
    .description(t('Roteia um papel para o seu agente (reescreve a skill do papel como ponte para ele)'))
    .argument('<papel>', t('scout | surveyor | trailblazer | sentinel | warden | chronicler'))
    .argument('<agente>', t('Nome do seu agente, skill ou comando'))
    .option('--kind <tipo>', t('subagent | skill | command | other (padrão: o que foi detectado)'))
    .action((role: string, agent: string, opts: { kind?: string }) =>
      rolesAction(() => {
        const result = executeRoles({ action: 'use', role, agent, ...(opts.kind ? { kind: opts.kind as 'subagent' | 'skill' | 'command' | 'other' } : {}) });
        console.log(t('{role} → {agent}', { role, agent }));
        for (const dir of result.applied) console.log(`  ${dir}`);
        if (result.unknownAgent) console.log(t('Aviso: não encontrei "{agent}" entre os agentes do workspace; confira o nome com `trailspec roles detect`.', { agent }));
        return result;
      })
    );
  rolesCommand
    .command('reset')
    .description(t('Volta um papel para o agente embutido do Trailspec'))
    .argument('<papel>', t('O papel a restaurar'))
    .action((role: string) =>
      rolesAction(() => {
        const result = executeRoles({ action: 'reset', role });
        console.log(result.applied.length === 0 ? t('Nada mudou.') : t('{role}: agente embutido restaurado.', { role }));
        return result;
      })
    );

  const reposCommand = program
    .command('repos')
    .description(t('Vários repositórios de código para um plano (1:N): adiciona, remove e lista os que este planejamento comanda.'));
  const runRepos = (action: ReposAction, paths: string[] = []): void => {
    try {
      const result = executeRepos({ action, paths });
      if (action === 'list') {
        if (result.repos.length === 0) console.log(t('Nenhum repositório de código vinculado.'));
        for (const repo of result.repos) {
          console.log(`  ${repo}`);
          const wildcard = result.wildcards.find((w) => w.entry === repo);
          if (wildcard) {
            console.log(`    ${t('raiz do Execution Plane: {root}', { root: wildcard.root })}`);
            if (wildcard.matches.length === 0) console.log(`    ${t('nenhuma pasta encontrada ainda')}`);
            for (const match of wildcard.matches) console.log(`    - ${path.basename(match)}`);
          }
        }
        return;
      }
      if (result.changed.length === 0) console.log(t('Nada mudou.'));
      for (const repo of result.changed) console.log(`${action === 'add' ? '+' : '-'} ${repo}${result.initialized.includes(repo) ? ` (${t('Execution Plane configurado')})` : ''}`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
  reposCommand
    .command('add')
    .description(t('Vincula repositórios de código e configura o Execution Plane dos que ainda não têm'))
    .argument('<paths...>', t('Pastas dos repositórios de código (ou um curinga entre aspas, ex: "programas/*": a raiz vira o Execution Plane)'))
    .action((paths: string[]) => runRepos('add', paths));
  reposCommand
    .command('remove')
    .description(t('Desvincula repositórios de código (os arquivos deles não são alterados)'))
    .argument('<paths...>', t('Pastas dos repositórios de código'))
    .action((paths: string[]) => runRepos('remove', paths));
  reposCommand
    .command('list')
    .description(t('Lista os repositórios de código vinculados'))
    .action(() => runRepos('list'));

  program
    .command('update')
    .description(
      t('Atualiza skills, hooks, blocos de instrução e .gitignore dos repositórios Trailspec (este, o par vinculado, ou todos os já usados).')
    )
    .argument('[dirs...]', t('Repositórios a atualizar (padrão: o diretório atual)'))
    .option('--all', t('Atualiza todos os repositórios já usados nesta máquina'))
    .option('--scan <pasta>', t('Procura repositórios Trailspec dentro da pasta e os atualiza'))
    .option('--dry-run', t('Só mostra o que seria atualizado'))
    .addHelpText(
      'after',
      `\n${t('Onde rodar: dentro do repositório de planejamento OU do de código; os dois funcionam e o par vinculado é atualizado junto.')}\n\n${t('Exemplos:')}\n  trailspec update                       ${t('este repositório e o par vinculado')}\n  trailspec update --all                 ${t('todos os repositórios já usados nesta máquina (registro em ~/.trailspec/repos.json)')}\n  trailspec update --scan E:\\development ${t('procura repositórios Trailspec na pasta, atualiza e registra')}\n  trailspec update --dry-run             ${t('mostra o que mudaria, sem alterar nada')}\n\n${t('Atualiza: skills, comandos de barra, hooks (incluindo a guarda), blocos de instrução, .gitignore e o índice.')}\n`
    )
    .action((dirs: string[], opts: { all?: boolean; scan?: string; dryRun?: boolean }) => {
      const result = executeUpdate({
        ...(dirs.length ? { dirs } : {}),
        ...(opts.all ? { all: true } : {}),
        ...(opts.scan ? { scan: opts.scan } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
      });
      if (result.repos.some((r) => r.outcome === 'failed')) process.exitCode = 1;
    });

  const configCmd = program
    .command('config')
    .description(t('Exporta e importa a sua configuração pessoal (drivers de agente e, se quiser, extensões) para um colega.'));
  configCmd
    .command('export')
    .description(t('Gera um arquivo com os seus drivers de agente (e, com --with-extensions, as extensões).'))
    .argument('[arquivo]', t('Arquivo de saída (padrão: trailspec-config.yaml)'))
    .option('--with-extensions', t('Inclui o código das extensões (quem importar precisa aprovar cada uma)'))
    .option('--only <ids>', t('Só estes drivers/extensões, separados por vírgula'))
    .action((arquivo: string | undefined, opts: { withExtensions?: boolean; only?: string }) => {
      const result = executeConfigExport({
        ...(arquivo ? { out: arquivo } : {}),
        ...(opts.withExtensions ? { withExtensions: true } : {}),
        ...(opts.only ? { only: opts.only.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      });
      console.log(t('Exportado para {file}', { file: result.file }));
      for (const f of result.drivers) console.log(`  driver     ${f}`);
      for (const f of result.extensions) console.log(`  extensão   ${f}`);
      for (const s of result.skipped) console.log(t('  NÃO exportado {file}: {reason}', { file: s.file, reason: s.reason }));
      for (const w of result.warnings) console.log(`  ! ${w}`);
      console.log(t('Seu colega roda: trailspec config import {file}', { file: path.basename(result.file) }));
    });
  configCmd
    .command('import')
    .description(t('Instala a configuração de um arquivo ou link https (mostra o que muda e pede confirmação).'))
    .argument('<origem>', t('Arquivo, pasta, link https ou repositório Git (…git, git@host:org/repo) gerado por `config export`'))
    .option('--ref <ref>', t('Repositório Git: branch, tag ou commit (fixe uma para ser reproduzível)'))
    .option('--file <caminho>', t('Repositório Git ou pasta: o arquivo lá dentro (padrão: trailspec-config.yaml)'))
    .option('--with-extensions', t('Instala também as extensões do arquivo (código: confirme cada uma)'))
    .option('--overwrite', t('Substitui arquivos que já existem e são diferentes'))
    .option('--dry-run', t('Só mostra o que seria feito'))
    .option('-y, --yes', t('Não pergunta'))
    .action(async (origem: string, opts: { withExtensions?: boolean; overwrite?: boolean; dryRun?: boolean; yes?: boolean; ref?: string; file?: string }) => {
      const result = await executeConfigImport({
        source: origem,
        ...(opts.ref ? { ref: opts.ref } : {}),
        ...(opts.file ? { file: opts.file } : {}),
        ...(opts.withExtensions ? { withExtensions: true } : {}),
        ...(opts.overwrite ? { overwrite: true } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
      });
      console.log(t('Origem: {origin}', { origin: result.origin }));
      const label = { new: t('novo'), same: t('igual'), differs: t('diferente') } as const;
      for (const i of result.items) {
        const done = opts.dryRun ? '' : i.result === 'written' ? ` -> ${t('instalado')}` : i.result === 'kept' ? ` -> ${t('mantido (use --overwrite)')}` : '';
        console.log(`  ${i.kind === 'driver' ? 'driver   ' : 'extensão '} ${i.file}  [${label[i.action]}]${done}`);
      }
      for (const f of result.ignoredExtensions) console.log(t('  extensão {file}: ignorada (é código; use --with-extensions para instalar)', { file: f }));
      if (result.applied) console.log(t('Pronto. Rode `trailspec doctor` num repositório para conferir.'));
    });

  program
    .command('docs')
    .description(t('Abre a documentação no GitHub (guide, forks ou drivers).'))
    .argument('[tema]', t('guide (padrão), forks ou drivers'))
    .option('--no-open', t('Só mostra o link, sem abrir o navegador'))
    .action((tema: string | undefined, opts: { open: boolean }) => {
      const result = executeDocs({ ...(tema ? { topic: tema } : {}), noOpen: !opts.open });
      console.log(result.url);
    });

  program
    .command('monitor')
    .description(t('Painel da história no terminal: fluxo, fases em paralelo, repositórios e atividade, ao vivo.'))
    .argument('[história]', t('ID curto (001), nome da pasta ou caminho; sem nada, todas as histórias em andamento'))
    .option('--once', t('Mostra uma foto do estado e sai'))
    .option('--json', t('Imprime o estado em JSON'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action(async (historia: string | undefined, opts: { once?: boolean; json?: boolean; planRepo?: string }) => {
      await executeMonitor({
        ...(historia ? { story: historia } : {}),
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
        ...(opts.once ? { once: true } : {}),
        ...(opts.json ? { json: true } : {}),
      });
    });

  program
    .command('event')
    .description(t('Publica no painel o que só o orquestrador sabe (PR, pipeline, correção, subagentes).'))
    .argument('<história>', t('ID curto (001), nome da pasta ou caminho'))
    .argument('<alvo>', t('Uma fase (phase-2) ou uma etapa (docs, pr, ci, correction)'))
    .argument('<estado>', t('waiting, running, done ou failed'))
    .option('--repo <nome>', t('Repositório a que o evento se refere'))
    .option('--agents <n>', t('Subagentes trabalhando em paralelo neste alvo'), (v) => Number.parseInt(v, 10))
    .option('--attempt <n>', t('Número da tentativa'), (v) => Number.parseInt(v, 10))
    .option('--note <texto>', t('Observação curta (ex.: Sonar reprovou)'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action((historia: string, alvo: string, estado: string, opts: { repo?: string; agents?: number; attempt?: number; note?: string; planRepo?: string }) => {
      const result = executeEvent({
        story: historia,
        target: alvo,
        status: estado,
        ...(opts.repo ? { repo: opts.repo } : {}),
        ...(opts.agents !== undefined ? { agents: opts.agents } : {}),
        ...(opts.attempt !== undefined ? { attempt: opts.attempt } : {}),
        ...(opts.note ? { note: opts.note } : {}),
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
      });
      console.log(t('Evento registrado: {story} · {target} · {status}', { story: result.story, target: alvo, status: estado }));
    });

  program
    .command('extensions')
    .description(t('Mostra as extensões carregadas (e de onde elas são lidas).'))
    .action(async () => {
      const result = await loadExtensions();
      const files = extensionFiles();
      if (result.loaded.length === 0 && result.errors.length === 0) {
        console.log(t('Nenhuma extensão carregada.'));
        console.log(t('Procuro em ~/.trailspec/extensions e em TRAILSPEC_EXTENSIONS (nunca dentro de repositórios).'));
        return;
      }
      for (const e of registry.extensions()) console.log(`${e.name}  ${e.source}\n  ${e.provides.join(', ') || '-'}`);
      for (const e of result.errors) console.log(t('IGNORADA {file}: {message}', { file: e.file, message: e.message }));
      console.log(t('{n} arquivo(s) examinado(s).', { n: files.length }));
    });

  program
    .command('doctor')
    .description(t('Verifica a instalação do Trailspec (skills, instruções, hook, binários, índice); --fix corrige.'))
    .option('--dir <path>', t('Diretório do repositório (padrão: diretório atual)'))
    .option('--fix', t('Corrige o que for corrigível, de forma não destrutiva'))
    .action((opts: { dir?: string; fix?: boolean }) => {
      const result = executeDoctor({
        ...(opts.dir ? { dir: opts.dir } : {}),
        ...(opts.fix ? { fix: true } : {}),
      });
      if (result.failures > 0) process.exitCode = 1;
    });

  program
    .command('refine')
    .description(t('Abre a sessão do seu agente para refinar. Sem nada, ele pergunta; com uma pasta de história, retoma ela; com um arquivo (ex.: do PO), refina só o técnico.'))
    .argument('[alvo]', t('Pasta da história (stories/001-checkout) ou arquivo com a história de negócio pronta (.md/.txt)'))
    .option('--no-launch', t('Com arquivo: só cria a pasta da história, sem abrir o agente'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .option('--agent <id>', t('Agente a abrir (claude, agent/agy, opencode ou um driver seu); padrão: o do config'))
    .option('--model <model>', t('Modelo a usar na sessão'))
    .option('--dry-run', t('Só mostra o que seria aberto'))
    .action(async (alvo: string | undefined, opts: IntakeCliOptions) => {
      const isFile = alvo !== undefined && fs.existsSync(alvo) && fs.statSync(alvo).isFile();
      return isFile ? intakeShortcut(alvo, opts) : launchShortcut('refine', alvo, opts);
    });

  program
    .command('migrate-plan')
    .description(
      t('Inventaria documentação legada no Control Plane e normaliza para o padrão Trailspec via skill pathfinder.')
    )
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .option('--adapter <adapter>', 'Adaptador CLI: agy | claude | opencode | ide-manual')
    .option('--model <model>', 'Modelo a usar (sobrescreve .trailspec/config.yaml)')
    .option('--restart', 'Ignora o estado salvo e o migration-plan.yaml existente; a IA preenche o contrato novamente')
    .option('--no-promote', t('Não promove sem agente as fases executadas que já seguem o padrão Spec'))
    .option(
      '--cleanup',
      t('Após migração completa: gera .trailspec/backup.zip, verifica e remove os arquivos legados originais')
    )
    .option('--no-cleanup', t('Não arquiva/remove os originais ao final da migração (padrão: pergunta e higieniza)'))
    .option('--rollback', t('Restaura os arquivos legados originais a partir de .trailspec/backup.zip'))
    .option('--yes', t('Não pede confirmação ao higienizar os originais (--cleanup ou ao final da migração)'))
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
            t(`[trailspec migrate-plan] Rollback concluído: {filesRestored} arquivo(s) restaurado(s) de {zipPath}.`, { filesRestored: rb.filesRestored, zipPath: rb.zipPath })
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
            t(`[trailspec migrate-plan] Modo IDE ativado. Inventário preparado em: {migrationTaskPath}`, { migrationTaskPath: result.migrationTaskPath })
          );
        } else if (result.materialized) {
          const m = result.materialized;
          console.log(
            t(`[trailspec migrate-plan] {filesPreserved} arquivo(s) preservado(s) em legacy/ · {consolidatedFiles} consolidado(s) · {conflicts} conflito(s) para curadoria. Relatório: {migrationReportPath}`, { filesPreserved: m.filesPreserved, consolidatedFiles: m.consolidatedFiles, conflicts: m.conflicts, migrationReportPath: result.migrationReportPath })
          );
          console.log(
            t(`[trailspec migrate-plan] Decisões: {decisionSources} fonte(s) detectada(s), {decisionSourcesWithoutAdr} sem ADR (continuam pesquisáveis como "legacy"; ver migration-coverage.md).`, { decisionSources: m.decisionSources, decisionSourcesWithoutAdr: m.decisionSourcesWithoutAdr })
          );
          console.log(
            t(`[trailspec migrate-plan] Contrato: {planPath} (edite e rode novamente para rematerializar sem agente).`, { planPath: m.planPath })
          );
        } else {
          console.log(
            t(`[trailspec migrate-plan] Concluído via {adapter} ({legacyFiles} arquivo(s) legado(s) inventariado(s)).`, { adapter: result.adapter, legacyFiles: result.legacyFiles.length })
          );
        }
        if (result.logPath) {
          console.log(`[trailspec migrate-plan] Log completo salvo em: ${result.logPath}`);
        }
        console.log(
          t(`[trailspec memory] Índice FTS5 atualizado em {indexPath}: {indexedCount} documento(s).`, { indexPath: result.indexResult.indexPath, indexedCount: result.indexResult.indexedCount })
        );
        if (result.materialized && opts.cleanup !== false) {
          await runCleanup(true);
        }
      }
    );

  program
    .command('validate')
    .description('Valida o schema do handoff.yaml e as regras de File-Affinity Scheduling.')
    .argument('<story-path>', t('Caminho da pasta da história ou do arquivo handoff.yaml'))
    .action((storyPath: string) => {
      let target = storyPath;
      if (!fs.existsSync(storyPath)) {
        try {
          target = resolveStoryFromCwd(storyPath, process.cwd());
        } catch {
          /* keep the original path: the validator reports it */
        }
      }
      const result = executeValidate(target);
      console.log(
        t(`[trailspec validate] OK: {story_id} ({orderedPhases} fases válidas, max_retries={max_retries}).`, { story_id: result.handoff.story_id, orderedPhases: result.orderedPhases.length, max_retries: result.handoff.quality_gates.max_retries })
      );
    });

  program
    .command('run')
    .description(t('Abre a sessão do seu agente (ex.: Claude Code) no repositório de código com /trailspec-run <história> já pedido.'))
    .argument('<story-path>', t('Caminho da pasta da história ou do arquivo handoff.yaml'))
    .option('--agent <id>', t('Agente a abrir (claude, agent/agy, opencode ou um driver seu); padrão: o do config'))
    .option('--model <model>', t('Modelo a usar na sessão'))
    .option('--repo <nome>', t('História com vários repositórios: qual deles abrir'))
    .option('--dry-run', t('Só mostra o que seria aberto'))
    .action(async (storyPath: string, opts: LaunchCliOptions) => launchShortcut('run', storyPath, opts));

  program
    .command('status')
    .description(
      t('Control Plane: estágio de cada história, índice FTS5 e próximo passo (sem LLM). Execution Plane: configuração e Ledger.')
    )
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .option('--dir <path>', t('Diretório alvo (padrão: diretório atual)'))
    .option('--json', t('Saída JSON (somente visão Execution Plane)'))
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
      t('Indexa e consulta o índice efêmero FTS5 (<plan-repo>/.trailspec/index.db) do Control Plane.')
    );

  memoryCmd
    .command('index')
    .description(t('Reconstrói .trailspec/index.db a partir dos arquivos Markdown do Control Plane.'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action((opts: { planRepo?: string }) => {
      const result = executeMemoryIndex({
        ...(opts.planRepo ? { planRepo: opts.planRepo } : {}),
      });
      console.log(
        t(`[trailspec memory] Índice reconstruído em {indexPath}: {indexedCount} documento(s) indexado(s) (constitution={constitution}, architecture={architecture}, adr={adr}).`, { indexPath: result.indexPath, indexedCount: result.indexedCount, constitution: result.countsByType.constitution, architecture: result.countsByType.architecture, adr: result.countsByType.adr })
      );
    });

  memoryCmd
    .command('query')
    .description(t('Busca documentos relevantes no índice FTS5 retornando apenas metadados e trechos.'))
    .argument('<term>', 'Termos de busca (ex: "jwt auth")')
    .option('--limit <n>', t('Número máximo de resultados (padrão: 5)'), '5')
    .option('--json', t('Retorna saída estruturada em JSON enxuto'))
    .option('--plan-repo <path>', t('Caminho do repositório Control Plane'))
    .action(
      (
        term: string,
        opts: { limit?: string; json?: boolean; planRepo?: string }
      ) => {
        const parsedLimit = opts.limit ? Number.parseInt(opts.limit, 10) : 5;
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          throw new Error(t(`Valor inválido para --limit: "{limit}". Informe um inteiro >= 1.`, { limit: String(opts.limit) }));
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

/** Loads the extensions and runs the command line. `dist/bin.js` calls it after checking the Node.js version. */
export function runCli(): Promise<void> {
  return loadExtensions()
    .then((loaded) => {
      for (const e of loaded.errors) console.error(`[trailspec] extension skipped (${e.file}): ${e.message}`);
      return buildProgram().parseAsync(process.argv).then(() => undefined);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[trailspec error] ${message}`);
      process.exitCode = 1;
    });
}

if (isMain) void runCli();
