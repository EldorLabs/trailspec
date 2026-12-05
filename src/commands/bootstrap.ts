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
      'Repositório Control Plane não informado. Use --plan-repo <path> ou execute `trailspec init --role execution-plane --plan-repo <path>` antes.'
    );
  }
  const planRepo = path.resolve(planRepoInput);
  if (!fs.existsSync(planRepo)) {
    throw new Error(`Repositório Control Plane não encontrado: ${planRepo}`);
  }

  const effectiveConfig = config ?? readTrailspecConfig(planRepo);
  const adapter = resolveAdapterName(options.adapter, effectiveConfig);
  const executor = options.executor ?? new CliAgentExecutor();
  const stack = detectStack(codeRepo);
  const structure = listTopLevelStructure(codeRepo);

  const prompt = [
    `Execute a skill cartographer (${skillPath(codeRepo, 'cartographer')}) em modo estritamente read-only no repositorio atual.`,
    `Manifestos detectados: ${stack.manifests.join(', ') || 'nenhum'}.`,
    `Estrutura raiz: ${structure.join(', ') || 'vazia'}.`,
    `Gere as secoes iniciais de constitution.md e architecture-map.md delimitadas por <!-- trailspec:constitution --> e <!-- trailspec:architecture-map -->.`,
  ].join(' ');

  const model = resolveConfiguredModel(adapter, 'standard', effectiveConfig, options.model);
  const verbose = Boolean(options.verbose || process.env.TRAILSPEC_VERBOSE === '1');
  const result = await withAgentSpinner('Bootstrap (cartographer)', verbose, (onProgress) => executor.execute({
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
      `Agente cartographer falhou durante bootstrap (exit ${result.exitCode}): ${result.stderr || result.stdout}`
    );
  }

  const parsedConstitution = extractDelimitedSection(result.stdout, 'constitution');
  const parsedArchMap = extractDelimitedSection(result.stdout, 'architecture-map');

  const constitutionPath = path.join(planRepo, 'constitution.md');
  const architectureMapPath = path.join(planRepo, 'architecture-map.md');

  const fallbackConstitution = [
    '# Constitution (L0)',
    '',
    '## Stack Detectada (Bootstrap Read-Only)',
    `- **Linguagens:** ${stack.languages.join(', ') || 'Não identificada'}`,
    `- **Manifestos:** ${stack.manifests.join(', ') || 'Nenhum'}`,
    `- **Comandos de Teste:** ${stack.suggestedTestCommands.join(', ') || '[NÃO VERIFICADO]'}`,
    `- **Comandos de Lint:** ${stack.suggestedLintCommands.join(', ') || '[NÃO VERIFICADO]'}`,
    '',
    '## Regras para Curadoria Humana',
    '- Revise e complemente as invariantes de negócio antes de iniciar a primeira história.',
    '',
  ].join('\n');

  const fallbackArchMap = [
    '# Architecture Map (L1)',
    '',
    '## Estrutura de Pastas Observada',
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
