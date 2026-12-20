import fs from 'node:fs';
import path from 'node:path';
import { guardPolicy } from '../core/guard.js';
import { t } from '../core/i18n.js';
import { readTrailspecConfig, writeTrailspecConfig } from '../core/template-installer.js';
import type { GuardConfig, TrailspecConfig } from '../core/types.js';

export type GuardAction = 'allow' | 'remove' | 'list';

export interface GuardCommandOptions {
  action: GuardAction;
  paths?: string[];
  cwd?: string;
}

export interface GuardCommandResult {
  repo: string;
  enabled: boolean;
  allow: string[];
  changed: string[];
}

/** Nearest directory (from `start` upwards) that holds a `.trailspec/config.yaml`. */
function findConfigDir(start: string): string | undefined {
  let current = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(current, '.trailspec', 'config.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** `trailspec guard allow|remove|list`: manages `guard.allow` in `.trailspec/config.yaml`. */
export function executeGuard(options: GuardCommandOptions): GuardCommandResult {
  const repo = findConfigDir(options.cwd ?? process.cwd());
  if (!repo) throw new Error(t('Sem .trailspec/config.yaml: rode `trailspec init` neste diretório.'));
  const config = readTrailspecConfig(repo) as TrailspecConfig;
  const policy = guardPolicy(config);
  const requested = (options.paths ?? []).map((p) => p.trim()).filter(Boolean);
  if (options.action !== 'list' && requested.length === 0) {
    throw new Error(t('Informe pelo menos um caminho (aceita curingas, ex: ../shared/**).'));
  }

  const changed: string[] = [];
  let allow = [...policy.allow];
  if (options.action === 'allow') {
    for (const entry of requested) {
      if (!allow.includes(entry)) {
        allow.push(entry);
        changed.push(entry);
      }
    }
  } else if (options.action === 'remove') {
    for (const entry of requested) {
      if (allow.includes(entry)) changed.push(entry);
    }
    allow = allow.filter((entry) => !requested.includes(entry));
  }

  if (options.action !== 'list' && changed.length > 0) {
    // `guard: false` stays untouched: the guard is off and the list would have no effect.
    if (config.guard !== false) {
      const guard: GuardConfig = { allow };
      if (allow.length > 0) config.guard = guard;
      else delete config.guard;
    }
    writeTrailspecConfig(repo, config);
  }
  return { repo, enabled: policy.enabled, allow, changed };
}
