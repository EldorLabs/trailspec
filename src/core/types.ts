/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
export type PlaneRole = 'control-plane' | 'execution-plane';

/**
 * Id of an agent driver (see core/agent-drivers.ts). The built-in ones are `agent` (Antigravity /
 * Gemini CLI), `claude` and `opencode`; forks add their own.
 */
export type SkillTarget = string;

export type ExecEffort = 'mechanical' | 'standard' | 'needs-judgment';

export type ModelTier = 'fast' | 'reasoning';

export type AdapterName =
  | 'gemini'
  | 'agy'
  | 'claude'
  | 'opencode'
  | 'ide-manual'
  | `custom:${string}`;

/** A CLI the user registered through the "Outros" option of `trailspec init`. */
export interface CustomTool {
  /** Slug used as adapter name: `custom:<id>`. */
  id: string;
  label: string;
  /** Built-in pattern this CLI follows (forks), when it was created from a preset. */
  based_on?: 'opencode' | 'gemini';
  /** Executable name (looked up on PATH). */
  command: string;
  /** Arguments for non-interactive runs. The prompt is sent through stdin. */
  args: string[];
  /** Flag that selects the model (e.g. `--model`); omit when the CLI has none. */
  model_flag?: string;
  /** Where skills are installed, relative to the repo (e.g. `.cursor/skills`). */
  skills_dir: string;
  /** Instruction file that receives the Trailspec block (e.g. `AGENTS.md`). */
  instruction_file: string;
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
}

export interface ContextSlice {
  summary: string;
  architectural_constraints: string[];
  acceptance_criteria?: AcceptanceCriterion[];
  out_of_scope?: string[];
}

export interface PhaseSpec {
  id: string;
  name: string;
  agent_role: string;
  exec_effort?: ExecEffort;
  file_affinity_group: string;
  depends_on?: string[];
  parallel_group?: string;
  /** Multi-repo handoffs: name of the `targets` entry this phase runs in. */
  repo?: string;
  /** Strict mode: the only files that may change. Workspace mode: expected focus (may be empty). */
  allowed_files: string[];
  read_only_files?: string[];
  instructions: string;
  acceptance_commands: string[];
}

export interface QualityGatesSpec {
  code_review: boolean;
  secops_check_command?: string;
  max_retries: number;
}

export interface DocumentationSpec {
  update_files: string[];
  sync_back_to_plan: boolean;
}

/**
 * How a phase's changes are checked. `workspace` (default): the agent may change anything inside
 * the target repository, except `read_only_files`; `allowed_files` is only the expected focus.
 * `files`: strict, only `allowed_files` may change (File-Affinity for parallel phases).
 */
export type ScopeMode = 'workspace' | 'files';

/** One code repository of a multi-repo story (1:N). Branches default to the handoff's. */
export interface TargetSpec {
  name: string;
  path: string;
  base_branch?: string;
  feature_branch?: string;
}

export interface HandoffContract {
  version: string;
  scope?: ScopeMode;
  story_id: string;
  /** Single-repo handoffs. With `targets`, it is the path of the first target (kept for compatibility). */
  target_repo: string;
  /** Multi-repo handoffs: the code repositories this story changes. */
  targets?: TargetSpec[];
  /** Set on a per-repo slice of a multi-repo handoff (see core/targets.ts). */
  target_name?: string;
  base_branch: string;
  feature_branch: string;
  context_slice: ContextSlice;
  phases: PhaseSpec[];
  quality_gates: QualityGatesSpec;
  documentation: DocumentationSpec;
}

export interface CurrentTaskProjection {
  version: string;
  story_id: string;
  feature_branch: string;
  scope?: ScopeMode;
  context_slice: ContextSlice;
  phase: {
    id: string;
    name: string;
    agent_role: string;
    exec_effort: ExecEffort;
    file_affinity_group: string;
    allowed_files: string[];
    read_only_files: string[];
    instructions: string;
    acceptance_commands: string[];
  };
  quality_gates: QualityGatesSpec;
}

export interface CommandEvidence {
  command: string;
  exit_code: number;
  status: 'PASS' | 'FAIL';
}

export interface ScopeCheckEvidence {
  passed: boolean;
  changed_files: string[];
  violations: string[];
}

export interface PhaseLedgerState {
  id: string;
  name: string;
  agent_role: string;
  exec_effort: ExecEffort;
  model_tier: ModelTier;
  status: 'pending' | 'in_progress' | 'passed' | 'failed' | 'halted';
  retries_used: number;
  last_error_signature: string | null;
  consecutive_same_error_count: number;
  scope_check: ScopeCheckEvidence | null;
  acceptance_results: CommandEvidence[];
  secops_result: CommandEvidence | null;
  files_changed: string[];
}

export interface ExecutionLedger {
  version: string;
  story_id: string;
  story_path: string;
  target_repo: string;
  /** Multi-repo stories: the `targets` entry this ledger belongs to. */
  target_name?: string;
  base_branch: string;
  feature_branch: string;
  status: 'running' | 'completed' | 'failed' | 'escalated';
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  halt_reason: string | null;
  phases: PhaseLedgerState[];
  code_review: 'PENDING' | 'APPROVED' | 'CHANGES_REQUESTED' | 'SKIPPED';
  documentation_updated: string[];
  result_yaml_written: boolean;
  architecture_map_updated: boolean;
}

export interface AdapterModelConfig {
  mechanical?: string;
  standard?: string;
  'needs-judgment'?: string;
  /** @deprecated legacy key; prefer "needs-judgment" */
  needs_judgment?: string;
}

/** A Trailspec role handed to an agent the user already has (see core/roles.ts). */
export interface RoleRoute {
  /** Name of the agent, skill or command as the user's tool knows it. */
  agent: string;
  kind?: 'subagent' | 'skill' | 'command' | 'other';
}

export interface GuardConfig {
  allow?: string[];
}

export interface TrailspecConfig {
  version: string;
  role: PlaneRole;
  plan_repo?: string;
  code_repo?: string;
  /** Control Plane driving several code repositories (1:N); `code_repo` is also read. */
  code_repos?: string[];
  default_adapter?: AdapterName;
  /** Language of generated docs (spec headings/file names, skills). Missing = pt-BR (legacy projects). */
  content_language?: 'pt-BR' | 'en';
  /**
   * `false` turns off the PreToolUse boundary guard; an object keeps it on and lists extra paths
   * (globs allowed, relative to the repository) the agent may change besides the repository itself.
   */
  guard?: boolean | GuardConfig;
  /** Roles (scout, surveyor, trailblazer, sentinel, warden, chronicler) routed to the user's own agents. */
  roles?: Record<string, RoleRoute>;
  /** Tools chosen at init; only their skills/instruction files are generated. */
  targets?: SkillTarget[];
  /** CLIs outside the built-in set, registered at init. */
  custom_tools?: CustomTool[];
  adapters?: Partial<Record<AdapterName, { models?: AdapterModelConfig }>>;
}

export interface ResultContract {
  version: string;
  story_id: string;
  feature_branch: string;
  status: 'completed' | 'partial' | 'blocked';
  completed_at: string;
  summary: string;
  phases_completed: Array<{
    id: string;
    file_affinity_group: string;
    exec_effort: ExecEffort;
    retries_used: number;
    files_changed: string[];
  }>;
  verification: {
    code_review: 'APPROVED' | 'CHANGES_REQUESTED' | 'SKIPPED';
    secops_check: 'PASS' | 'FAIL' | 'SKIPPED';
    acceptance_commands: Array<{
      command: string;
      status: 'PASS' | 'FAIL';
    }>;
  };
  documentation_updated: string[];
  control_plane_sync: {
    architecture_map_updated: boolean;
    architecture_map_notes: string;
  };
}
