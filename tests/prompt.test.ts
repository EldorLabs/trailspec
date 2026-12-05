import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  PROMPT_CANCEL,
  multiselectPrompt,
  selectPrompt,
  type PromptIO,
} from '../src/core/prompt.js';

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const UP = `${ESC}[A`;

function makeIO(columns: number): { io: PromptIO; frames: () => string; press: (key: string) => Promise<void> } {
  const input = new PassThrough();
  const output = new PassThrough() as PassThrough & { columns?: number };
  output.columns = columns;
  let captured = '';
  output.on('data', (chunk) => (captured += String(chunk)));
  return {
    io: { input, output },
    frames: () => captured,
    press: async (key) => {
      input.write(key);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/** Visible text of every rendered row (ANSI stripped). */
function renderedRows(raw: string): string[] {
  const noAnsi = raw.split(ESC).map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;?]*[A-Za-z]/, ''))).join('');
  return noAnsi.split(/\r?\n/).filter(Boolean);
}

describe('seletor sem TTY (streams injetados)', () => {
  const options = [
    { value: 'a', label: 'Primeira opção com um texto bem comprido para forçar a quebra de linha no terminal estreito', hint: 'dica longa '.repeat(8) },
    { value: 'b', label: 'Segunda' },
    { value: 'c', label: 'Terceira' },
  ];

  it('navega e escolhe; nenhuma linha passa da largura (sem quebra que desalinhe o redesenho)', async () => {
    const { io, frames, press } = makeIO(40);
    const promise = selectPrompt({ io, message: 'Modo de setup', options });
    await press(DOWN);
    await press(DOWN);
    await press(UP);
    await press('\r');
    assert.equal(await promise, 'b');
    for (const row of renderedRows(frames())) {
      assert.ok([...row].length <= 40, `linha maior que o terminal: ${row.length} > 40`);
    }
  });

  it('cada redesenho volta exatamente o número de linhas desenhadas e limpa abaixo', async () => {
    const { io, frames, press } = makeIO(40);
    const promise = selectPrompt({ io, message: 'Modo', options });
    await press(DOWN);
    await press('\r');
    await promise;
    const raw = frames();
    const rewinds = raw
      .split(`${ESC}[`)
      .slice(1)
      .filter((part) => /^[0-9]+A/.test(part))
      .map((part) => Number(part.slice(0, part.indexOf('A'))));
    // 1 title + 3 options = 4 rows per frame
    assert.ok(rewinds.length >= 2);
    assert.ok(rewinds.every((n) => n === 4), `esperado voltar 4 linhas, voltou ${rewinds.join(',')}`);
    assert.ok(raw.includes(`${ESC}[0J`), 'limpa do cursor para baixo');
  });

  it('multiselect: espaço marca, nada vem marcado por padrão, exige ao menos uma e cancela com Esc', async () => {
    const first = makeIO(60);
    const promise = multiselectPrompt({ io: first.io, message: 'Ferramentas', options, required: true });
    await first.press('\r'); // nada marcado: recusa
    assert.ok(first.frames().includes('Marque ao menos uma opção'));
    await first.press(DOWN);
    await first.press(' ');
    await first.press('\r');
    assert.deepEqual(await promise, ['b']);

    const second = makeIO(60);
    const cancelled = multiselectPrompt({ io: second.io, message: 'Ferramentas', options });
    await second.press(ESC);
    assert.equal(await cancelled, PROMPT_CANCEL);
  });
});
