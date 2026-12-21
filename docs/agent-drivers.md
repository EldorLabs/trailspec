# Agent drivers: plugging another CLI into Trailspec

Everything Trailspec knows about an agent CLI (Claude Code, Antigravity/Gemini, OpenCode, or your
company's own) lives in one `AgentDriver` (`src/core/agent-drivers.ts`). `init`, `update`, `doctor`,
`roles` and `trailspec hook` iterate the drivers; no other module may branch on a specific agent.
If something only works for Claude Code, that is a bug in the driver layer: fix it there.

## What a driver declares

| Field | Meaning |
|---|---|
| `id`, `label`, `hint`, `order` | Target id in `.trailspec/config.yaml` (`targets`) and the init menu entry |
| `binaries` | Executables whose presence means the CLI is installed |
| `skills.dir`, `skills.layout` | Where skills go; `folder` = `<dir>/<name>/SKILL.md`, `flat` = `<dir>/<name>.md` |
| `commandsDir` | Slash commands / workflows (`/trailspec-run`) |
| `instructionFiles` | Files that receive the Trailspec instruction block |
| `homeDirs` | The CLI's own folders under `~` that the guards leave editable |
| `discovery` | Where the user's own agents and skills live (for `roles detect`) |
| `ownedFiles` | Files the hooks write (so `update` reports changes) |
| `launch` | How `trailspec run\|bootstrap\|refine` open the CLI's own interactive session with the first prompt typed (`command`, `args`, `promptFlag`, `modelFlag`, `slashCommands`) |
| `adapters`, `executor` | Headless executors still used by `migrate-plan` (the only command that calls a model for you) |
| `hooks` | Guard and context wiring (optional, needs code; a YAML driver gets them with `extends`) |

## Option 1: YAML only (no hooks)

Put `acme.yaml` in `<repo>/.trailspec/agents/` or in `~/.trailspec/agents/` (`$TRAILSPEC_HOME/agents/`):

```yaml
id: acme
label: Acme CLI
binaries: [acme]
skills: { dir: .acme/skills, layout: folder }   # folder | flat (default flat)
commands_dir: .acme/commands                    # default <root>/commands
instruction_files: [AGENTS.md]                  # default
home_dirs: [.acme]                              # default: first segment of skills.dir
discovery: { agents: [.acme/agents], skills: [.acme/skills] }
launch: { command: acme, args: [], prompt_flag: -i, model_flag: --model, slash_commands: true }
```

With `launch`, `trailspec run <story>` opens `acme -i="/trailspec-run <story>"` in the code repository (and `bootstrap`/`refine` in the plan). Without a launch, the CLI still gets skills and commands; set `slash_commands: false` when it does not expand `/commands` typed as the first prompt (a plain sentence pointing to the command file is sent instead).

A fork of a built-in CLI can start from it: `extends: opencode` inherits the folders, launch and **hooks** (guard and context) and you write only what differs (see section 10.1 of the [user guide](USER-GUIDE.md)). Only built-in or already registered drivers can be extended; the base keeps its own headless `adapters`.

Then `trailspec init --targets acme` installs skills, commands and the instruction block, and
`doctor`/`update` keep them current. Repository drivers win over user ones, user ones over built-ins.

## Option 2: with hooks (guard, context injection)

Each CLI has its own hook protocol, so hooks are code. From your fork's entry point:

```ts
registerAgentDriver({
  ...driverFromYaml(yamlDoc),
  hooks: {
    flag: 'acme',                                   // `trailspec hook <event> --agent acme`
    ensure: (repoDir, { guardOnly }) => ({ '.acme/hooks.json': writeHooks(repoDir, guardOnly) }),
    inspect: (ctx) => [{ level: 'ok', message: '…', fixable: false }],
    normalizeInput: (event, raw) => toClaudeShape(event, raw), // the guard reads one shape
    denyOutput: (reason) => JSON.stringify({ decision: 'deny', reason }), // omit for stderr + exit 2
    prompt: { skipRepeatedPrompt: true },           // CLI calls the prompt hook on every model call
  },
});
```

`normalizeInput` must return the Claude-shaped payload (`tool_name`, `tool_input`, `cwd`,
`transcript_path`, `session_id`); the guard and the context builder are shared.

Beyond drivers, forks can adapt the dashboard, the guard, quality gates, injected context, event storage, how the agent is launched and the skill texts through extension contracts: see section 2.4 of [FORKS.md](FORKS.md).
