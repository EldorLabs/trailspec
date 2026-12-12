import assert from 'node:assert/strict';
import test from 'node:test';
import { describeGateFailure } from '../src/core/circuit-breaker.js';

test('a gate command that fails silently names the command and its exit code', () => {
  const text = describeGateFailure({ command: 'git grep -q "x" -- lib', exitCode: 1, stdout: '', stderr: '' });
  assert.match(text, /código 1/);
  assert.match(text, /git grep -q "x" -- lib/);
  assert.match(text, /ENCONTRA/);
});

test('a gate command with output keeps the relevant lines', () => {
  const text = describeGateFailure({ command: 'npm test', exitCode: 1, stdout: 'ok\n', stderr: 'boom\n' });
  assert.match(text, /boom/);
  assert.doesNotMatch(text, /sem imprimir nada/);
});
