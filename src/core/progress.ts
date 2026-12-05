import * as clack from '@clack/prompts';
import { formatUsage, type AgentExecutionResult } from './agent-adapter.js';
import { t } from './i18n.js';

export interface AgentSpinner {
  /** Pass as `onProgress` to the agent invocation. Undefined when verbose (raw streaming is used instead). */
  onProgress: ((statusLine: string) => void) | undefined;
  /** Stops the spinner with total time + model. No-op if the spinner never started (e.g. IDE handoff). */
  succeed(result: AgentExecutionResult, fallbackModel?: string): void;
  /** Stops the spinner marking failure. */
  fail(message: string): void;
}

function fitToTerminal(line: string, reserved = 6): string {
  const single = line.replace(/\s+/g, ' ').trim();
  const width = Math.max(20, (process.stdout.columns ?? 80) - reserved);
  return single.length <= width ? single : `${single.slice(0, width - 3)}...`;
}

function formatElapsed(ms: number): string {
  return ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/**
 * Single dynamic status line for agent execution. The clack spinner starts lazily on the
 * first progress event, so flows that print their own instructions (IDE handoff) are not
 * garbled. With `verbose`, no spinner is used and the raw stream is left to the executor.
 */
export function createAgentSpinner(label: string, verbose: boolean): AgentSpinner {
  if (verbose) {
    return { onProgress: undefined, succeed: () => undefined, fail: () => undefined };
  }

  const startedAt = Date.now();
  const interactive = Boolean(process.stdout.isTTY);
  const s = clack.spinner();
  let started = false;

  const onProgress = (statusLine: string): void => {
    if (!interactive) return; // quiet in non-TTY; full transcript stays in .trailspec/logs/
    const text = fitToTerminal(statusLine);
    if (!started) {
      started = true;
      s.start(text);
    } else {
      s.message(text);
    }
  };

  return {
    onProgress,
    succeed(result, fallbackModel) {
      const model = result.model ?? fallbackModel ?? t('padrão do CLI');
      const usage = result.usage ? ` · ${formatUsage(result.usage)}` : '';
      const summary = t(`{label} concluído em {formatElapsed} · modelo: {model}{usage}`, { label: label, formatElapsed: formatElapsed(Date.now() - startedAt), model: model, usage: usage });
      if (started) {
        s.stop(summary);
        started = false;
      } else if (!result.ideHandoff) {
        console.log(summary);
      }
    },
    fail(message) {
      if (started) {
        s.stop(fitToTerminal(t(`✗ {label} falhou: {message}`, { label: label, message: message })));
        started = false;
      }
    },
  };
}

/**
 * Runs one agent invocation under a single-line spinner. Always stops the spinner,
 * marking failure when the call throws or exits non-zero (the caller reports details).
 */
export async function withAgentSpinner(
  label: string,
  verbose: boolean,
  invoke: (onProgress: ((statusLine: string) => void) | undefined) => Promise<AgentExecutionResult>,
  fallbackModel?: string
): Promise<AgentExecutionResult> {
  const spinner = createAgentSpinner(label, verbose);
  let result: AgentExecutionResult;
  try {
    result = await invoke(spinner.onProgress);
  } catch (error) {
    spinner.fail(error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (result.exitCode === 0) {
    spinner.succeed(result, fallbackModel);
  } else {
    spinner.fail(`exit ${result.exitCode}`);
  }
  return result;
}

export interface PipelineSpinner {
  /** Closes the previous step (permanent line with its time) and starts a new one. */
  step(message: string): void;
  /** Pass to the agent invocation; undefined with --verbose (raw stream is used instead). */
  onProgress: ((statusLine: string) => void) | undefined;
  /** Closes the current step and prints the final message. */
  succeed(message: string): void;
  /** Closes the current step as failed. */
  fail(message: string): void;
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Stable progress for a multi-step pipeline. Finished steps become permanent lines
 * (`✔ message  3.2s`); only the running step is animated, on a single line that carries a
 * live timer and an activity counter. The text never changes per agent event (that made the
 * old status line flicker): it is redrawn at most 4x/s with `\r` + erase-line, so there is
 * no cursor-up arithmetic that a wrapped line could break.
 * Non-TTY or --verbose: one plain line per step.
 */
export function createPipelineSpinner(verbose: boolean): PipelineSpinner {
  const interactive = Boolean(process.stdout.isTTY) && !verbose;
  let label = '';
  let stepStartedAt = 0;
  let actions = 0;
  let frame = 0;
  let timer: NodeJS.Timeout | undefined;

  const width = (): number => Math.max(20, (process.stdout.columns ?? 80) - 2);
  const clip = (text: string): string => {
    const chars = [...text];
    return chars.length <= width() ? text : `${chars.slice(0, width() - 1).join('')}…`;
  };
  const render = (): void => {
    const elapsed = formatElapsed(Date.now() - stepStartedAt);
    const extra = actions > 0 ? t(` · {actions} ação(ões) do agente`, { actions: actions }) : '';
    process.stdout.write(`\r\u001b[2K${clip(`${FRAMES[frame++ % FRAMES.length]} ${label} · ${elapsed}${extra}`)}`);
  };
  const closeStep = (mark: string, suffix: string): void => {
    if (!label) return;
    if (timer) clearInterval(timer);
    timer = undefined;
    const took = formatElapsed(Date.now() - stepStartedAt);
    if (interactive) process.stdout.write('\r\u001b[2K');
    console.log(clip(`${mark} ${label}${suffix} (${took})`));
    label = '';
  };

  return {
    step(message) {
      closeStep('✔', '');
      label = message;
      stepStartedAt = Date.now();
      actions = 0;
      if (interactive) {
        render();
        timer = setInterval(render, 250);
        timer.unref();
      } else {
        console.log(`[trailspec migrate-plan] ${message}`);
      }
    },
    onProgress: verbose
      ? undefined
      : () => {
          actions++;
        },
    succeed(message) {
      closeStep('✔', '');
      console.log(message);
    },
    fail(message) {
      closeStep('✗', ` — ${message}`);
    },
  };
}
