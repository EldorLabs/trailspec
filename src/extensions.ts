/**
 * Public API for forks and company extensions: `import { defineExtension } from '@eldorlabs-oss/trailspec/extensions'`.
 * Only what is exported here is covered by `EXTENSION_API_VERSION`.
 */
export * from './core/contracts.js';
export { ATTRIBUTION } from './core/attribution.js';
export { registerExtension, resetExtensions } from './core/extension-registry.js';
export { loadExtensions, extensionsFolder } from './core/extension-loader.js';
export { registerAgentDriver, driverFromYaml, BUILTIN_DRIVERS } from './core/agent-drivers.js';
export { fileEventStore, eventsFile } from './core/events.js';
export { DEFAULT_THEME, defaultDashboardRenderer, currentTheme } from './core/monitor-render.js';
export { defaultFlowProvider, buildStoryFlow } from './core/monitor.js';
export { defaultLaunchPlan } from './commands/launch.js';
export { buildProgram } from './cli.js';
