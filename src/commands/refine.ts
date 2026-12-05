import path from 'node:path';
import {
  CliAgentExecutor,
  resolveAdapterName,
  resolveConfiguredModel,
  resolveModelTier,
  type AgentExecutor,
} from '../core/agent-adapter.js';
import { resolveControlPlaneRepo } from '../core/memory-index.js';
import { withAgentSpinner } from '../core/progress.js';
import { detectStoryStatus, resolveStoryDir, type StoryStatus } from '../core/story-stage.js';
import { readTrailspecConfig, skillPath } from '../core/template-installer.js';
import type { AdapterName } from '../core/types.js';

export interface RefineOptions {
  storyPath: string;
  planRepo?: string;
  cwd?: string;
  adapter?: AdapterName | string;
  model?: string;
  executor?: AgentExecutor;
  verbose?: boolean;
}

export interface RefineResult {
  planRepo: string;
  storyDir: string;
  /** Skill executed; undefined when nothing needed to run. */
  skill?: 'scout' | 'surveyor';
  readyToRun: boolean;
  before: StoryStatus;
  after: StoryStatus;
  message: string;
  ideHandoff?: boolean;
  logPath?: string;
}

/** Skill that must run for a story, from its artifacts (null = ready or completed). */
export function skillForStory(status: StoryStatus): 'scout' | 'surveyor' | null {
  if (status.stage === 'needs-business-spec') return 'scout';
  if (status.stage === 'needs-technical-spec') return 'surveyor';
  return null;
}

export async function executeRefine(options: RefineOptions): Promise<RefineResult> {
  const planRepo = resolveControlPlaneRepo(options.planRepo, options.cwd);
  const storyDir = resolveStoryDir(options.storyPath, planRepo, options.cwd);
  const storyRel = path.relative(planRepo, storyDir).split(path.sep).join('/');
  const before = detectStoryStatus(storyDir);
  const skill = skillForStory(before);

  if (!skill) {
    const message =
      before.stage === 'ready-to-run'
        ? `A história ${before.id} está pronta para execução: trailspec run ${storyRel}`
        : before.stage === 'completed'
          ? `A história ${before.id} já foi concluída (result.yaml). Revise o resultado e promova ADRs.`
          : `A história ${before.id} requer atenção: ${before.next}`;
    return { planRepo, storyDir, readyToRun: before.stage === 'ready-to-run', before, after: before, message };
  }

  const config = readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, config);
  const executor = options.executor ?? new CliAgentExecutor();
  const model = resolveConfiguredModel(adapter, 'standard', config, options.model);
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');

  const prompt =
    skill === 'scout'
      ? [
          `Execute a skill scout (${skillPath(planRepo, 'scout')}) para a história ${storyRel}.`,
          `A pasta ainda não tem spec-negocio.md: crie ${storyRel}/spec-negocio.md a partir do contexto disponível na pasta, de constitution.md, architecture-map.md e memory-bank/decisions.`,
          'Separe Fatos Confirmados, Suposições e Perguntas Bloqueantes; não invente regras nem especifique implementação.',
        ].join(' ')
      : [
          `Execute a skill surveyor (${skillPath(planRepo, 'surveyor')}) para a história ${storyRel}.`,
          `Já existe ${storyRel}/spec-negocio.md. Gere ${storyRel}/spec-tecnica.md e ${storyRel}/handoff.yaml seguindo o contrato do Trailspec.`,
          before.blockingQuestions > 0
            ? `Atenção: há ${before.blockingQuestions} pergunta(s) bloqueante(s) na spec de negócio; se impedirem o refinamento, pare e liste-as.`
            : '',
        ]
          .filter(Boolean)
          .join(' ');

  const result = await withAgentSpinner(
    `Refinando ${before.id} (${skill})`,
    verbose,
    (onProgress) =>
      executor.execute({
        ...(onProgress ? { onProgress } : {}),
        adapter,
        role: skill,
        cwd: planRepo,
        execEffort: 'standard',
        modelTier: resolveModelTier('standard'),
        ...(model ? { model } : {}),
        prompt,
        readOnly: false,
        storyId: before.id,
        planRepo,
        ...(verbose ? { verbose: true } : {}),
      }),
    model
  );

  if (result.exitCode !== 0) {
    throw new Error(
      `Agente ${skill} falhou ao refinar ${before.id} (exit ${result.exitCode}): ${result.stderr || result.stdout}`
    );
  }

  const after = detectStoryStatus(storyDir);
  const message = result.ideHandoff
    ? `Modo IDE: execute a skill ${skill} no chat do IDE para ${storyRel} e rode \`trailspec status\` depois.`
    : `${skill} concluído. Estágio atual: ${after.stage}. Próximo passo: ${after.next}`;
  return {
    planRepo,
    storyDir,
    skill,
    readyToRun: after.stage === 'ready-to-run',
    before,
    after,
    message,
    ...(result.ideHandoff ? { ideHandoff: true } : {}),
    ...(result.logPath ? { logPath: result.logPath } : {}),
  };
}
