/**
 * Agent Runner module (alias / facade for agent-adapter).
 * Provides CLI invocation via child_process spawn (with Windows shell: true support)
 * and Antigravity IDE handoff when CLI binaries are not installed.
 */
export * from './agent-adapter.js';
export {
  CliAgentExecutor as AgentRunner,
  CliAgentExecutor as CliAgentRunner,
} from './agent-adapter.js';
