import path from 'node:path';
import { codeRepoPaths } from '../core/code-repos.js';
import { t } from '../core/i18n.js';
import { ROUTABLE_ROLES, detectWorkspaceAgents, isRoutableRole, rolePlanes, type DetectedAgent, type RoutableRole } from '../core/roles.js';
import { DEFAULT_TARGETS, installCustomTools, installSkillsForRole, readTrailspecConfig, writeTrailspecConfig } from '../core/template-installer.js';
import type { RoleRoute, SkillTarget, TrailspecConfig } from '../core/types.js';

export type RolesAction = 'list' | 'detect' | 'use' | 'reset';

export interface RolesOptions {
  action: RolesAction;
  role?: string;
  agent?: string;
  kind?: RoleRoute['kind'];
  cwd?: string;
}

export interface RolesResult {
  repo: string;
  /** Repositories whose config and skills were changed (use/reset). */
  applied: string[];
  routes: Record<string, RoleRoute>;
  detected: DetectedAgent[];
  /** `use`: the agent was not found among the workspace's agents (it may still be a plain command). */
  unknownAgent: boolean;
}

function nearestRepo(start: string): string | undefined {
  let current = path.resolve(start);
  for (;;) {
    if (readTrailspecConfig(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The repositories a role lives in, starting from the one the command runs in (plan or code, linked ones included). */
function reposForRole(repo: string, config: TrailspecConfig, role: RoutableRole): string[] {
  const planes = rolePlanes(role);
  const out: string[] = [];
  const consider = (dir: string): void => {
    const cfg = readTrailspecConfig(dir);
    if (cfg && planes.includes(cfg.role) && !out.includes(dir)) out.push(dir);
  };
  consider(repo);
  if (config.role === 'control-plane') for (const code of codeRepoPaths(repo, config)) consider(code);
  else if (config.plan_repo) consider(path.resolve(repo, config.plan_repo));
  return out;
}

function reinstallSkills(repo: string): void {
  const config = readTrailspecConfig(repo);
  if (!config) return;
  const targets: SkillTarget[] = config.targets ?? DEFAULT_TARGETS;
  installSkillsForRole(repo, config.role, targets);
  if (config.custom_tools?.length) installCustomTools(repo, config.role, config.custom_tools);
}

/** `trailspec roles list|detect|use|reset`: route Trailspec roles to agents the user already has. */
export function executeRoles(options: RolesOptions): RolesResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const repo = nearestRepo(cwd);
  if (!repo) throw new Error(t('Sem .trailspec/config.yaml: rode `trailspec init` neste diretório.'));
  const config = readTrailspecConfig(repo) as TrailspecConfig;
  const detected = detectWorkspaceAgents(repo);
  const result: RolesResult = { repo, applied: [], routes: { ...(config.roles ?? {}) }, detected, unknownAgent: false };
  if (options.action === 'list' || options.action === 'detect') return result;

  const role = options.role ?? '';
  if (!isRoutableRole(role)) {
    throw new Error(t('Papel inválido: "{role}". Papéis: {roles}.', { role, roles: ROUTABLE_ROLES.join(', ') }));
  }
  if (options.action === 'use') {
    const agent = (options.agent ?? '').trim();
    if (!agent) throw new Error(t('Informe o agente que assume o papel (ex: trailspec roles use scout meu-refinador).'));
    const known = detected.find((d) => d.name === agent);
    result.unknownAgent = !known;
    const route: RoleRoute = { agent, kind: options.kind ?? known?.kind ?? 'other' };
    for (const dir of reposForRole(repo, config, role)) {
      const cfg = readTrailspecConfig(dir) as TrailspecConfig;
      writeTrailspecConfig(dir, { ...cfg, roles: { ...(cfg.roles ?? {}), [role]: route } });
      reinstallSkills(dir);
      result.applied.push(dir);
    }
    result.routes[role] = route;
  } else {
    for (const dir of reposForRole(repo, config, role)) {
      const cfg = readTrailspecConfig(dir) as TrailspecConfig;
      if (!cfg.roles?.[role]) continue;
      const next: TrailspecConfig = { ...cfg };
      const roles = { ...(cfg.roles ?? {}) };
      delete roles[role];
      if (Object.keys(roles).length > 0) next.roles = roles;
      else delete next.roles;
      writeTrailspecConfig(dir, next);
      reinstallSkills(dir);
      result.applied.push(dir);
    }
    delete result.routes[role];
  }
  return result;
}
