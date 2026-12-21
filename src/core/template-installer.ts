import { linkTo } from './code-repos.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { defaultAdapterModels } from './agent-adapter.js';
import { BUILTIN_DRIVERS, driverForAdapter, driversFor, ensureHooks, getDriver, listDrivers, skillRelPath } from './agent-drivers.js';
import type { AdapterName, CustomTool, PlaneRole, SkillTarget, TrailspecConfig } from './types.js';
import { registry } from './extension-registry.js';
import { t } from './i18n.js';
import { pick, resolveContentLang, type ContentLang } from './content-lang.js';
import { bridgeSkill, isRoutableRole } from './roles.js';

// ---------------------------------------------------------------------------
// Instruction file content per tool
// ---------------------------------------------------------------------------

/**
 * Minimal instruction block injected into tool-specific markdown files
 * (GEMINI.md / AGENTS.md, CLAUDE.md, AGENTS.md for opencode) in the
 * Control Plane so each agent knows where to find Trailspec skills.
 */
export const CONTROL_PLANE_INSTRUCTION_BLOCK = `
## Trailspec Control Plane

- **Papel:** Planejamento, refinamento e decisões arquiteturais (ADRs).
- **Habilidades instaladas em** \`.agent/skills/\`, \`.claude/skills/\` e \`.opencode/skills/\`.
- **Fluxo principal:** scout → surveyor → (via CLI) trailspec run <story-path>.

### Roteamento Automático por Estado

O usuário **nunca precisa digitar o nome de uma skill**: escolha a skill pela intenção e pelos artefatos da história (\`stories/<id>/\`) e ative-a automaticamente.

| Intenção do usuário | Skill ativada |
|---|---|
| Conversa aberta, dúvida de progresso ("em que estado estamos?", "o que falta?"), ideias, criação ou priorização de histórias | \`navigator\` |
| Especificar/refinar uma história que **ainda não tem** \`spec-negocio.md\` | \`scout\` |
| Avançar/refinar uma história que **já tem** \`spec-negocio.md\` mas **não tem** \`handoff.yaml\` | \`surveyor\` |
| História com \`handoff.yaml\` pronto | Instruir \`trailspec run stories/<id>\` |

- Em caso de dúvida sobre o estado, rode \`trailspec status\` (determinístico, sem custo de LLM); para executar o próximo refinamento direto, \`trailspec refine stories/<id>\`.
- As skills ficam em \`.agent/skills/\`, \`.claude/skills/\` ou \`.opencode/skills/\`, conforme a ferramenta em uso.
- **Nunca exija** que o usuário diga o nome técnico da skill para iniciar o fluxo.
- **Memória primeiro:** para qualquer informação do projeto (decisões, regras, histórico, estado, "por quê"), rode \`trailspec memory query "<termos>" --json\` ANTES de responder, com 2–3 termos diferentes se a primeira busca trouxer pouco. Use \`grep\`/leitura direta de arquivos apenas como fallback, quando a consulta não retornar nada útil. Para progresso, rode \`trailspec status\`.
- **Responda sobre o produto**, não sobre o Trailspec: não mencione migração, pastas, ids de story ou comandos, a menos que o usuário pergunte.
- **Nunca grave código-fonte** neste repositório; apenas Markdown, YAML e ADRs.
`.trimStart();

export const CONTROL_PLANE_INSTRUCTION_BLOCK_EN = `
## Trailspec Control Plane

- **Role:** Planning, refinement and architectural decisions (ADRs).
- **Skills installed in** \`.agent/skills/\`, \`.claude/skills/\` and \`.opencode/skills/\`.
- **Main flow:** scout → surveyor → (via CLI) trailspec run <story-path>.

### Automatic State-Based Routing

The user **never has to type a skill name**: pick the skill from the intent and the story's artifacts (\`stories/<id>/\`) and activate it automatically.

| User intent | Skill activated |
|---|---|
| Open conversation, progress questions ("where are we?", "what is left?"), ideas, creating or prioritizing stories | \`navigator\` |
| Specify/refine a story that **has no** business spec (\`business-spec.md\` or \`spec-negocio.md\`) yet | \`scout\` |
| Move forward/refine a story that **has** a business spec but **no** \`handoff.yaml\` | \`surveyor\` |
| Story with a ready \`handoff.yaml\` | Tell the user to run \`trailspec run stories/<id>\` |

- When unsure about the state, run \`trailspec status\` (deterministic, no LLM cost); to run the next refinement directly, \`trailspec refine stories/<id>\`.
- Skills live in \`.agent/skills/\`, \`.claude/skills/\` or \`.opencode/skills/\`, depending on the tool in use.
- **Never require** the user to say a skill's technical name to start the flow.
- **Memory first:** for any project information (decisions, rules, history, state, "why"), run \`trailspec memory query "<terms>" --json\` BEFORE answering, with 2–3 different terms if the first search returns little. Use \`grep\`/direct file reads only as a fallback when the query returns nothing useful. For progress, run \`trailspec status\`.
- **Answer about the product**, not about Trailspec: do not mention migration, folders, story ids or commands unless the user asks.
- **Never write source code** in this repository; only Markdown, YAML and ADRs.
`.trimStart();

export function controlPlaneInstructionBlock(lang: ContentLang): string {
  return lang === 'en' ? CONTROL_PLANE_INSTRUCTION_BLOCK_EN : CONTROL_PLANE_INSTRUCTION_BLOCK;
}

/**
 * Which instruction file(s) to write per SkillTarget in a given role.
 * Returns a map of relative filename → 'created' | 'preserved'.
 */
/** Skill target matching an executor adapter. */
export function adapterToTarget(adapter: AdapterName | undefined, repoDir?: string): SkillTarget | undefined {
  return driverForAdapter(adapter, repoDir)?.id;
}

/** Instruction files written for a set of tools (a file shared by several tools is listed once). */
export function instructionFilesForTargets(targets: SkillTarget[], repoDir?: string): string[] {
  const files = new Set<string>();
  for (const driver of driversFor(targets, repoDir)) {
    for (const file of driver.instructionFiles) files.add(file);
  }
  return [...files];
}

/** Targets installed when nothing says otherwise: every built-in CLI. */
export const DEFAULT_TARGETS: SkillTarget[] = BUILTIN_DRIVERS.map((driver) => driver.id);

export function writeInstructionFile(
  targetDir: string,
  role: PlaneRole,
  target: SkillTarget,
  lang: ContentLang = resolveContentLang(targetDir)
): Record<string, 'created' | 'appended' | 'updated'> {
  if (role !== 'control-plane') return {};

  const result: Record<string, 'created' | 'appended' | 'updated'> = {};

  // Each tool has its own canonical instruction file name (declared by its driver)
  for (const fileName of getDriver(target, targetDir)?.instructionFiles ?? []) {
    const filePath = path.join(targetDir, fileName);
    // Marked block: added when missing, refreshed on later runs; user content stays untouched.
    result[fileName] = appendTrailspecBlockNonDestructive(
      filePath,
      controlPlaneInstructionBlock(lang),
      `# ${fileName}`
    );
  }

  return result;
}

export const TRAILSPEC_MARKER_START = '<!-- trailspec:start -->';
export const TRAILSPEC_MARKER_END = '<!-- trailspec:end -->';

export const SKILLS_BY_ROLE: Record<PlaneRole, string[]> = {
  'control-plane': [
    'navigator.md',
    'cartographer.md',
    'pathfinder.md',
    'scout.md',
    'surveyor.md',
    'chronicler.md',
  ],
  'execution-plane': [
    'trailblazer.md',
    'warden.md',
    'sentinel.md',
    'chronicler.md',
    'cartographer.md',
  ],
};

/**
 * Text of a template (`skills/en/scout.md`, `commands/pt-BR/trailspec-run.md`, `adr-template.en.md`):
 * the template sources registered by extensions are asked first (the last registered wins), then the built-in file.
 */
export function readTemplate(relativePath: string): string {
  for (const source of registry.templateSources()) {
    try {
      const text = source.read(relativePath);
      if (typeof text === 'string') return text;
    } catch {
      /* fall through to the next source */
    }
  }
  return fs.readFileSync(path.join(resolveTemplatesDir(), ...relativePath.split('/')), 'utf8');
}

export function hasTemplate(relativePath: string): boolean {
  for (const source of registry.templateSources()) {
    try {
      if (typeof source.read(relativePath) === 'string') return true;
    } catch {
      /* ignore */
    }
  }
  return fs.existsSync(path.join(resolveTemplatesDir(), ...relativePath.split('/')));
}

export function resolveTemplatesDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  let dir = path.dirname(currentFile);
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'templates', 'skills');
    if (fs.existsSync(candidate)) {
      return path.join(dir, 'templates');
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(t('Diretório templates/skills não encontrado na instalação do @eldorlabs-oss/trailspec.'));
}

/** Relative (POSIX) path of an installed skill, whichever tool it was installed for. */
export function skillPath(repoDir: string, skillName: string): string {
  // The repository's own targets come first, so a missing skill points where its tool would look.
  const own = driversFor(readTrailspecConfig(repoDir)?.targets ?? [], repoDir);
  const drivers = [...own, ...listDrivers(repoDir).filter((d) => !own.includes(d))];
  const candidates = drivers.map((driver) => skillRelPath(driver, skillName));
  return candidates.find((c) => fs.existsSync(path.join(repoDir, c))) ?? candidates[0]!;
}

/**
 * Installs skills and the instruction-file block for CLIs registered through "Outros".
 * Skills go to the tool's own directory as flat Markdown files.
 */
export function installCustomTools(
  repoDir: string,
  role: PlaneRole,
  tools: CustomTool[],
  instructionBlock?: string
): Record<string, string> {
  const actions: Record<string, string> = {};
  const skillsSourceDir = skillsSourceFor(resolveContentLang(repoDir));
  for (const tool of tools) {
    const destDir = path.join(repoDir, tool.skills_dir);
    fs.mkdirSync(destDir, { recursive: true });
    for (const fileName of SKILLS_BY_ROLE[role]) {
      fs.writeFileSync(path.join(destDir, fileName), expectedSkillContent(repoDir, fileName, resolveContentLang(repoDir)), 'utf8');
    }
    actions[tool.skills_dir] = 'installed';
    if (role === 'control-plane' || instructionBlock) {
      actions[tool.instruction_file] = appendTrailspecBlockNonDestructive(
        path.join(repoDir, tool.instruction_file),
        instructionBlock ?? controlPlaneInstructionBlock(resolveContentLang(repoDir)),
        `# ${tool.instruction_file}`
      );
    }
  }
  return actions;
}

export function installSkillsForRole(
  targetRepo: string,
  role: PlaneRole,
  targets: SkillTarget[] = DEFAULT_TARGETS,
  lang: ContentLang = resolveContentLang(targetRepo)
): string[] {
  const skillsSourceDir = skillsSourceFor(lang);
  const skillFiles = SKILLS_BY_ROLE[role];
  const installedPaths: string[] = [];

  for (const driver of driversFor(targets, targetRepo)) {
    const destDir = path.join(targetRepo, driver.skills.dir);
    fs.mkdirSync(destDir, { recursive: true });
    for (const fileName of skillFiles) {
      const src = path.join(skillsSourceDir, fileName);
      if (!hasTemplate(`skills/${lang}/${fileName}`)) {
        throw new Error(t('Template de skill ausente: {src}', { src }));
      }
      if (driver.skills.layout === 'folder') {
        // Some CLIs (Claude Code) only discover skills as <name>/SKILL.md; flat .md files are ignored.
        const skillName = fileName.replace(/\.md$/, '');
        const skillDir = path.join(destDir, skillName);
        fs.mkdirSync(skillDir, { recursive: true });
        const dest = path.join(skillDir, 'SKILL.md');
        fs.writeFileSync(dest, expectedSkillContent(targetRepo, fileName, lang), 'utf8');
        installedPaths.push(dest);
        // Drop the stale flat copy this tool used to write (same Trailspec skill only).
        fs.rmSync(path.join(destDir, fileName), { force: true });
        continue;
      }
      const dest = path.join(destDir, fileName);
      fs.writeFileSync(dest, expectedSkillContent(targetRepo, fileName, lang), 'utf8');
      installedPaths.push(dest);
    }
  }

  return installedPaths;
}

/**
 * What a skill file must contain in `repoDir`: the built-in template, or the bridge to the user's
 * own agent when the role is routed in `.trailspec/config.yaml` (`roles`).
 */
export function expectedSkillContent(repoDir: string, fileName: string, lang: ContentLang): string {
  const source = readTemplate(`skills/${lang}/${fileName}`);
  const name = fileName.replace(/\.md$/, '');
  const route = readTrailspecConfig(repoDir)?.roles?.[name];
  if (!route || !isRoutableRole(name) || typeof route.agent !== 'string' || route.agent.trim() === '') return source;
  return bridgeSkill(name, route, source, lang);
}

/** Folder with the skill files of a content language (`templates/skills/<en|pt-BR>`). */
/** Where each tool looks for slash commands / workflows. */
export const EXECUTION_COMMANDS = ['trailspec-run.md'] as const;
export const PLANNING_COMMANDS = ['trailspec-bootstrap.md', 'trailspec-refine.md', 'trailspec-intake.md'] as const;

/** Slash commands installed in each plane. */
export function commandsForRole(role: PlaneRole): readonly string[] {
  return role === 'execution-plane' ? EXECUTION_COMMANDS : PLANNING_COMMANDS;
}

export function commandsSourceFor(lang: ContentLang): string {
  return path.join(resolveTemplatesDir(), 'commands', lang);
}

/**
 * Slash commands that turn the person's own agent session into the worker: `/trailspec-run` in the
 * Execution Plane, `/trailspec-bootstrap` and `/trailspec-refine` in the Control Plane. Same file for
 * every tool; only the folder differs (the driver's `commandsDir`).
 */
export function installCommandsForRole(
  targetRepo: string,
  role: PlaneRole,
  targets: SkillTarget[],
  lang: ContentLang = resolveContentLang(targetRepo)
): string[] {
  const installed: string[] = [];
  for (const driver of driversFor(targets, targetRepo)) {
    const destDir = path.join(targetRepo, driver.commandsDir);
    fs.mkdirSync(destDir, { recursive: true });
    for (const name of commandsForRole(role)) {
      const dest = path.join(destDir, name);
      fs.writeFileSync(dest, readTemplate(`commands/${lang}/${name}`), 'utf8');
      installed.push(dest);
    }
  }
  return installed;
}

export function skillsSourceFor(lang: ContentLang): string {
  return path.join(resolveTemplatesDir(), 'skills', lang);
}

export function installAdrTemplate(
  targetRepo: string,
  lang: ContentLang = resolveContentLang(targetRepo)
): 'created' | 'preserved' {
  const templatesDir = resolveTemplatesDir();
  const src = path.join(templatesDir, `adr-template.${lang}.md`);
  if (!hasTemplate(`adr-template.${lang}.md`)) {
    throw new Error(t('Template de ADR ausente: {src}', { src }));
  }
  const content = readTemplate(`adr-template.${lang}.md`);
  const dest = path.join(targetRepo, 'memory-bank', 'decisions', '_template.md');
  return createFileIfMissing(dest, content) ? 'created' : 'preserved';
}

export function createFileIfMissing(filePath: string, content: string): boolean {
  if (fs.existsSync(filePath)) {
    return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

export function appendTrailspecBlockNonDestructive(
  filePath: string,
  blockContent: string,
  defaultHeaderIfCreated: string
): 'created' | 'appended' | 'updated' {
  const markedBlock = `${TRAILSPEC_MARKER_START}\n${blockContent.trimEnd()}\n${TRAILSPEC_MARKER_END}\n`;

  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const full = `${defaultHeaderIfCreated.trimEnd()}\n\n${markedBlock}`;
    fs.writeFileSync(filePath, full, 'utf8');
    return 'created';
  }

  const existing = fs.readFileSync(filePath, 'utf8');
  const startIdx = existing.indexOf(TRAILSPEC_MARKER_START);
  const endIdx = existing.indexOf(TRAILSPEC_MARKER_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + TRAILSPEC_MARKER_END.length).replace(/^\r?\n/, '');
    fs.writeFileSync(filePath, `${before}${markedBlock}${after}`, 'utf8');
    return 'updated';
  }

  const separator = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(filePath, `${existing}${separator}${markedBlock}`, 'utf8');
  return 'appended';
}

export function ensureGitignoreEntry(repoDir: string, entry: string): 'created' | 'appended' | 'unchanged' {
  const gitignorePath = path.join(repoDir, '.gitignore');
  const normalizedEntry = entry.trim();

  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, `${normalizedEntry}\n`, 'utf8');
    return 'created';
  }

  const content = fs.readFileSync(gitignorePath, 'utf8');
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(normalizedEntry) || lines.includes(normalizedEntry.replace(/\/$/, ''))) {
    return 'unchanged';
  }

  const separator = content.length === 0 ? '' : content.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(gitignorePath, `${content}${separator}${normalizedEntry}\n`, 'utf8');
  return 'appended';
}

/** Temporary files of a Control Plane's `.trailspec/`; everything else there is versioned. */
export const CONTROL_PLANE_IGNORED = [
  '.trailspec/index.db',
  '.trailspec/index.db-*',
  '.trailspec/hook-state.json',
  '.trailspec/events.jsonl',
  '.trailspec/backup.zip',
  '.trailspec/logs/',
  '.trailspec/*.log',
] as const;

const CONTROL_PLANE_IGNORE_HEADER = '# Trailspec: temporary files (config, migration records and memory stay versioned)';
const WHOLE_FOLDER_IGNORE = /^\.trailspec\/?$/;

export function gitignoreState(repoDir: string): { wholeFolder: boolean; granular: boolean } {
  const gitignorePath = path.join(repoDir, '.gitignore');
  const lines = fs.existsSync(gitignorePath)
    ? fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).map((l) => l.trim())
    : [];
  return {
    wholeFolder: lines.some((l) => WHOLE_FOLDER_IGNORE.test(l)),
    granular: CONTROL_PLANE_IGNORED.every((entry) => lines.includes(entry)),
  };
}

/**
 * Control Plane `.gitignore`: ignore only the temporary files inside `.trailspec/`, so the config
 * and the migration records travel with the repository (a clone elsewhere keeps its context).
 * A project that ignores the whole folder is left alone unless `migrateLegacy` is set
 * (`trailspec doctor --fix`), because that line may be intentional.
 */
export function ensureControlPlaneGitignore(
  repoDir: string,
  options: { migrateLegacy?: boolean } = {}
): 'created' | 'appended' | 'updated' | 'unchanged' {
  const gitignorePath = path.join(repoDir, '.gitignore');
  const existed = fs.existsSync(gitignorePath);
  const original = existed ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let lines = original.length > 0 ? original.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const state = gitignoreState(repoDir);
  if (state.wholeFolder && !options.migrateLegacy) return 'unchanged';
  if (!state.wholeFolder && state.granular) return 'unchanged';

  const block = [CONTROL_PLANE_IGNORE_HEADER, ...CONTROL_PLANE_IGNORED];
  const legacyAt = lines.findIndex((l) => WHOLE_FOLDER_IGNORE.test(l.trim()));
  let action: 'created' | 'appended' | 'updated';
  if (legacyAt >= 0) {
    lines = lines.filter((l) => !WHOLE_FOLDER_IGNORE.test(l.trim()));
    lines.splice(legacyAt, 0, ...block.filter((entry) => !lines.includes(entry)));
    action = 'updated';
  } else {
    const missing = block.filter((entry) => entry.startsWith('#') ? !lines.includes(entry) : !lines.map((l) => l.trim()).includes(entry));
    lines.push(...missing);
    action = existed ? 'appended' : 'created';
  }
  fs.writeFileSync(gitignorePath, `${lines.join(eol)}${eol}`, 'utf8');
  return action;
}

export function writeTrailspecConfig(repoDir: string, config: TrailspecConfig): string {
  const trailspecDir = path.join(repoDir, '.trailspec');
  fs.mkdirSync(trailspecDir, { recursive: true });
  const configPath = path.join(trailspecDir, 'config.yaml');
  fs.writeFileSync(configPath, yaml.dump(config, { noRefs: true }), 'utf8');
  return configPath;
}

export function readTrailspecConfig(repoDir: string): TrailspecConfig | null {
  const configPath = path.join(repoDir, '.trailspec', 'config.yaml');
  if (!fs.existsSync(configPath)) {
    return null;
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  return yaml.load(raw, { schema: yaml.JSON_SCHEMA }) as TrailspecConfig;
}

export interface ControlPlaneBaseOptions {
  codeRepo?: string;
  targets?: SkillTarget[];
  customTools?: CustomTool[];
  adapter?: TrailspecConfig['default_adapter'];
  preserveExistingConfig?: boolean;
  /** Replace a legacy whole-folder `.trailspec/` ignore with the granular one (doctor --fix). */
  migrateLegacyGitignore?: boolean;
  /** Language of generated docs/skills; default: existing config, else the user's locale. */
  contentLanguage?: ContentLang;
}

/**
 * Ensures the canonical Control Plane directory structure, base templates,
 * `.gitignore` entry for `.trailspec/`, instruction files, config and skills exist
 * non-destructively.
 */
export function ensureControlPlaneBase(
  targetDir: string,
  options: ControlPlaneBaseOptions = {}
): { fileActions: Record<string, string>; installedSkills: string[] } {
  const resolvedDir = path.resolve(targetDir);
  const priorConfig = readTrailspecConfig(resolvedDir);
  const lang: ContentLang = options.contentLanguage ?? resolveContentLang(resolvedDir);
  const adapterTarget = adapterToTarget(options.adapter ?? priorConfig?.default_adapter, resolvedDir);
  const effectiveAdapterName = options.adapter ?? priorConfig?.default_adapter;
  const targets: SkillTarget[] =
    options.targets ??
    priorConfig?.targets ??
    (adapterTarget
      ? [adapterTarget]
      : effectiveAdapterName?.startsWith('custom:')
        ? []
        : DEFAULT_TARGETS);
  const customTools: CustomTool[] = options.customTools ?? priorConfig?.custom_tools ?? [];
  const fileActions: Record<string, string> = {};

  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const constitutionCreated = createFileIfMissing(
    path.join(resolvedDir, 'constitution.md'),
    [
      '# Constitution (L0)',
      '',
      pick(lang, { pt: '## Propósito do Produto', en: '## Product Purpose' }),
      pick(lang, { pt: '- Descreva aqui a visão central do produto.', en: '- Describe the core vision of the product here.' }),
      '',
      pick(lang, { pt: '## Stack Oficial e Regras Imutáveis', en: '## Official Stack and Immutable Rules' }),
      pick(lang, { pt: '- Execute `trailspec bootstrap` no Execution Plane ou preencha manualmente.', en: '- Run `trailspec bootstrap` in the Execution Plane or fill this in manually.' }),
      '',
    ].join('\n')
  );
  fileActions['constitution.md'] = constitutionCreated ? 'created' : 'preserved';

  const archMapCreated = createFileIfMissing(
    path.join(resolvedDir, 'architecture-map.md'),
    [
      '# Architecture Map (L1)',
      '',
      pick(lang, { pt: 'Mapa vivo dos módulos, fronteiras e fluxos do sistema.', en: 'Living map of the system modules, boundaries and flows.' }),
      '',
    ].join('\n')
  );
  fileActions['architecture-map.md'] = archMapCreated ? 'created' : 'preserved';

  const decisionsDir = path.join(resolvedDir, 'memory-bank', 'decisions');
  fs.mkdirSync(decisionsDir, { recursive: true });
  createFileIfMissing(path.join(decisionsDir, '.gitkeep'), '');
  fileActions['memory-bank/decisions/'] = 'ensured';
  fileActions['memory-bank/decisions/_template.md'] = installAdrTemplate(resolvedDir, lang);

  const storiesDir = path.join(resolvedDir, 'stories');
  fs.mkdirSync(storiesDir, { recursive: true });
  createFileIfMissing(path.join(storiesDir, '.gitkeep'), '');
  fileActions['stories/'] = 'ensured';

  fileActions['.gitignore'] = ensureControlPlaneGitignore(resolvedDir, {
    ...(options.migrateLegacyGitignore ? { migrateLegacy: true } : {}),
  });

  for (const target of targets) {
    const instructionActions = writeInstructionFile(resolvedDir, 'control-plane', target, lang);
    Object.assign(fileActions, instructionActions);
  }

  const existingConfig = options.preserveExistingConfig
    ? readTrailspecConfig(resolvedDir)
    : null;
  const effectiveCodeRepo = options.codeRepo
    ? linkTo(resolvedDir, options.codeRepo)
    : existingConfig?.code_repo;
  const effectiveAdapter = options.adapter ?? existingConfig?.default_adapter;

  const config: TrailspecConfig = {
    version: '1.0',
    role: 'control-plane',
    content_language: lang,
    ...(existingConfig?.guard !== undefined ? { guard: existingConfig.guard } : {}),
    ...(existingConfig?.roles ? { roles: existingConfig.roles } : {}),
    ...(effectiveCodeRepo ? { code_repo: effectiveCodeRepo } : {}),
    ...(existingConfig?.code_repos?.length ? { code_repos: existingConfig.code_repos } : {}),
    ...(effectiveAdapter ? { default_adapter: effectiveAdapter } : {}),
    targets,
    ...(customTools.length > 0 ? { custom_tools: customTools } : {}),
    ...(existingConfig?.adapters
      ? { adapters: existingConfig.adapters }
      : defaultAdapterModels(effectiveAdapter)
        ? ({
            adapters: {
              [effectiveAdapter as AdapterName]: { models: defaultAdapterModels(effectiveAdapter)! },
            },
          } as Pick<TrailspecConfig, 'adapters'>)
        : {}),
  };
  writeTrailspecConfig(resolvedDir, config);
  fileActions['.trailspec/config.yaml'] = 'written';

  const installedSkills = installSkillsForRole(resolvedDir, 'control-plane', targets, lang);
  installCommandsForRole(resolvedDir, 'control-plane', targets, lang);
  Object.assign(fileActions, installCustomTools(resolvedDir, 'control-plane', customTools));
  Object.assign(fileActions, ensureHooks(resolvedDir, targets));
  return { fileActions, installedSkills };
}
