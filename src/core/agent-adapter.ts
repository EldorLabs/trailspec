import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import type {
  AdapterModelConfig,
  AdapterName,
  CurrentTaskProjection,
  CustomTool,
  ExecEffort,
  ModelTier,
  TrailspecConfig,
} from './types.js';
import { t } from './i18n.js';

export type AgentRole =
  | 'cartographer'
  | 'pathfinder'
  | 'trailblazer'
  | 'sentinel'
  | 'warden'
  | 'chronicler'
  | string;

export interface AgentInvocationInput {
  adapter: AdapterName;
  role: AgentRole;
  cwd: string;
  execEffort: ExecEffort;
  modelTier: ModelTier;
  model?: string;
  prompt: string;
  readOnly: boolean;
  storyId: string;
  phaseId?: string;
  attempt?: number;
  allowedFiles?: string[];
  planRepo?: string;
  verbose?: boolean;
  /**
   * Receives a short single-line summary of the current action. When provided and
   * `verbose` is off, nothing is streamed to the terminal: the full transcript
   * (stdout and stderr) goes only to `.trailspec/logs/`.
   */
  onProgress?: (statusLine: string) => void;
}

export interface AgentExecutionResult {
  /** Model actually used (detected from the session, else the configured one). */
  model?: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  command: string;
  args: string[];
  modelTier: ModelTier;
  /** Set to true when the user is in manual IDE mode (Antigravity IDE without CLI or ide-manual) */
  ideHandoff?: boolean;
  /** Path to the full raw execution log written under .trailspec/logs/ */
  logPath?: string;
  /** Token and cost usage, when the CLI reports it (currently Claude stream-json). */
  usage?: AgentUsage;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd?: number;
}

export function formatTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** "12.3k entrada / 4.1k saída · ~US$0.12" */
export function formatUsage(usage: AgentUsage): string {
  const base = t(`{formatTokens} entrada / {formatTokens2} saída`, { formatTokens: formatTokens(usage.inputTokens + usage.cacheReadTokens), formatTokens2: formatTokens(usage.outputTokens) });
  return usage.costUsd !== undefined ? `${base} · ~US$${usage.costUsd.toFixed(2)}` : base;
}

export function sumUsage(list: Array<AgentUsage | undefined>): AgentUsage | undefined {
  const present = list.filter((u): u is AgentUsage => u !== undefined);
  if (present.length === 0) return undefined;
  const costs = present.map((u) => u.costUsd).filter((c): c is number => c !== undefined);
  return {
    inputTokens: present.reduce((a, u) => a + u.inputTokens, 0),
    outputTokens: present.reduce((a, u) => a + u.outputTokens, 0),
    cacheReadTokens: present.reduce((a, u) => a + u.cacheReadTokens, 0),
    ...(costs.length ? { costUsd: costs.reduce((a, c) => a + c, 0) } : {}),
  };
}

export interface AgentExecutor {
  execute(input: AgentInvocationInput): Promise<AgentExecutionResult>;
}

export function resolveModelTier(execEffort: ExecEffort): ModelTier {
  return execEffort === 'mechanical' ? 'fast' : 'reasoning';
}

/** Default model per effort tier, written to `.trailspec/config.yaml` by `trailspec init`. */
export function defaultAdapterModels(
  adapter: AdapterName | undefined
): AdapterModelConfig | undefined {
  switch (adapter) {
    case 'claude':
      return { mechanical: 'haiku', standard: 'sonnet', 'needs-judgment': 'sonnet' };
    case 'gemini':
      return {
        mechanical: 'gemini-2.5-flash',
        standard: 'gemini-2.5-flash',
        'needs-judgment': 'gemini-2.5-pro',
      };
    default:
      return undefined;
  }
}

/**
 * Resolves the model exclusively from `--model` (override) or
 * `.trailspec/config.yaml`. No model name is hardcoded here.
 */
export function resolveConfiguredModel(
  adapter: AdapterName,
  execEffort: ExecEffort,
  config?: TrailspecConfig | null,
  override?: string
): string | undefined {
  if (adapter === 'ide-manual') return undefined;
  if (override?.trim()) return override.trim();
  const adapterModels = config?.adapters?.[adapter]?.models;
  if (execEffort === 'needs-judgment') {
    return adapterModels?.['needs-judgment'] || adapterModels?.needs_judgment || undefined;
  }
  return adapterModels?.[execEffort] || undefined;
}

export function buildAdapterCommand(input: AgentInvocationInput): {
  command: string;
  args: string[];
} {
  switch (input.adapter) {
    case 'gemini': {
      const args = ['-p'];
      if (input.model) args.push('-m', input.model);
      return { command: 'gemini', args };
    }
    case 'agy': {
      // Antigravity CLI: `-p` needs the prompt attached (`-p=<text>`) and ignores stdin, so the
      // prompt is added by `executeAgent` (a short pointer to a prompt file; see `usesPromptArg`).
      const args = ['--dangerously-skip-permissions'];
      if (input.model) args.push('--model', input.model);
      return { command: 'agy', args };
    }
    case 'claude': {
      const args = ['-p', '--output-format', 'stream-json', '--verbose'];
      if (input.model) args.push('--model', input.model);
      return { command: 'claude', args };
    }
    case 'opencode': {
      const args = ['run'];
      if (input.model) args.push('-m', input.model);
      return { command: 'opencode', args };
    }
    case 'ide-manual': {
      return { command: 'ide-manual', args: [] };
    }
    default: {
      const tool = findCustomTool(input.adapter, input.cwd, input.planRepo);
      if (!tool) {
        throw new Error(
          t(`Ferramenta personalizada "{adapter}" não encontrada em .trailspec/config.yaml (custom_tools).`, { adapter: input.adapter })
        );
      }
      const args = [...tool.args];
      if (input.model && tool.model_flag) args.push(tool.model_flag, input.model);
      return { command: tool.command, args };
    }
  }
}

/** Looks the tool up in the config of the working repo, then of the plan repo. */
export function findCustomTool(
  adapter: string,
  ...dirs: Array<string | undefined>
): CustomTool | undefined {
  const id = adapter.replace(/^custom:/, '');
  for (const dir of dirs) {
    if (!dir) continue;
    const configPath = path.join(dir, '.trailspec', 'config.yaml');
    if (!fs.existsSync(configPath)) continue;
    const config = yaml.load(fs.readFileSync(configPath, 'utf8'), {
      schema: yaml.JSON_SCHEMA,
    }) as TrailspecConfig | null;
    const tool = config?.custom_tools?.find((t) => t.id === id);
    if (tool) return tool;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Observability: Context Header, Log File & Real-time Streaming
// ---------------------------------------------------------------------------

export function formatAgentContextHeader(input: AgentInvocationInput): string {
  const modelLabel = input.model
    ? `${input.model} (effort: ${input.execEffort} | tier: ${input.modelTier})`
    : t(`padrão do CLI (effort: {execEffort} | tier: {modelTier})`, { execEffort: input.execEffort, modelTier: input.modelTier });

  return [
    '┌─ Trailspec Agent Execution ──────────────────────────────────────────',
    `│ Agente/Skill:          ${input.role}`,
    `│ Executor:              ${input.adapter}`,
    `│ Modelo / Tier:         ${modelLabel}`,
    t(`│ Diretório de Trabalho: {cwd}`, { cwd: input.cwd }),
    '└────────────────────────────────────────────────────────────────────',
  ].join('\n');
}

export function createAgentLogPath(cwd: string, role: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeRole = role.replace(/[^a-zA-Z0-9_-]+/g, '_') || 'agent';
  const logsDir = path.join(cwd, '.trailspec', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  return path.join(logsDir, `${timestamp}-${safeRole}.log`);
}

function appendToLog(logPath: string, chunk: string): void {
  try {
    fs.appendFileSync(logPath, chunk, 'utf8');
  } catch {
    // Non-fatal: logging failure must never abort agent execution
  }
}

class LineBufferedStreamer {
  private buffer = '';

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.onLine(line);
      newlineIdx = this.buffer.indexOf('\n');
    }
  }

  flush(): void {
    const remaining = this.buffer.replace(/\r$/, '');
    this.buffer = '';
    if (remaining.length > 0) {
      this.onLine(remaining);
    }
  }
}

import { ClaudeStreamJsonProcessor } from './claude-stream.js';
export { ClaudeStreamJsonProcessor };

// ---------------------------------------------------------------------------
// CLI availability & path resolution
// ---------------------------------------------------------------------------

/**
 * Checks whether a CLI binary is reachable on the system PATH.
 * Uses `where.exe` on Windows and `which` on POSIX. Returns false on any error.
 */
export function isBinaryAvailable(command: string): boolean {
  if (command === 'ide-manual') return false;
  const checker = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    execFileSync(checker, [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * On Windows, resolves the actual executable path via `where.exe` to find `.cmd`,
 * `.exe`, `.bat`, or `.ps1` files in the PATH.
 */
export function resolveBinaryExecutable(command: string): string {
  if (process.platform !== 'win32') {
    return command;
  }
  try {
    const output = execFileSync('where.exe', [command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = output
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Prefer native Windows wrappers in order of preference: .cmd, .exe, .bat, .ps1
    const preferred =
      lines.find((l) => /\.(cmd|exe|bat)$/i.test(l)) ||
      lines.find((l) => /\.ps1$/i.test(l)) ||
      lines[0];

    if (preferred && fs.existsSync(preferred)) {
      return preferred;
    }
  } catch {
    // fallback to original command
  }
  return command;
}

// ---------------------------------------------------------------------------
// IDE handoff file writers
// ---------------------------------------------------------------------------

/**
 * Writes `.trailspec/bootstrap-task.md` for execution directly inside
 * the Antigravity IDE when using manual IDE mode.
 */
export function writeBootstrapTaskFile(input: AgentInvocationInput): string {
  const trailspecDir = path.join(input.cwd, '.trailspec');
  fs.mkdirSync(trailspecDir, { recursive: true });

  const taskPath = path.join(trailspecDir, 'bootstrap-task.md');
  const lines: string[] = [
    '# Trailspec Bootstrap — Tarefa para Antigravity IDE',
    '',
    `> Modo de execução: **Modo Antigravity IDE (${input.adapter})**.`,
    '',
    '## Instruções para o Antigravity IDE',
    '',
    '1. Abra o repositório como Workspace no **Antigravity IDE**.',
    '2. No chat do Antigravity, execute a skill **Cartographer** colando o prompt abaixo:',
    '',
    '---',
    '',
    '### Prompt para o Chat do Antigravity',
    '',
    '```',
    input.prompt,
    '```',
    '',
    '---',
    '',
    '## Metadados da Tarefa',
    '',
    `- **Role:** \`${input.role}\``,
    `- **Modo:** \`read-only\` (Cartographer)`,
    `- **Control Plane:** \`${input.planRepo ?? 'não definido'}\``,
    `- **Execution Plane:** \`${input.cwd}\``,
    '',
  ];

  fs.writeFileSync(taskPath, lines.join('\n'), 'utf8');
  return taskPath;
}

/**
 * Ensures `.trailspec/current-task.yaml` exists for execution directly inside
 * the Antigravity IDE when using manual IDE mode.
 */
export function writeCurrentTaskProjectionOrPrompt(
  input: AgentInvocationInput,
  currentTaskYamlPath?: string
): string {
  const trailspecDir = path.join(input.cwd, '.trailspec');
  fs.mkdirSync(trailspecDir, { recursive: true });

  const taskYamlPath = currentTaskYamlPath ?? path.join(trailspecDir, 'current-task.yaml');

  if (!fs.existsSync(taskYamlPath)) {
    const fallbackProjection: CurrentTaskProjection = {
      version: '1.0',
      story_id: input.storyId,
      feature_branch: `feat/${input.storyId}`,
      context_slice: {
        summary: `Execução da skill ${input.role} via Antigravity IDE`,
        architectural_constraints: [],
      },
      phase: {
        id: input.phaseId ?? 'phase-1',
        name: `Fase ${input.role}`,
        agent_role: input.role,
        exec_effort: input.execEffort,
        file_affinity_group: 'default',
        allowed_files: input.allowedFiles ?? [],
        read_only_files: [],
        instructions: input.prompt,
        acceptance_commands: [],
      },
      quality_gates: {
        code_review: false,
        max_retries: 3,
      },
    };
    fs.writeFileSync(taskYamlPath, yaml.dump(fallbackProjection, { noRefs: true }), 'utf8');
  }

  return taskYamlPath;
}

// ---------------------------------------------------------------------------
// CLI executor
// ---------------------------------------------------------------------------

export class CliAgentExecutor implements AgentExecutor {
  async execute(input: AgentInvocationInput): Promise<AgentExecutionResult> {
    const { command, args } = buildAdapterCommand(input);
    const isVerbose = Boolean(input.verbose || process.env.TRAILSPEC_VERBOSE === '1');
    const header = formatAgentContextHeader(input);

    // Modo silencioso: com onProgress e sem --verbose, o terminal recebe só uma linha dinâmica;
    // a transcrição completa vai para .trailspec/logs/.
    const quiet = Boolean(input.onProgress) && !isVerbose;

    // Exibe cabeçalho de contexto em tempo real antes de qualquer despacho
    if (!quiet) {
      process.stderr.write(`\n${header}\n`);
    }

    const logPath = createAgentLogPath(
      input.cwd,
      input.phaseId ? `${input.role}-${input.phaseId}` : input.role
    );
    fs.writeFileSync(
      logPath,
      [
        header,
        `Command: ${command} ${args.join(' ')}`,
        `Timestamp: ${new Date().toISOString()}`,
        `Story: ${input.storyId}${input.phaseId ? ` | Phase: ${input.phaseId}` : ''}`,
        '--- STREAM OUTPUT ---',
        '',
      ].join('\n'),
      'utf8'
    );

    // --- Modo Antigravity IDE (Manual) --------------------------------------
    // Ativado APENAS se o usuário escolheu explicitamente 'ide-manual',
    // OU se usou 'gemini' sem o CLI instalado no terminal.
    // NUNCA redireciona 'claude' ou 'opencode' para o Modo IDE!
    const isIdeManual =
      input.adapter === 'ide-manual' ||
      (input.adapter === 'gemini' && !isBinaryAvailable('gemini'));

    if (isIdeManual) {
      const isBootstrap = input.role === 'cartographer' || input.storyId === 'bootstrap';
      const isMigration = input.role === 'pathfinder' || input.storyId === 'migrate-plan';

      let taskFilePath: string;
      if (isBootstrap) {
        taskFilePath = writeBootstrapTaskFile(input);
      } else if (isMigration) {
        const migrationTaskPath = path.join(input.cwd, '.trailspec', 'migration-task.md');
        if (!fs.existsSync(migrationTaskPath)) {
          fs.mkdirSync(path.dirname(migrationTaskPath), { recursive: true });
          fs.writeFileSync(
            migrationTaskPath,
            t(`# Trailspec Migrate Plan — Tarefa para Antigravity IDE\n\n\`\`\`\n{prompt}\n\`\`\`\n`, { prompt: input.prompt }),
            'utf8'
          );
        }
        taskFilePath = migrationTaskPath;
      } else {
        const currentTaskYaml = path.join(input.cwd, '.trailspec', 'current-task.yaml');
        taskFilePath = writeCurrentTaskProjectionOrPrompt(
          input,
          fs.existsSync(currentTaskYaml) ? currentTaskYaml : undefined
        );
      }

      const instruction = [
        '',
        '================================================================================',
        `[trailspec] MODO ANTIGRAVITY IDE ATIVADO (${input.adapter}):`,
        t(`[trailspec] Arquivo de tarefa pronto em:`),
        `         ${taskFilePath}`,
        `[trailspec] 1. Abra o projeto no Antigravity IDE.`,
        isBootstrap
          ? t(`[trailspec] 2. No chat do Antigravity, execute a skill "cartographer" usando as instruções em .trailspec/bootstrap-task.md.`)
          : isMigration
            ? t(`[trailspec] 2. No chat do Antigravity, execute a skill "pathfinder" usando as instruções em .trailspec/migration-task.md.`)
            : `[trailspec] 2. No chat do Antigravity, execute a skill "${input.role}" baseando-se em .trailspec/current-task.yaml:`,
        isBootstrap
          ? t(`[trailspec] 3. Após o mapeamento, continue com o planejamento e execução das histórias.`)
          : isMigration
            ? t(`[trailspec] 3. Após concluir a migração no IDE, rode "trailspec memory index" para atualizar o índice FTS5.`)
            : t(`         > Execute a skill {role} respeitando allowed_files e instruções de .trailspec/current-task.yaml\n`, { role: input.role }) +
              t(`[trailspec] 3. Após a implementação no IDE, execute novamente "trailspec run" para validar os quality gates.`),
        '================================================================================',
        '',
      ].join('\n');

      process.stderr.write(`${instruction}\n`);
      appendToLog(logPath, `${instruction}\n--- EXIT CODE: 0 (ideHandoff) ---\n`);

      return {
        exitCode: 0,
        stdout: instruction,
        stderr: '',
        command,
        args,
        modelTier: input.modelTier,
        ideHandoff: true,
        logPath,
      };
    }

    // --- Execução Real via CLI (claude, opencode, gemini com CLI) ------------
    // Verifica se o binário realmente existe no PATH
    if (!isBinaryAvailable(command)) {
      const errorMsg =
        t(`[trailspec error] CLI "{command}" ({adapter}) não foi encontrado no PATH do sistema.\n`, { command: command, adapter: input.adapter }) +
        t(`Certifique-se de que "{command}" está instalado e acessível no terminal (PowerShell/CMD),\n`, { command: command }) +
        t(`ou reconfigure o executor padrão via "trailspec init".`);
      if (!quiet) {
        process.stderr.write(`\n${errorMsg}\n\n`);
      }
      appendToLog(logPath, `${errorMsg}\n--- EXIT CODE: 127 ---\n`);
      return {
        exitCode: 127,
        stdout: '',
        stderr: errorMsg,
        command,
        args,
        modelTier: input.modelTier,
        logPath,
      };
    }

    // Resolve o caminho completo no Windows (.cmd, .exe, .ps1)
    const resolvedCommand = resolveBinaryExecutable(command);
    const isPs1 = process.platform === 'win32' && /\.ps1$/i.test(resolvedCommand);

    let spawnCmd = resolvedCommand;
    let spawnArgs = args;
    let spawnShell: boolean = process.platform === 'win32';

    // CLIs that take the prompt as an argument (not stdin): the prompt goes to a file inside the
    // working repository and the argument only points to it, so size, quotes and newlines never
    // hit the command line limits.
    const promptViaArg = input.adapter === 'agy';
    if (promptViaArg) {
      const promptDir = path.join(input.cwd, '.trailspec', 'prompts');
      fs.mkdirSync(promptDir, { recursive: true });
      const promptFile = path.join(promptDir, `${input.role}-${Date.now()}.md`);
      fs.writeFileSync(promptFile, input.prompt, 'utf8');
      spawnArgs = [...args, `-p=Leia o arquivo ${promptFile} e execute exatamente as instruções que ele contém. Não responda antes de ler.`];
      // A real executable: no shell, so Node quotes the argument that has spaces.
      if (/\.exe$/i.test(resolvedCommand)) spawnShell = false;
    }

    if (isPs1) {
      spawnCmd = 'powershell.exe';
      spawnArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolvedCommand, ...spawnArgs];
      spawnShell = false;
    }

    const writeStreamLine = (line: string): void => {
      if (quiet) {
        // "  │ [claude] ⚙ Lendo arquivo: x" -> "Lendo arquivo: x"
        const status = line
          .replace(/^\s*│\s*(\[[^\]]+\]\s*)?/, '')
          .replace(/^[⚙✓✗⚠]\s*/, '')
          .trim();
        if (status) input.onProgress?.(status);
        return;
      }
      process.stderr.write(`${line}\n`);
    };

    input.onProgress?.(`Iniciando ${input.role} (${input.adapter})...`);

    const claudeProcessor =
      input.adapter === 'claude'
        ? new ClaudeStreamJsonProcessor(isVerbose, writeStreamLine)
        : null;

    const stdoutStreamer = new LineBufferedStreamer((line) => {
      if (claudeProcessor) {
        claudeProcessor.processLine(line);
      } else if (line.length > 0) {
        writeStreamLine(`  │ [${input.adapter}] ${line}`);
      }
    });

    // Avisos de stderr: sempre no log; no terminal só em --verbose (falhas são reportadas pelo comando).
    const stderrStreamer = new LineBufferedStreamer((line) => {
      if (line.length > 0 && !quiet) {
        writeStreamLine(`  │ [${input.adapter}:err] ${line}`);
      }
    });

    return new Promise<AgentExecutionResult>((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: input.cwd,
        shell: spawnShell,
        env: {
          ...process.env,
          TRAILSPEC_ROLE: input.role,
          TRAILSPEC_EXEC_EFFORT: input.execEffort,
          TRAILSPEC_MODEL_TIER: input.modelTier,
          TRAILSPEC_READ_ONLY: input.readOnly ? '1' : '0',
          TRAILSPEC_STORY_ID: input.storyId,
          ...(input.phaseId ? { TRAILSPEC_PHASE_ID: input.phaseId } : {}),
          ...(isVerbose ? { TRAILSPEC_VERBOSE: '1' } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      // Passa o prompt via stdin para evitar truncamento de linha de comando no Windows
      // (limite de 8191 caracteres no cmd.exe) e problemas de escape de aspas ou quebras de linha
      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignora EPIPE caso o processo filho feche stdin antes de consumir tudo
        });
        child.stdin.setDefaultEncoding('utf8');
        if (!promptViaArg) child.stdin.write(input.prompt);
        child.stdin.end();
      }

      let rawStdout = '';
      let rawStderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        rawStdout += text;
        appendToLog(logPath, text);
        stdoutStreamer.push(text);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        rawStderr += text;
        appendToLog(logPath, `[stderr] ${text}`);
        stderrStreamer.push(text);
      });

      child.on('error', (err) => {
        stdoutStreamer.flush();
        stderrStreamer.flush();
        appendToLog(logPath, `\n--- PROCESS ERROR: ${err.message} ---\n`);
        reject(
          new Error(
            `Falha ao iniciar adaptador "${command}" (${input.adapter}): ${err.message}`
          )
        );
      });

      child.on('close', (code) => {
        stdoutStreamer.flush();
        stderrStreamer.flush();
        const exitCode = code ?? 1;
        appendToLog(logPath, `\n--- EXIT CODE: ${exitCode} ---\n`);

        const cleanStdout = claudeProcessor
          ? claudeProcessor.getCleanOutput(rawStdout)
          : rawStdout;

        resolve({
          exitCode,
          stdout: cleanStdout,
          stderr: rawStderr,
          command,
          args,
          modelTier: input.modelTier,
          logPath,
          ...(claudeProcessor?.usage ? { usage: claudeProcessor.usage } : {}),
          ...((claudeProcessor?.detectedModel ?? input.model)
            ? { model: claudeProcessor?.detectedModel ?? input.model }
            : {}),
        });
      });
    });
  }
}

export function resolveAdapterName(
  explicit?: string,
  config?: TrailspecConfig | null
): AdapterName {
  const candidate = (
    explicit ||
    process.env.TRAILSPEC_ADAPTER ||
    config?.default_adapter ||
    'gemini'
  ).toLowerCase();

  if (
    candidate === 'gemini' ||
    candidate === 'agy' ||
    candidate === 'claude' ||
    candidate === 'opencode' ||
    candidate === 'ide-manual' ||
    /^custom:[a-z0-9][a-z0-9-]*$/.test(candidate)
  ) {
    return candidate as AdapterName;
  }
  throw new Error(
    t(`Adaptador CLI inválido: "{candidate}". Valores suportados: gemini, agy, claude, opencode, ide-manual ou custom:<id> (ferramenta registrada no init).`, { candidate: candidate })
  );
}
