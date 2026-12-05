import readline from 'node:readline';
import { t } from './i18n.js';

/**
 * Minimal single/multi select that never leaves duplicated lines on screen.
 *
 * @clack re-renders by moving the cursor up by a *computed* wrapped-line count; when the
 * terminal width is misreported (Windows consoles, mintty, nested shells) the count is
 * wrong and old options stay visible. Here every rendered line is truncated to the real
 * width, so the number of lines drawn is exactly the number of lines we erase.
 */

export const PROMPT_CANCEL: unique symbol = Symbol('trailspec.prompt.cancel');
export type PromptCancel = typeof PROMPT_CANCEL;

export interface PromptOption<T extends string> {
  value: T;
  label: string;
  hint?: string | undefined;
}

const ESC = '\u001b[';
const dim = (s: string): string => `${ESC}2m${s}${ESC}22m`;
const cyan = (s: string): string => `${ESC}36m${s}${ESC}39m`;
const green = (s: string): string => `${ESC}32m${s}${ESC}39m`;

export function truncateLine(text: string, width: number): string {
  const max = Math.max(10, width);
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function terminalWidth(output: { columns?: number } = process.stdout): number {
  // 1 column of safety margin: writing in the last column makes some terminals wrap.
  return (output.columns ?? 80) - 1;
}

/** Streams used by the prompt; injectable so the rendering can be tested without a TTY. */
export interface PromptIO {
  input: NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => unknown };
  output: NodeJS.WritableStream & { columns?: number };
}

interface RunOptions<T extends string> {
  io?: PromptIO | undefined;
  message: string;
  options: PromptOption<T>[];
  multiple: boolean;
  initial: T[];
  required: boolean;
}

function run<T extends string>(opts: RunOptions<T>): Promise<T[] | PromptCancel> {
  const input = opts.io?.input ?? process.stdin;
  const output = opts.io?.output ?? process.stdout;
  let cursor = Math.max(
    0,
    opts.options.findIndex((o) => o.value === opts.initial[0])
  );
  const selected = new Set<T>(opts.initial);
  let drawn = 0;
  let error = '';

  const lines = (): string[] => {
    const width = terminalWidth(output);
    const out: string[] = [truncateLine(`◆ ${opts.message}`, width)];
    opts.options.forEach((option, index) => {
      const active = index === cursor;
      const mark = opts.multiple
        ? selected.has(option.value)
          ? '◼'
          : '◻'
        : active
          ? '●'
          : '○';
      const hint = active && option.hint ? ` (${option.hint})` : '';
      const text = truncateLine(`│ ${mark} ${option.label}${hint}`, width);
      out.push(active ? cyan(text) : selected.has(option.value) ? green(text) : dim(text));
    });
    if (error) out.push(truncateLine(`│ ${error}`, width));
    return out;
  };

  const paint = (): void => {
    if (drawn > 0) output.write(`${ESC}${drawn}A\r${ESC}0J`);
    const rows = lines();
    output.write(`${rows.join('\n')}\n`);
    drawn = rows.length;
  };

  return new Promise((resolve) => {
    const wasRaw = input.isRaw;
    readline.emitKeypressEvents(input);
    if (input.isTTY) input.setRawMode?.(true);
    input.resume();
    output.write(`${ESC}?25l`);

    const finish = (result: T[] | PromptCancel): void => {
      input.off('keypress', onKey);
      if (input.isTTY) input.setRawMode?.(Boolean(wasRaw));
      input.pause();
      // Collapse to a single summary line so history stays clean.
      if (drawn > 0) output.write(`${ESC}${drawn}A\r${ESC}0J`);
      const picked =
        result === PROMPT_CANCEL
          ? 'cancelado'
          : opts.options
              .filter((o) => result.includes(o.value))
              .map((o) => o.label)
              .join(', ');
      output.write(`${truncateLine(`◇ ${opts.message} ${dim(picked)}`, terminalWidth(output))}\n${ESC}?25h`);
      resolve(result);
    };

    const onKey = (_: string | undefined, key: readline.Key | undefined): void => {
      if (!key) return;
      if ((key.ctrl && key.name === 'c') || key.name === 'escape') return finish(PROMPT_CANCEL);
      if (key.name === 'up' || key.name === 'k') {
        cursor = (cursor - 1 + opts.options.length) % opts.options.length;
      } else if (key.name === 'down' || key.name === 'j') {
        cursor = (cursor + 1) % opts.options.length;
      } else if (key.name === 'space' && opts.multiple) {
        const value = opts.options[cursor]!.value;
        if (selected.has(value)) selected.delete(value);
        else selected.add(value);
        error = '';
      } else if (key.name === 'a' && opts.multiple) {
        if (selected.size === opts.options.length) selected.clear();
        else opts.options.forEach((o) => selected.add(o.value));
      } else if (key.name === 'return' || key.name === 'enter') {
        const value = opts.options[cursor]!.value;
        if (!opts.multiple) return finish([value]);
        if (opts.required && selected.size === 0) {
          error = t('Marque ao menos uma opção com a barra de espaço.');
        } else {
          return finish(opts.options.filter((o) => selected.has(o.value)).map((o) => o.value));
        }
      } else {
        return;
      }
      paint();
    };

    input.on('keypress', onKey);
    paint();
  });
}

export async function selectPrompt<T extends string>(config: {
  io?: PromptIO | undefined;
  message: string;
  options: PromptOption<T>[];
  initialValue?: T | undefined;
}): Promise<T | PromptCancel> {
  const result = await run<T>({
    io: config.io,
    message: config.message,
    options: config.options,
    multiple: false,
    initial: config.initialValue ? [config.initialValue] : [],
    required: true,
  });
  return result === PROMPT_CANCEL ? PROMPT_CANCEL : result[0]!;
}

export async function multiselectPrompt<T extends string>(config: {
  io?: PromptIO | undefined;
  message: string;
  options: PromptOption<T>[];
  initialValues?: T[];
  required?: boolean;
}): Promise<T[] | PromptCancel> {
  return run<T>({
    io: config.io,
    message: config.message,
    options: config.options,
    multiple: true,
    initial: config.initialValues ?? [],
    required: config.required ?? false,
  });
}
