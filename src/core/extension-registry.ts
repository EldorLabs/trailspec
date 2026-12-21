/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
import type {
  ContextProvider,
  DashboardRenderer,
  DashboardTheme,
  DeepPartial,
  EventStore,
  ExtensionApi,
  FlowProvider,
  GateCheck,
  GuardRule,
  LaunchPlanner,
  TemplateSource,
  TrailspecExtension,
} from './contracts.js';
import { EXTENSION_API_VERSION } from './contracts.js';
import { registerAgentDriver } from './agent-drivers.js';

/**
 * What is registered right now. Built-in implementations live in the module that owns each seam and
 * are used when the field here is empty; the code that needs a seam calls the getter and falls back.
 */
interface State {
  eventStore?: EventStore;
  flowProvider?: FlowProvider;
  dashboardRenderer?: DashboardRenderer;
  theme: DeepPartial<DashboardTheme>;
  guardRules: GuardRule[];
  contextProviders: ContextProvider[];
  gateChecks: GateCheck[];
  launchPlanner?: LaunchPlanner;
  templateSources: TemplateSource[];
}

function empty(): State {
  return { theme: {}, guardRules: [], contextProviders: [], gateChecks: [], templateSources: [] };
}

let state: State = empty();

export interface LoadedExtension {
  name: string;
  source: string;
  /** Seams it touched, e.g. `event-store`, `guard-rule:no-prod`. */
  provides: string[];
}
const loaded: LoadedExtension[] = [];

export const registry = {
  eventStore: (): EventStore | undefined => state.eventStore,
  flowProvider: (): FlowProvider | undefined => state.flowProvider,
  dashboardRenderer: (): DashboardRenderer | undefined => state.dashboardRenderer,
  theme: (): DeepPartial<DashboardTheme> => state.theme,
  guardRules: (): readonly GuardRule[] => state.guardRules,
  contextProviders: (): readonly ContextProvider[] => state.contextProviders,
  gateChecks: (): readonly GateCheck[] => state.gateChecks,
  launchPlanner: (): LaunchPlanner | undefined => state.launchPlanner,
  templateSources: (): readonly TemplateSource[] => state.templateSources,
  extensions: (): readonly LoadedExtension[] => loaded,
};

function mergeTheme(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] =
      value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object' && !Array.isArray(current)
        ? mergeTheme(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

/** Registers one extension. Throws when it targets another API version, so a mismatch is loud, not silent. */
export function registerExtension(extension: TrailspecExtension, source = 'code'): LoadedExtension {
  if (extension.apiVersion !== EXTENSION_API_VERSION) {
    throw new Error(`extension "${extension.name}" was written for API v${extension.apiVersion}; this Trailspec provides v${EXTENSION_API_VERSION}`);
  }
  const record: LoadedExtension = { name: extension.name, source, provides: [] };
  const api: ExtensionApi = {
    registerAgentDriver: (driver) => {
      registerAgentDriver(driver);
      record.provides.push(`agent-driver:${driver.id}`);
    },
    setEventStore: (store) => {
      state.eventStore = store;
      record.provides.push('event-store');
    },
    setFlowProvider: (provider) => {
      state.flowProvider = provider;
      record.provides.push('flow-provider');
    },
    setDashboardRenderer: (renderer) => {
      state.dashboardRenderer = renderer;
      record.provides.push('dashboard-renderer');
    },
    setTheme: (theme) => {
      state.theme = mergeTheme(state.theme as Record<string, unknown>, theme as Record<string, unknown>) as DeepPartial<DashboardTheme>;
      record.provides.push('theme');
    },
    addGuardRule: (rule) => {
      state.guardRules = [...state.guardRules, rule];
      record.provides.push(`guard-rule:${rule.name}`);
    },
    addContextProvider: (provider) => {
      state.contextProviders = [...state.contextProviders, provider];
      record.provides.push(`context-provider:${provider.name}`);
    },
    addGateCheck: (check) => {
      state.gateChecks = [...state.gateChecks, check];
      record.provides.push(`gate-check:${check.name}`);
    },
    setLaunchPlanner: (planner) => {
      state.launchPlanner = planner;
      record.provides.push(`launch-planner:${planner.name}`);
    },
    addTemplateSource: (source2) => {
      // The last registered source is asked first.
      state.templateSources = [source2, ...state.templateSources];
      record.provides.push(`template-source:${source2.name}`);
    },
  };
  extension.register(api);
  loaded.push(record);
  return record;
}

/** Forgets every registered extension (tests, and forks that rebuild their setup). Agent drivers stay. */
export function resetExtensions(): void {
  state = empty();
  loaded.length = 0;
}
