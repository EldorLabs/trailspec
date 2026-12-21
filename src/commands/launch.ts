import { spawn } from 'node:child_process';
import path from 'node:path';
import { driverForAdapter, driversFor, listDrivers, type AgentDriver } from '../core/agent-drivers.js';
import { isBinaryAvailable, resolveBinaryExecutable } from '../core/agent-adapter.js';
import { registry } from '../core/extension-registry.js';
import { t } from '../core/i18n.js';
import { codeRepoPaths } from '../core/code-repos.js';
import { readTrailspecConfig } from '../core/template-installer.js';
import { resolveStoryDir } from '../core/story-stage.js';
import { locateFromStory, nearestConfig } from './phase.js';

/**
 * `trailspec run|bootstrap|refine`: shortcuts that open the agent CLI's own interactive session
 * (its TUI) with the first prompt already typed. Trailspec calls no model here: the slash command
 * installed in the repository (`/trailspec-run`, ...) does the work in front of the user.
 */
export type LaunchKind = 'run' | 'bootstrap' | 'refine' | 'intake';

export interface LaunchOptions {
  kind: LaunchKind;
  /** Story folder or `handoff.yaml` (run) / story folder (refine). */
  storyPath?: string;
  /** Agent to open: a driver id (`claude`, `agent`, `opencode`, a fork) or the CLI name (`agy`). */
  agent?: string;
  model?: string;
  /** Multi-repository story: which repository's session to open. */
  repo?: string;
  planRepo?: string;
  cwd?: string;
  /** Only report what would be launched. */
  dryRun?: boolean;
}

export interface LaunchPlan {
  driver: AgentDriver;
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  slashCommand: string;
  /** Extra environment variables for the spawned CLI. */
  env?: Record<string, string>;
}

const COMMAND_FILE: Record<LaunchKind, string> = {
  run: 'trailspec-run',
  bootstrap: 'trailspec-bootstrap',
  refine: 'trailspec-refine',
  intake: 'trailspec-intake',
};

function findDriver(agent: string, dir: string): AgentDriver | undefined {
  const wanted = agent.toLowerCase();
  return driverForAdapter(wanted, dir) ?? listDrivers(dir).find(
    (d) => d.id.toLowerCase() === wanted || d.hooks?.flag === wanted || d.binaries.some((b) => b.toLowerCase() === wanted) || d.launch?.command.toLowerCase() === wanted
  );
}

/** The agent to open: `--agent`, else the config's executor, else the first target whose CLI is installed. */
function pickDriver(agent: string | undefined, dir: string): AgentDriver {
  if (agent) {
    const found = findDriver(agent, dir);
    if (!found?.launch) {
      throw new Error(t('Agente "{agent}" desconhecido ou sem como abrir a sessão. Conhecidos: {known}.', { agent, known: listDrivers(dir).filter((d) => d.launch).map((d) => d.id).join(', ') }));
    }
    return found;
  }
  const config = readTrailspecConfig(dir);
  const preferred = driverForAdapter(config?.default_adapter, dir);
  // The repository's own targets decide: a fork-only repository must not open a stock CLI that happens to be installed.
  const fromTargets = driversFor(config?.targets ?? [], dir);
  const first = preferred && (fromTargets.length === 0 || fromTargets.some((d) => d.id === preferred.id)) ? [preferred] : [];
  const candidates = [...first, ...fromTargets].filter((d) => d.launch);
  const installed = candidates.find((d) => isBinaryAvailable(d.launch!.command));
  const chosen = installed ?? candidates[0];
  if (!chosen) throw new Error(t('Nenhum agente configurado neste repositório. Use --agent <id> (ex.: claude).'));
  return chosen;
}

/** `001` or `001-cupom` becomes `stories/001-cupom` when the folder exists; anything else is passed through. */
function storyRelative(planDir: string, storyPath: string, cwd: string): string {
  try {
    const dir = resolveStoryDir(storyPath, planDir, cwd);
    const rel = path.relative(planDir, dir).split(path.sep).join('/');
    return rel.startsWith('..') ? storyPath : rel;
  } catch {
    return storyPath;
  }
}

export function planLaunch(options: LaunchOptions): LaunchPlan {
  const custom = registry.launchPlanner();
  if (custom) {
    const plan = custom.plan(options);
    if (plan) return plan;
  }
  return defaultLaunchPlan(options);
}

/** The built-in plan (what runs when no launch planner is registered or it declines). */
export function defaultLaunchPlan(options: LaunchOptions): LaunchPlan {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  let workDir: string;
  let argument = '';

  if (options.kind === 'run') {
    if (!options.storyPath) throw new Error(t('Informe a história: trailspec run <história>.'));
    const located = locateFromStory(options.storyPath, cwd, options.repo);
    workDir = located.targetRepo;
    argument = located.storyDir;
  } else {
    // bootstrap and refine work from the planning repository (code is read, never written).
    const near = options.planRepo ? { dir: path.resolve(cwd, options.planRepo), config: readTrailspecConfig(path.resolve(cwd, options.planRepo)) } : nearestConfig(cwd);
    const config = near?.config;
    const planDir = config?.role === 'control-plane' ? near!.dir : config?.plan_repo ? path.resolve(near!.dir, config.plan_repo) : undefined;
    if (!planDir || readTrailspecConfig(planDir)?.role !== 'control-plane') {
      throw new Error(t('Não achei o repositório de planejamento. Rode a partir dele (ou do repositório de código vinculado) ou use --plan-repo.'));
    }
    workDir = planDir;
    if (options.kind === 'intake') argument = options.storyPath ?? '';
    if (options.kind === 'refine') {
      argument = options.storyPath ? storyRelative(planDir, options.storyPath, cwd) : '';
    }
    if (options.kind === 'bootstrap' && codeRepoPaths(planDir, readTrailspecConfig(planDir)).length === 0) {
      throw new Error(t('Nenhum repositório de código vinculado a este plano. Rode `trailspec repos add <caminho>`.'));
    }
  }

  const driver = pickDriver(options.agent, workDir);
  const launch = driver.launch!;
  const name = COMMAND_FILE[options.kind];
  const slashCommand = argument ? `/${name} ${argument}` : `/${name}`;
  const prompt =
    launch.slashCommands === false
      ? t('Siga as instruções do comando {name} ({dir}/{name}.md){arg}.', { name, dir: driver.commandsDir, arg: argument ? ` ${argument}` : '' })
      : slashCommand;

  const args = [...launch.args];
  if (options.model && launch.modelFlag) args.push(launch.modelFlag, options.model);
  args.push(launch.promptFlag ? `${launch.promptFlag}=${prompt}` : prompt);
  return { driver, command: launch.command, args, cwd: workDir, prompt, slashCommand };
}

/** Opens the agent's TUI in the right folder and waits until the person closes it. */
export async function executeLaunch(options: LaunchOptions): Promise<{ plan: LaunchPlan; exitCode: number; launched: boolean }> {
  const plan = planLaunch(options);
  if (options.dryRun) return { plan, exitCode: 0, launched: false };
  if (!isBinaryAvailable(plan.command)) {
    throw new Error(t('A CLI "{command}" ({label}) não foi encontrada no PATH. Instale-a ou escolha outra com --agent.', { command: plan.command, label: plan.driver.label }));
  }
  const resolved = resolveBinaryExecutable(plan.command);
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
  const quote = (value: string): string => `"${value.replace(/"/g, '\\"')}"`;
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(resolved, viaShell ? plan.args.map(quote) : plan.args, { cwd: plan.cwd, stdio: 'inherit', shell: viaShell, ...(plan.env ? { env: { ...process.env, ...plan.env } } : {}) });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 0));
  });
  return { plan, exitCode, launched: true };
}

