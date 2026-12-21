/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  AGY_HOOKS_FILE,
  OPENCODE_PLUGIN_FILE,
  agyContextOutput,
  agyDenyOutput,
  agyHooksOk,
  ensureAgyHooks,
  ensureOpenCodePlugin,
  normalizeHookInput as normalizeBuiltinHookInput,
  openCodePluginOk,
  type FileAction,
} from './agent-hooks.js';
import { claudeHooksOk, ensureClaudeHooks } from './claude-hooks.js';
import { t } from './i18n.js';
import type { PlaneRole } from './types.js';

/**
 * THE interface between Trailspec and an agent CLI.
 *
 * Everything Trailspec needs to know about a CLI (where its skills, slash commands and
 * instruction files live, how to wire the guard and the context hooks, where the user's own agents
 * are, how to run it headless) is declared by one `AgentDriver`. No other module may branch on a
 * specific agent: init, update, doctor, roles and the hook command iterate the drivers.
 *
 * Adding a CLI:
 *  - no hooks: drop `.trailspec/agents/<id>.yaml` (see `driverFromYaml`) in the repository or in
 *    `~/.trailspec/agents/`;
 *  - with hooks (guard, context injection): `registerAgentDriver({...})` from your fork's entry
 *    point, providing `hooks`.
 */

export type { FileAction };

export interface DriverContext {
  repoDir: string;
  plane: PlaneRole;
  /** `false` when the config turned the guard off (`guard: false`). */
  guardEnabled: boolean;
}

export interface DriverFinding {
  level: 'ok' | 'warn';
  message: string;
  /** `trailspec doctor --fix` (and `update`) repairs it by reinstalling. */
  fixable: boolean;
}

export type HookEvent = 'user-prompt' | 'session-start' | 'pre-tool-use';

export interface DriverHooks {
  /** Value of `trailspec hook <event> --agent <flag>`: what the CLI's own hook config calls back. */
  flag: string;
  /** Writes/merges the hook configuration. `guardOnly` = code repository (guard, no context). */
  ensure(repoDir: string, options: { guardOnly: boolean }): Record<string, FileAction>;
  /** Checks that the hook configuration is installed and current. */
  inspect(ctx: DriverContext): DriverFinding[];
  /** Turns the CLI's hook payload into the Claude-shaped one the guard understands. */
  normalizeInput(event: HookEvent, raw: string): string;
  /**
   * Blocking: by default stderr + exit code 2. A CLI that decides from stdout JSON with exit 0
   * returns that JSON here.
   */
  denyOutput?(reason: string): string;
  /** Wraps the injected context for CLIs that need a structured stdout. Default: plain text. */
  contextOutput?(text: string): string;
  prompt?: {
    /** The CLI calls the prompt hook on every model call: inject once per user prompt. */
    skipRepeatedPrompt?: boolean;
    /** The CLI rebuilds its system prompt every request: always send the full block. */
    alwaysFull?: boolean;
  };
}

export interface DriverExecutor {
  adapter: string;
  label: string;
  hint: string;
}

/**
 * How `trailspec run|bootstrap|refine` opens this CLI's own interactive session with the first
 * prompt already typed. Trailspec never calls a model itself: it is only a shortcut.
 */
export interface DriverLaunch {
  /** Executable (looked up on PATH). */
  command: string;
  /** Fixed arguments placed before the prompt. */
  args: string[];
  /** Flag that carries the prompt (`-i`), written as `flag=prompt`; omit when the prompt is positional. */
  promptFlag?: string;
  /** Flag that selects the model (e.g. `--model`). */
  modelFlag?: string;
  /** `false` when the CLI does not expand `/commands` typed as the first prompt: a plain sentence is sent instead. */
  slashCommands?: boolean;
}

export interface AgentDriver {
  /** Target id stored in `.trailspec/config.yaml` (`targets`). */
  id: string;
  label: string;
  /** Shown next to the label in the init menu. */
  hint: string;
  /** Position in the init menu (lower first). */
  order: number;
  /** Executables whose presence means the CLI is installed. */
  binaries: string[];
  skills: {
    /** Relative to the repository, POSIX separators. */
    dir: string;
    /** `folder`: `<dir>/<name>/SKILL.md` (the CLI only discovers that). `flat`: `<dir>/<name>.md`. */
    layout: 'folder' | 'flat';
  };
  /** Slash commands / workflows (the `/trailspec-run` command lives here). */
  commandsDir: string;
  /** Files that receive the Trailspec instruction block. */
  instructionFiles: string[];
  /** The CLI's own folders under the user's home: the guards leave them editable. */
  homeDirs: string[];
  /** Where the user's own agents and skills live (repo-relative, also searched under `~`). */
  discovery: { agents: string[]; skills: string[] };
  /** Files the hooks write, so `update` can report what changed. */
  ownedFiles: string[];
  /** Executor choice offered by `init` for the legacy headless `run`/`bootstrap`. */
  executor?(hasBinary: (binary: string) => boolean): DriverExecutor | undefined;
  /** Adapter names (`default_adapter`) that belong to this CLI. */
  adapters: string[];
  /** Opens the interactive session with an initial prompt (the `run` / `bootstrap` / `refine` shortcuts). */
  launch?: DriverLaunch;
  hooks?: DriverHooks;
}

// ---------------------------------------------------------------------------------------------
// Built-in drivers
// ---------------------------------------------------------------------------------------------

const posix = (p: string): string => p.split(path.sep).join('/');

const claudeDriver: AgentDriver = {
  id: 'claude',
  label: 'Claude Code',
  hint: '.claude/skills/ + CLAUDE.md',
  order: 20,
  binaries: ['claude'],
  skills: { dir: '.claude/skills', layout: 'folder' },
  commandsDir: '.claude/commands',
  instructionFiles: ['CLAUDE.md'],
  homeDirs: ['.claude'],
  discovery: { agents: ['.claude/agents'], skills: ['.claude/skills'] },
  ownedFiles: ['.claude/settings.json'],
  adapters: ['claude'],
  launch: { command: 'claude', args: [], modelFlag: '--model' },
  executor: () => ({ adapter: 'claude', label: 'Claude Code (claude)', hint: 'executa via CLI claude -p' }),
  hooks: {
    flag: 'claude',
    ensure: (repoDir, options) => ({ '.claude/settings.json': ensureClaudeHooks(repoDir, { guardOnly: options.guardOnly }) }),
    inspect: (ctx) => {
      const guardOnly = ctx.plane === 'execution-plane';
      if (guardOnly && !ctx.guardEnabled) return [];
      const ok = claudeHooksOk(ctx.repoDir, { guardOnly, guardEnabled: ctx.guardEnabled });
      if (guardOnly) {
        return [ok
          ? { level: 'ok', message: t('Guarda do workspace registrada (o agente de código fica dentro do repositório durante a história).'), fixable: false }
          : { level: 'warn', message: t('Guarda do workspace (`PreToolUse`) ausente em .claude/settings.json.'), fixable: true }];
      }
      return [ok
        ? { level: 'ok', message: t('Hook do Claude Code registrado.'), fixable: false }
        : { level: 'warn', message: t('Hooks do Trailspec (`UserPromptSubmit`, `SessionStart` e `PreToolUse`) ausentes em .claude/settings.json.'), fixable: true }];
    },
    normalizeInput: (event, raw) => normalizeBuiltinHookInput('claude', event, raw),
  },
};

const antigravityDriver: AgentDriver = {
  id: 'agent',
  label: 'Antigravity CLI',
  hint: '.agent/skills/ + AGENTS.md',
  order: 10,
  binaries: ['agy'],
  // Antigravity only loads skills as <name>/SKILL.md (a flat <name>.md is silently ignored).
  skills: { dir: '.agent/skills', layout: 'folder' },
  commandsDir: '.agent/workflows',
  instructionFiles: ['AGENTS.md'],
  homeDirs: ['.gemini', '.agents'],
  discovery: { agents: [], skills: ['.agent/skills', '.agents/skills'] },
  ownedFiles: [posix(AGY_HOOKS_FILE)],
  adapters: ['agy', 'gemini', 'ide-manual'],
  launch: { command: 'agy', args: [], promptFlag: '--prompt-interactive', modelFlag: '--model' },
  executor: (hasBinary) =>
    hasBinary('agy')
      ? { adapter: 'agy', label: 'Antigravity CLI (agy)', hint: 'executa via CLI agy -p' }
      : { adapter: 'ide-manual', label: 'Antigravity IDE (ide-manual)', hint: t('sem CLI de execução; roda direto no chat do IDE') },
  hooks: {
    flag: 'agy',
    ensure: (repoDir, options) => ({ [posix(AGY_HOOKS_FILE)]: ensureAgyHooks(repoDir, options) }),
    inspect: (ctx) => {
      if (ctx.plane === 'execution-plane' && !ctx.guardEnabled) return [];
      return [agyHooksOk(ctx.repoDir, { guardOnly: ctx.plane === 'execution-plane' })
        ? { level: 'ok', message: t('Hooks do Antigravity registrados (.agents/hooks.json).'), fixable: false }
        : { level: 'warn', message: t('Hooks do Trailspec ausentes ou desatualizados em .agents/hooks.json (Antigravity).'), fixable: true }];
    },
    normalizeInput: (event, raw) => normalizeBuiltinHookInput('agy', event, raw),
    // Antigravity decides from stdout JSON with exit 0; any other exit code fails open.
    denyOutput: agyDenyOutput,
    contextOutput: agyContextOutput,
    prompt: { skipRepeatedPrompt: true },
  },
};

const opencodeDriver: AgentDriver = {
  id: 'opencode',
  label: 'OpenCode',
  hint: '.opencode/skills/ + AGENTS.md',
  order: 30,
  binaries: ['opencode'],
  // OpenCode only discovers `{skill,skills}/**/SKILL.md`.
  skills: { dir: '.opencode/skills', layout: 'folder' },
  commandsDir: '.opencode/command',
  instructionFiles: ['AGENTS.md'],
  homeDirs: ['.opencode', '.config/opencode'],
  discovery: { agents: ['.opencode/agents', '.opencode/agent'], skills: ['.opencode/skills'] },
  ownedFiles: [posix(OPENCODE_PLUGIN_FILE)],
  adapters: ['opencode'],
  launch: { command: 'opencode', args: [], promptFlag: '--prompt', modelFlag: '--model' },
  executor: () => ({ adapter: 'opencode', label: 'OpenCode (opencode)', hint: 'executa via CLI opencode run' }),
  hooks: {
    flag: 'opencode',
    ensure: (repoDir, options) => ({ [posix(OPENCODE_PLUGIN_FILE)]: ensureOpenCodePlugin(repoDir, options) }),
    inspect: (ctx) => {
      if (ctx.plane === 'execution-plane' && !ctx.guardEnabled) return [];
      return [openCodePluginOk(ctx.repoDir, { guardOnly: ctx.plane === 'execution-plane' })
        ? { level: 'ok', message: t('Plugin de guarda do OpenCode registrado (.opencode/plugins).'), fixable: false }
        : { level: 'warn', message: t('Plugin de guarda do OpenCode ausente ou desatualizado em .opencode/plugins/trailspec-guard.js.'), fixable: true }];
    },
    normalizeInput: (event, raw) => normalizeBuiltinHookInput('opencode', event, raw),
    prompt: { alwaysFull: true },
  },
};

export const BUILTIN_DRIVERS: readonly AgentDriver[] = [antigravityDriver, claudeDriver, opencodeDriver];

// ---------------------------------------------------------------------------------------------
// Declarative drivers: `.trailspec/agents/<id>.yaml`
// ---------------------------------------------------------------------------------------------

const isString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isString).map((s) => s.trim()) : []);

/**
 * Builds a driver from a YAML document. Only `id` and `skills.dir` are required:
 *
 *   id: acme
 *   label: Acme CLI
 *   binaries: [acme]
 *   skills: { dir: .acme/skills, layout: folder }   # layout: folder | flat (default flat)
 *   commands_dir: .acme/commands
 *   instruction_files: [AGENTS.md]
 *   home_dirs: [.acme]
 *   discovery: { agents: [.acme/agents], skills: [.acme/skills] }
 *   launch: { command: acme, args: [], prompt_flag: -i, model_flag: --model, slash_commands: true }
 *
 * Declarative drivers have no hooks of their own (each CLI has its own hook protocol, so hooks are code),
 * unless they `extends` a built-in driver: `extends: opencode` inherits its folders, launch and hooks, so a
 * fork that speaks the same protocol gets the guard and the context injection with no code.
 */
export function driverFromYaml(data: unknown, source = 'driver'): AgentDriver {
  const doc = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const skills = (doc.skills && typeof doc.skills === 'object' ? doc.skills : {}) as Record<string, unknown>;
  if (!isString(doc.id) || !/^[a-z0-9][a-z0-9_-]*$/i.test(doc.id.trim())) {
    throw new Error(t('Driver de agente inválido em {source}: "id" é obrigatório (letras, números, - e _).', { source }));
  }
  const id = doc.id.trim();
  // `extends: opencode` starts from a known driver (its folders, launch and hooks); everything written here overrides it.
  let base: AgentDriver | undefined;
  if (doc.extends !== undefined) {
    const baseId = isString(doc.extends) ? doc.extends.trim() : '';
    base = [...BUILTIN_DRIVERS, ...registered.values()].find((d) => d.id === baseId && baseId !== id);
    if (!base) {
      throw new Error(t('Driver de agente inválido em {source}: "extends" deve ser um driver existente ({list}).', { source, list: BUILTIN_DRIVERS.map((d) => d.id).join(', ') }));
    }
  }
  if (!isString(skills.dir) && !base) {
    throw new Error(t('Driver de agente inválido em {source}: "skills.dir" é obrigatório.', { source }));
  }
  const skillsDir = isString(skills.dir) ? skills.dir.trim().replace(/\\/g, '/').replace(/\/+$/, '') : base!.skills.dir;
  const rootDir = skillsDir.split('/')[0] || `.${id}`;
  const discovery = (doc.discovery && typeof doc.discovery === 'object' ? doc.discovery : {}) as Record<string, unknown>;
  const launchDoc = (doc.launch && typeof doc.launch === 'object' ? doc.launch : undefined) as Record<string, unknown> | undefined;
  const command = launchDoc && isString(launchDoc.command) ? launchDoc.command.trim() : base?.launch?.command;
  const binaries = strings(doc.binaries);
  const instructionFiles = strings(doc.instruction_files);
  const homeDirs = strings(doc.home_dirs);
  const discoverySkills = strings(discovery.skills);
  const launch: DriverLaunch | undefined = command
    ? {
        command,
        args: launchDoc && Array.isArray(launchDoc.args) ? strings(launchDoc.args) : base?.launch?.args ?? [],
        ...(isString(launchDoc?.prompt_flag) ? { promptFlag: launchDoc!.prompt_flag.trim() } : base?.launch?.promptFlag ? { promptFlag: base.launch.promptFlag } : {}),
        ...(isString(launchDoc?.model_flag) ? { modelFlag: launchDoc!.model_flag.trim() } : base?.launch?.modelFlag ? { modelFlag: base.launch.modelFlag } : {}),
        ...(launchDoc?.slash_commands === false || (launchDoc?.slash_commands === undefined && base?.launch?.slashCommands === false) ? { slashCommands: false } : {}),
      }
    : undefined;
  return {
    id,
    label: isString(doc.label) ? doc.label.trim() : id,
    hint: isString(doc.hint) ? doc.hint.trim() : `${skillsDir}/`,
    order: typeof doc.order === 'number' ? doc.order : 100,
    binaries: binaries.length > 0 ? binaries : command ? [command] : [id],
    skills: { dir: skillsDir, layout: skills.layout === 'folder' ? 'folder' : skills.layout === 'flat' ? 'flat' : base?.skills.layout ?? 'flat' },
    commandsDir: isString(doc.commands_dir) ? doc.commands_dir.trim().replace(/\\/g, '/') : base?.commandsDir ?? `${rootDir}/commands`,
    instructionFiles: instructionFiles.length > 0 ? instructionFiles : base?.instructionFiles ?? ['AGENTS.md'],
    homeDirs: homeDirs.length > 0 ? homeDirs : base?.homeDirs ?? [rootDir],
    discovery: {
      agents: strings(discovery.agents).length > 0 ? strings(discovery.agents) : base?.discovery.agents ?? [],
      skills: discoverySkills.length > 0 ? discoverySkills : base?.discovery.skills ?? [skillsDir],
    },
    ownedFiles: base?.ownedFiles ?? [],
    // The headless adapter names stay with the base driver; a derived driver is reached through its own id.
    adapters: [],
    ...(launch ? { launch } : {}),
    ...(base?.hooks ? { hooks: base.hooks } : {}),
  };
}

function loadDriversFrom(dir: string): AgentDriver[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /\.ya?ml$/i.test(n)).sort();
  } catch {
    return [];
  }
  const out: AgentDriver[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    out.push(driverFromYaml(yaml.load(fs.readFileSync(file, 'utf8')), file));
  }
  return out;
}

/** Folder with the user-level driver files (`~/.trailspec/agents`, or `$TRAILSPEC_HOME/agents`). */
export function userDriversDir(): string {
  return path.join(process.env.TRAILSPEC_HOME || path.join(os.homedir(), '.trailspec'), 'agents');
}

// ---------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------

const registered = new Map<string, AgentDriver>();

/** Adds (or replaces) a driver. Forks call this from their entry point to plug a CLI with hooks. */
export function registerAgentDriver(driver: AgentDriver): void {
  registered.set(driver.id, driver);
}

/**
 * Every known driver, lowest `order` first. Later sources win over earlier ones:
 * built-in < `~/.trailspec/agents` < `registerAgentDriver` < `<repo>/.trailspec/agents`.
 */
export function listDrivers(repoDir?: string): AgentDriver[] {
  const byId = new Map<string, AgentDriver>();
  const add = (list: Iterable<AgentDriver>): void => {
    for (const driver of list) byId.set(driver.id, driver);
  };
  add(BUILTIN_DRIVERS);
  add(loadDriversFrom(userDriversDir()));
  add(registered.values());
  if (repoDir) add(loadDriversFrom(path.join(repoDir, '.trailspec', 'agents')));
  return [...byId.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function getDriver(id: string, repoDir?: string): AgentDriver | undefined {
  return listDrivers(repoDir).find((driver) => driver.id === id);
}

/** The drivers for the given target ids; unknown ids are skipped (doctor reports them). */
export function driversFor(targets: readonly string[], repoDir?: string): AgentDriver[] {
  const all = listDrivers(repoDir);
  return targets.map((id) => all.find((d) => d.id === id)).filter((d): d is AgentDriver => d !== undefined);
}

export function unknownTargets(targets: readonly string[], repoDir?: string): string[] {
  const known = new Set(listDrivers(repoDir).map((d) => d.id));
  return targets.filter((id) => !known.has(id));
}

/** The driver whose CLI is selected by the `--agent` flag of `trailspec hook`. */
export function driverForHookFlag(flag: string, repoDir?: string): AgentDriver | undefined {
  return listDrivers(repoDir).find((driver) => driver.hooks?.flag === flag);
}

/** The target a `default_adapter` belongs to. */
export function driverForAdapter(adapter: string | undefined, repoDir?: string): AgentDriver | undefined {
  if (!adapter) return undefined;
  return listDrivers(repoDir).find((driver) => driver.adapters.includes(adapter));
}

/** Writes the hook configuration of every target that has hooks. Returns what happened to each file. */
export function ensureHooks(repoDir: string, targets: readonly string[], options: { guardOnly?: boolean } = {}): Record<string, FileAction> {
  const actions: Record<string, FileAction> = {};
  for (const driver of driversFor(targets, repoDir)) {
    if (driver.hooks) Object.assign(actions, driver.hooks.ensure(repoDir, { guardOnly: options.guardOnly === true }));
  }
  return actions;
}

/** Home folders of every known CLI (the guards leave them editable: their settings, caches, memory). */
export function allHomeDirs(repoDir?: string): string[] {
  return [...new Set(listDrivers(repoDir).flatMap((driver) => driver.homeDirs))];
}

/** First path segment of everything the drivers own: folders the legacy-doc scanner must skip. */
export function driverRootDirs(): string[] {
  const roots = new Set<string>();
  for (const driver of BUILTIN_DRIVERS) {
    for (const p of [driver.skills.dir, driver.commandsDir, ...driver.ownedFiles]) {
      const head = p.split('/')[0];
      if (head) roots.add(head);
    }
  }
  return [...roots];
}

/** Repo-relative path of an installed skill for a driver. */
export function skillRelPath(driver: AgentDriver, skillName: string): string {
  return driver.skills.layout === 'folder' ? `${driver.skills.dir}/${skillName}/SKILL.md` : `${driver.skills.dir}/${skillName}.md`;
}
