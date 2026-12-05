import fs from 'node:fs';
import path from 'node:path';
import { withAgentSpinner } from '../core/progress.js';
import {
  CliAgentExecutor,
  resolveAdapterName,
  resolveConfiguredModel,
  resolveModelTier,
  type AgentExecutor,
} from '../core/agent-adapter.js';
import { detectStack } from '../core/stack-detector.js';
import { readTrailspecConfig, skillPath } from '../core/template-installer.js';
import type { AdapterName } from '../core/types.js';
import { t } from '../core/i18n.js';
import { pick, resolveContentLang } from '../core/content-lang.js';

export interface BootstrapOptions {
  codeRepo?: string;
  planRepo?: string;
  adapter?: AdapterName | string;
  /** Overrides the model from .trailspec/config.yaml */
  model?: string;
  executor?: AgentExecutor;
  verbose?: boolean;
}

export interface BootstrapResult {
  codeRepo: string;
  planRepo: string;
  constitutionPath: string;
  architectureMapPath: string;
  adapter: AdapterName;
  ideHandoff?: boolean;
  bootstrapTaskPath?: string;
  logPath?: string;
}

function listTopLevelStructure(dir: string): string[] {
  const ignored = new Set([
    '.git',
    'node_modules',
    'dist',
    'dist-test',
    '.trailspec',
    '.venv',
    '__pycache__',
  ]);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((entry) => !ignored.has(entry.name))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
}

function extractDelimitedSection(output: string, tag: string): string | null {
  const startMarker = `<!-- trailspec:${tag} -->`;
  const endMarker = `<!-- /trailspec:${tag} -->`;
  const start = output.indexOf(startMarker);
  const end = output.indexOf(endMarker);
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return output.slice(start + startMarker.length, end).trim();
}

export async function executeBootstrap(
  options: BootstrapOptions = {}
): Promise<BootstrapResult> {
  const codeRepo = path.resolve(options.codeRepo ?? process.cwd());
  const config = readTrailspecConfig(codeRepo);

  const planRepoInput = options.planRepo ?? config?.plan_repo;
  if (!planRepoInput) {
    throw new Error(
      t('Repositório Control Plane não informado. Use --plan-repo <path> ou execute `trailspec init --role execution-plane --plan-repo <path>` antes.')
    );
  }
  const planRepo = path.resolve(planRepoInput);
  if (!fs.existsSync(planRepo)) {
    throw new Error(t(`Repositório Control Plane não encontrado: {planRepo}`, { planRepo: planRepo }));
  }

  const effectiveConfig = config ?? readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, effectiveConfig);
  const executor = options.executor ?? new CliAgentExecutor();
  const stack = detectStack(codeRepo);
  const structure = listTopLevelStructure(codeRepo);

  const lang = resolveContentLang(planRepo);
  const prompt = pick(lang, {
    pt: [
      `Execute a skill cartographer (${skillPath(codeRepo, 'cartographer')}) em modo estritamente read-only no repositorio atual.`,
      `Manifestos detectados: ${stack.manifests.join(', ') || 'nenhum'}.`,
      `Estrutura raiz: ${structure.join(', ') || 'vazia'}.`,
      `Gere as secoes iniciais de constitution.md e architecture-map.md delimitadas por <!-- trailspec:constitution --> e <!-- trailspec:architecture-map -->.`,
    ],
    en: [
      `Run the cartographer skill (${skillPath(codeRepo, 'cartographer')}) in strictly read-only mode on the current repository.`,
      `Detected manifests: ${stack.manifests.join(', ') || 'none'}.`,
      `Root structure: ${structure.join(', ') || 'empty'}.`,
      `Generate the initial sections of constitution.md and architecture-map.md delimited by <!-- trailspec:constitution --> and <!-- trailspec:architecture-map -->.`,
    ],
  }).join(' ');

  const model = resolveConfiguredModel(adapter, 'standard', effectiveConfig, options.model);
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');
  const result = await withAgentSpinner(t('Bootstrap (cartographer)'), verbose, (onProgress) => executor.execute({
    ...(onProgress ? { onProgress } : {}),
    adapter,
    role: 'cartographer',
    cwd: codeRepo,
    execEffort: 'standard',
    modelTier: resolveModelTier('standard'),
    ...(model ? { model } : {}),
    prompt,
    readOnly: true,
    storyId: 'bootstrap',
    planRepo,
    ...(verbose ? { verbose: true } : {}),
  }), model);

  if (result.exitCode !== 0) {
    throw new Error(
      t(`Agente cartographer falhou durante bootstrap (exit {exitCode}): {v}`, { exitCode: result.exitCode, v: result.stderr || result.stdout })
    );
  }

  const parsedConstitution = extractDelimitedSection(result.stdout, 'constitution');
  const parsedArchMap = extractDelimitedSection(result.stdout, 'architecture-map');

  const constitutionPath = path.join(planRepo, 'constitution.md');
  const architectureMapPath = path.join(planRepo, 'architecture-map.md');

  const fallbackConstitution = [
    '# Constitution (L0)',
    '',
    pick(lang, { pt: '## Stack Detectada (Bootstrap Read-Only)', en: '## Detected Stack (Read-Only Bootstrap)' }),
    `- **${pick(lang, { pt: 'Linguagens', en: 'Languages' })}:** ${stack.languages.join(', ') || pick(lang, { pt: 'Não identificada', en: 'Not identified' })}`,
    `- **${pick(lang, { pt: 'Manifestos', en: 'Manifests' })}:** ${stack.manifests.join(', ') || pick(lang, { pt: 'Nenhum', en: 'None' })}`,
    `- **${pick(lang, { pt: 'Comandos de Teste', en: 'Test Commands' })}:** ${stack.suggestedTestCommands.join(', ') || pick(lang, { pt: '[NÃO VERIFICADO]', en: '[NOT VERIFIED]' })}`,
    `- **${pick(lang, { pt: 'Comandos de Lint', en: 'Lint Commands' })}:** ${stack.suggestedLintCommands.join(', ') || pick(lang, { pt: '[NÃO VERIFICADO]', en: '[NOT VERIFIED]' })}`,
    '',
    pick(lang, { pt: '## Regras para Curadoria Humana', en: '## Rules for Human Curation' }),
    pick(lang, {
      pt: '- Revise e complemente as invariantes de negócio antes de iniciar a primeira história.',
      en: '- Review and complete the business invariants before starting the first story.',
    }),
    '',
  ].join('\n');

  const fallbackArchMap = [
    '# Architecture Map (L1)',
    '',
    pick(lang, { pt: '## Estrutura de Pastas Observada', en: '## Observed Folder Structure' }),
    ...structure.map((item) => `- \`${item}\``),
    '',
  ].join('\n');

  fs.writeFileSync(
    constitutionPath,
    `${parsedConstitution ?? fallbackConstitution}\n`,
    'utf8'
  );
  fs.writeFileSync(
    architectureMapPath,
    `${parsedArchMap ?? fallbackArchMap}\n`,
    'utf8'
  );

  const bootstrapTaskPath = path.join(codeRepo, '.trailspec', 'bootstrap-task.md');

  return {
    codeRepo,
    planRepo,
    constitutionPath,
    architectureMapPath,
    adapter,
    ...(result.ideHandoff ? { ideHandoff: true, bootstrapTaskPath } : {}),
    ...(result.logPath ? { logPath: result.logPath } : {}),
  };
}
