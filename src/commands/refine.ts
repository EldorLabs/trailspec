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
import { t } from '../core/i18n.js';
import { BUSINESS_SPEC_NAMES, findSpecFile } from '../core/content-lang.js';
import { businessSpecName, pick, resolveContentLang, technicalSpecName } from '../core/content-lang.js';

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
        ? t(`A história {id} está pronta para execução: trailspec run {storyRel}`, { id: before.id, storyRel: storyRel })
        : before.stage === 'completed'
          ? t(`A história {id} já foi concluída (result.yaml). Revise o resultado e promova ADRs.`, { id: before.id })
          : t(`A história {id} requer atenção: {next}`, { id: before.id, next: before.next });
    return { planRepo, storyDir, readyToRun: before.stage === 'ready-to-run', before, after: before, message };
  }

  const config = readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, config);
  const executor = options.executor ?? new CliAgentExecutor();
  const model = resolveConfiguredModel(adapter, 'standard', config, options.model);
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');

  const lang = resolveContentLang(planRepo);
  const businessSpec = findSpecFile(storyDir, BUSINESS_SPEC_NAMES) ?? businessSpecName(lang);
  const prompt =
    skill === 'scout'
      ? pick(lang, {
          pt: [
            `Execute a skill scout (${skillPath(planRepo, 'scout')}) para a história ${storyRel}.`,
            `A pasta ainda não tem spec de negócio: crie ${storyRel}/${businessSpec} a partir do contexto disponível na pasta, de constitution.md, architecture-map.md e memory-bank/decisions.`,
            'Separe Fatos Confirmados, Suposições e Perguntas Bloqueantes; não invente regras nem especifique implementação.',
          ].join(' '),
          en: [
            `Run the scout skill (${skillPath(planRepo, 'scout')}) for the story ${storyRel}.`,
            `The folder has no business spec yet: create ${storyRel}/${businessSpec} from the context available in the folder, constitution.md, architecture-map.md and memory-bank/decisions.`,
            'Separate Confirmed Facts, Assumptions and Blocking Questions; do not invent rules or specify the implementation.',
          ].join(' '),
        })
      : pick(lang, {
          pt: [
            `Execute a skill surveyor (${skillPath(planRepo, 'surveyor')}) para a história ${storyRel}.`,
            `Já existe ${storyRel}/${businessSpec}. Gere ${storyRel}/${technicalSpecName(lang)} e ${storyRel}/handoff.yaml seguindo o contrato do Trailspec.`,
            before.blockingQuestions > 0
              ? `Atenção: há ${before.blockingQuestions} pergunta(s) bloqueante(s) na spec de negócio; se impedirem o refinamento, pare e liste-as.`
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          en: [
            `Run the surveyor skill (${skillPath(planRepo, 'surveyor')}) for the story ${storyRel}.`,
            `${storyRel}/${businessSpec} already exists. Generate ${storyRel}/${technicalSpecName(lang)} and ${storyRel}/handoff.yaml following the Trailspec contract.`,
            before.blockingQuestions > 0
              ? `Warning: there are ${before.blockingQuestions} blocking question(s) in the business spec; if they prevent refinement, stop and list them.`
              : '',
          ]
            .filter(Boolean)
            .join(' '),
        });

  const result = await withAgentSpinner(
    t('Refinando {id} ({skill})', { id: before.id, skill }),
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
      t(`Agente {skill} falhou ao refinar {id} (exit {exitCode}): {v}`, { skill: skill, id: before.id, exitCode: result.exitCode, v: result.stderr || result.stdout })
    );
  }

  const after = detectStoryStatus(storyDir);
  const message = result.ideHandoff
    ? t(`Modo IDE: execute a skill {skill} no chat do IDE para {storyRel} e rode \`trailspec status\` depois.`, { skill: skill, storyRel: storyRel })
    : t(`{skill} concluído. Estágio atual: {stage}. Próximo passo: {next}`, { skill: skill, stage: after.stage, next: after.next });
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
