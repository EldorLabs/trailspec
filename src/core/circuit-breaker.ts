import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandEvidence, PhaseLedgerState } from './types.js';
import { t } from './i18n.js';

export interface ShellCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CircuitBreakerEvaluation {
  action: 'retry' | 'abort_stall' | 'abort_max_retries';
  signature: string;
  consecutiveSameErrorCount: number;
  reason: string;
}

export function runShellCommand(command: string, cwd: string): Promise<ShellCommandResult> {
  return new Promise<ShellCommandResult>((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      reject(err);
    });
    child.on('close', (code) => {
      resolve({
        command,
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

export function extractLastRelevantLines(
  stdout: string,
  stderr: string,
  maxLines = 40
): string {
  const combined = [stderr.trim(), stdout.trim()].filter((s) => s.length > 0).join('\n');
  if (!combined) {
    return '(sem saída de erro capturada)';
  }
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines);
  return tail.join('\n');
}

export function computeErrorSignature(compactedError: string): string {
  const normalized = compactedError
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function writeLastErrorLog(
  repoDir: string,
  failedCommand: string,
  compactedError: string
): string {
  const logPath = path.join(repoDir, '.trailspec', 'last-error.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const content = [
    `[trailspec] Failed command: ${failedCommand}`,
    `[trailspec] Timestamp: ${new Date().toISOString()}`,
    '--- LAST 40 RELEVANT LINES ---',
    compactedError,
    '',
  ].join('\n');
  fs.writeFileSync(logPath, content, 'utf8');
  return logPath;
}

export function evaluateCircuitBreakerFailure(
  phaseState: PhaseLedgerState,
  compactedError: string,
  maxRetries: number
): CircuitBreakerEvaluation {
  const signature = computeErrorSignature(compactedError);
  const consecutiveSameErrorCount =
    phaseState.last_error_signature === signature
      ? phaseState.consecutive_same_error_count + 1
      : 1;

  if (consecutiveSameErrorCount >= 2) {
    return {
      action: 'abort_stall',
      signature,
      consecutiveSameErrorCount,
      reason:
        t('Travamento detectado no Circuit Breaker: o mesmo erro exato repetiu por 2 vezes consecutivas. Intervenção humana necessária.'),
    };
  }

  if (phaseState.retries_used >= maxRetries) {
    return {
      action: 'abort_max_retries',
      signature,
      consecutiveSameErrorCount,
      reason: t(`Limite máximo de tentativas ({maxRetries}) atingido no Circuit Breaker. Intervenção humana necessária.`, { maxRetries: maxRetries }),
    };
  }

  return {
    action: 'retry',
    signature,
    consecutiveSameErrorCount,
    reason: `Acionando sentinel (tentativa ${phaseState.retries_used + 1}/${maxRetries}).`,
  };
}

export async function runQualityGateCommands(
  acceptanceCommands: string[],
  secopsCheckCommand: string | undefined,
  cwd: string
): Promise<{
  passed: boolean;
  acceptanceResults: CommandEvidence[];
  secopsResult: CommandEvidence | null;
  failedCommand: string | null;
  compactedError: string | null;
}> {
  const acceptanceResults: CommandEvidence[] = [];

  for (const cmd of acceptanceCommands) {
    const res = await runShellCommand(cmd, cwd);
    const status = res.exitCode === 0 ? 'PASS' : 'FAIL';
    acceptanceResults.push({
      command: cmd,
      exit_code: res.exitCode,
      status,
    });
    if (res.exitCode !== 0) {
      return {
        passed: false,
        acceptanceResults,
        secopsResult: null,
        failedCommand: cmd,
        compactedError: extractLastRelevantLines(res.stdout, res.stderr, 40),
      };
    }
  }

  if (secopsCheckCommand) {
    const res = await runShellCommand(secopsCheckCommand, cwd);
    const secopsResult: CommandEvidence = {
      command: secopsCheckCommand,
      exit_code: res.exitCode,
      status: res.exitCode === 0 ? 'PASS' : 'FAIL',
    };
    if (res.exitCode !== 0) {
      return {
        passed: false,
        acceptanceResults,
        secopsResult,
        failedCommand: secopsCheckCommand,
        compactedError: extractLastRelevantLines(res.stdout, res.stderr, 40),
      };
    }
    return {
      passed: true,
      acceptanceResults,
      secopsResult,
      failedCommand: null,
      compactedError: null,
    };
  }

  return {
    passed: true,
    acceptanceResults,
    secopsResult: null,
    failedCommand: null,
    compactedError: null,
  };
}
