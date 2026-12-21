/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
/**
 * Extension contracts: the interfaces a fork (or a company's own package) implements to adapt Trailspec
 * without editing its code. Each one is a seam with a built-in default; registering an implementation
 * replaces (single seams) or adds to (list seams) that default. See docs/FORKS.md.
 *
 * Stability: `EXTENSION_API_VERSION` changes only when one of these interfaces breaks. Everything not
 * exported from `@eldorlabs-oss/trailspec/extensions` is internal.
 */
import type { LaunchOptions, LaunchPlan } from '../commands/launch.js';
import type { AgentDriver } from './agent-drivers.js';
import type { TrailspecEvent } from './events.js';
import type { GuardDecision, GuardInput } from './guard.js';
import type { StoryFlow, NodeState } from './monitor.js';
import type { DashboardOptions, Rendered } from './monitor-render.js';
import type { HandoffContract, PhaseSpec } from './types.js';

export const EXTENSION_API_VERSION = 1;

export type { AgentDriver, DashboardOptions, GuardDecision, GuardInput, HandoffContract, LaunchOptions, LaunchPlan, NodeState, PhaseSpec, Rendered, StoryFlow, TrailspecEvent };

/** Where story events live. Default: `<plan>/.trailspec/events.jsonl`. Swap it to read/write another system. */
export interface EventStore {
  append(planRepo: string, event: TrailspecEvent): void;
  /** Oldest first. `story` filters by folder name (`001-cupom`). */
  read(planRepo: string, story?: string): TrailspecEvent[];
}

/** What the dashboard shows. Default: built from the story files and the event store. */
export interface FlowProvider {
  /** Stories in progress (or just `only`, a folder name, even if finished). */
  flows(planRepo: string, only?: string): StoryFlow[];
}

/** Draws the dashboard. Default: the Trailspec outline flow. Return the lines and the clickable areas. */
export interface DashboardRenderer {
  dashboard(flow: StoryFlow, options: DashboardOptions): Rendered;
  overview(flows: StoryFlow[], options: { width: number; level: 0 | 1 | 2; focus?: string | undefined; footer?: string | undefined }): Rendered;
}

type RGB = [number, number, number];
export interface BorderSet {
  tl: string;
  tr: string;
  bl: string;
  br: string;
  h: string;
  v: string;
}

/** Look of the dashboard, as data. Registering a partial theme merges over the default. */
export interface DashboardTheme {
  /** Word shown in the header next to the mark. */
  brandName: string;
  /** Mark drawn before the brand name, e.g. `●──●──◆`. Plain text; it is painted with the brand colors. */
  mark: string;
  brand: { deep: RGB; mid: RGB; light: RGB };
  muted: RGB;
  line: RGB;
  states: Record<NodeState, { color: RGB; glyph: string; border: BorderSet }>;
  /** Border of a block under the mouse / keyboard focus. */
  focusBorder: BorderSet;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export interface GuardRuleContext {
  plane: 'control-plane' | 'execution-plane';
  /** The repository the agent is working in. */
  repo: string;
  /** The planning repository (the same as `repo` in the Control Plane). */
  planRepo: string;
}

/**
 * An extra rule of the boundary guard, consulted after the built-in ones. Return a decision to block
 * (`{ allow: false, reason }`), or `undefined` to have no opinion. A rule that throws is ignored (guards fail open).
 */
export interface GuardRule {
  name: string;
  check(input: GuardInput, ctx: GuardRuleContext): GuardDecision | undefined;
}

export interface ContextProviderInput {
  planRepo: string;
  cwd: string;
  prompt: string;
  /** True when Trailspec is sending its full block this turn (the cheap moment to add long text). */
  full: boolean;
  lang: 'pt-BR' | 'en';
}

/** Adds text to the context injected before each prompt. Return `undefined` or an empty string for nothing. */
export interface ContextProvider {
  name: string;
  provide(input: ContextProviderInput): string | undefined;
}

export interface GateCheckInput {
  /** The repository the phase runs in. */
  repo: string;
  phase: PhaseSpec;
  handoff: HandoffContract;
}
export interface GateCheckResult {
  passed: boolean;
  /** What went wrong (the last lines are what the agent sees and what the circuit breaker compares). */
  output?: string;
}

/** An extra quality gate of `phase check`, run after the acceptance and security commands pass. */
export interface GateCheck {
  name: string;
  run(input: GateCheckInput): GateCheckResult | Promise<GateCheckResult>;
}

/**
 * Decides how `run`, `bootstrap`, `refine` open the agent. Return a plan to use it, or `undefined` to
 * let Trailspec build the default one. `plan.env` is added to the environment of the spawned CLI.
 */
export interface LaunchPlanner {
  name: string;
  plan(options: LaunchOptions): LaunchPlan | undefined;
}

/**
 * Provides the text of skills, slash commands and the ADR template. `relativePath` is relative to the
 * package's `templates/` folder (`skills/pt-BR/scout.md`, `commands/en/trailspec-run.md`,
 * `adr-template.en.md`). Return the whole file, or `undefined` to use the next source / the built-in one.
 */
export interface TemplateSource {
  name: string;
  read(relativePath: string): string | undefined;
}

/** What an extension receives to register its implementations. */
export interface ExtensionApi {
  registerAgentDriver(driver: AgentDriver): void;
  setEventStore(store: EventStore): void;
  setFlowProvider(provider: FlowProvider): void;
  setDashboardRenderer(renderer: DashboardRenderer): void;
  setTheme(theme: DeepPartial<DashboardTheme>): void;
  addGuardRule(rule: GuardRule): void;
  addContextProvider(provider: ContextProvider): void;
  addGateCheck(check: GateCheck): void;
  setLaunchPlanner(planner: LaunchPlanner): void;
  addTemplateSource(source: TemplateSource): void;
}

/** A module's default export (or `register` export) for `~/.trailspec/extensions/*.mjs`. */
export interface TrailspecExtension {
  name: string;
  /** The `EXTENSION_API_VERSION` it was written for. */
  apiVersion: number;
  register(api: ExtensionApi): void;
}

/** Identity helper so extensions get type checking: `export default defineExtension({ ... })`. */
export function defineExtension(extension: TrailspecExtension): TrailspecExtension {
  return extension;
}
