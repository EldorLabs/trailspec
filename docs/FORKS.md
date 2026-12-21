# Guide for forks and customizations

This guide is for anyone who wants to **adapt Trailspec**: use it with another agent CLI (your company's own,
for example), swap the default agents for yours, change texts, or keep a fork of your own. It explains what you
can change without touching the core, what to do when you must, how to stay up to date, and what the license asks
of you.

Portuguese version: [FORKS.pt-BR.md](FORKS.pt-BR.md). Driver reference: [agent-drivers.md](agent-drivers.md).

---

## 1. Before forking: you may not need to

Trailspec is designed so most customization **does not need a fork**. Try in this order:

| You want to… | Use… | Fork needed? |
|---|---|---|
| Use another agent CLI (skills, commands, instructions) | A YAML driver: `.trailspec/agents/<id>.yaml` | No |
| Guard and context injection in your CLI | `registerAgentDriver({ ...hooks })` | Only an entry point of yours |
| Hand a role (refinement, code review…) to your own agent | `trailspec roles use <role> <agent>` | No |
| Let the agent edit extra folders | `guard: { allow: [...] }` | No |
| One plan for several repositories | `trailspec repos add` / `handoff.targets` | No |
| Dashboard theme, extra guard rule, extra gate, context, events in another system, skill texts | An extension (section 2.4) | No |
| Change the text of skills and commands | Edit `templates/` in your fork | Yes (content files) |
| Change CLI rules (validation, gates, ledger) | Code in `src/` | Yes |

**Golden rule:** if something only works for Claude Code, that is a defect of the driver layer. Fix it there
(and preferably open a PR) instead of scattering `if (agent === 'x')` through the code.

---

## 2. The interface between Trailspec and an agent CLI: `AgentDriver`

Everything Trailspec knows about a CLI lives in one `AgentDriver` object (`src/core/agent-drivers.ts`). `init`,
`update`, `doctor`, `roles`, `run`/`bootstrap`/`refine` and the internal `trailspec hook` command only
**iterate the drivers**. No other module may mention a specific agent.

What a driver declares:

- **Identity:** `id`, `label`, `hint`, `order` (position in the `init` menu), `binaries` (how to detect the CLI).
- **Skills:** `skills.dir` and `skills.layout` (`folder` = `<dir>/<name>/SKILL.md`; `flat` = `<dir>/<name>.md`).
  Find out which one your CLI really loads: Antigravity and OpenCode only load a `SKILL.md` inside a folder, and
  a loose file is silently ignored.
- **Slash commands:** `commandsDir` (where `/trailspec-run`, `/trailspec-bootstrap`, `/trailspec-refine`, `/trailspec-intake` live).
- **Instructions:** `instructionFiles` (`AGENTS.md`, `CLAUDE.md`…): they receive the Trailspec block between
  markers, leaving the rest of the file alone.
- **User folders:** `homeDirs` (the guards leave them editable) and `discovery` (where the user's own agents and
  skills live, for `roles detect`).
- **Opening the session:** `launch` (`command`, `args`, `promptFlag`, `modelFlag`, `slashCommands`): what makes
  `trailspec run <story>` open your CLI's TUI with the command already typed.
- **Hooks (optional, in code):** `hooks.flag`, `ensure`, `inspect`, `normalizeInput`, `denyOutput`,
  `contextOutput`, `prompt`.
- **Headless executor (legacy):** `executor` and `adapters`, used only by `migrate-plan`.

### 2.1 Path A: YAML-only driver (no hooks)

Create `acme.yaml` in the repository (`.trailspec/agents/`) or on the machine (`~/.trailspec/agents/`, or
`$TRAILSPEC_HOME/agents/`):

```yaml
id: acme
label: Acme CLI
binaries: [acme]
skills: { dir: .acme/skills, layout: folder }
commands_dir: .acme/commands
instruction_files: [AGENTS.md]
home_dirs: [.acme]
discovery: { agents: [.acme/agents], skills: [.acme/skills] }
launch: { command: acme, args: [], prompt_flag: -i, model_flag: --model, slash_commands: true }
```

Only `id` and `skills.dir` are required. Then: `trailspec init --targets acme`. Precedence:
built-ins < `~/.trailspec/agents` < `registerAgentDriver` < `<repo>/.trailspec/agents`.

### 2.2 Path B: driver with hooks (guard and context)

The guard (blocking edits outside what is allowed) and context injection depend on your CLI's hook protocol,
which differs from CLI to CLI. That is why they are code. In your fork's entry point:

```ts
import { registerAgentDriver, driverFromYaml } from '@eldorlabs-oss/trailspec/extensions'; // or the local path in your fork

registerAgentDriver({
  ...driverFromYaml(yamlDoc),
  hooks: {
    flag: 'acme',                                    // trailspec hook <event> --agent acme
    ensure: (repoDir, { guardOnly }) => ({ '.acme/hooks.json': writeHooks(repoDir, guardOnly) }),
    inspect: (ctx) => [{ level: 'ok', message: 'Acme hooks registered.', fixable: false }],
    normalizeInput: (event, raw) => toClaudeShape(event, raw),
    denyOutput: (reason) => JSON.stringify({ decision: 'deny', reason }), // omit: stderr + exit 2
    prompt: { skipRepeatedPrompt: true },            // your CLI calls the hook on every model call
  },
});
```

Important points:

- `normalizeInput` returns the Claude Code shape (`tool_name`, `tool_input`, `cwd`, `transcript_path`,
  `session_id`). The guard and the context builder are shared: you only translate the input.
- There are two ways to block: **stderr + exit code 2** (default) or **JSON on stdout with exit 0**
  (`denyOutput`). Check which one your CLI uses; in some, any other exit code "fails open" (does not block).
- Hooks **fail open**: an error in the hook must never lock up the person's work.
- Cover `user-prompt`, `session-start` and `pre-tool-use` when your CLI has equivalents. If it has no
  per-prompt context, at least cover the `pre-tool-use` guard.

### 2.3 How to validate your driver

1. `trailspec init --targets acme` in a test repository, then `trailspec doctor` (it should be green).
2. Open the real CLI and ask which skills it sees (the test that found the folder-layout bug).
3. Ask it to write outside the allowed folder: Trailspec's block message should appear.
4. `trailspec run <story> --dry-run` shows the command that would be opened; then run it for real.
5. Run `npm test` in your fork: `tests/agent-drivers.test.ts` is a good model for your own tests.

---

### 2.4 Extension contracts: adapting without editing Trailspec

Besides `AgentDriver`, Trailspec exposes **small, versioned interfaces** (`src/core/contracts.ts`) for what companies
most often adapt. Each has a built-in implementation; registering yours replaces it (single seams) or adds to it
(lists). The public API is imported from `@eldorlabs-oss/trailspec/extensions`, and only that is covered by
`EXTENSION_API_VERSION` (today `1`); everything else is internal and may change.

| Contract | What for | Registration | Default |
|---|---|---|---|
| `EventStore` | Where story events live (read and write) | `setEventStore` | `<plan>/.trailspec/events.jsonl` |
| `FlowProvider` | What the dashboard shows (stories, phases, states) | `setFlowProvider` | story files + `EventStore` |
| `DashboardRenderer` | How the dashboard is drawn and where it is clickable | `setDashboardRenderer` | Trailspec's outline flow |
| `DashboardTheme` | Colors, glyphs, borders, mark and name of the dashboard, as data | `setTheme` (partial, merged) | Trailspec theme |
| `GuardRule` | Extra boundary-guard rules (blocking) | `addGuardRule` | built-in rules keep running |
| `ContextProvider` | Extra text in the context injected before each prompt | `addContextProvider` | none |
| `GateCheck` | Extra gate in `phase check` (Sonar, license, audit) | `addGateCheck` | acceptance + secops |
| `LaunchPlanner` | How `run`/`bootstrap`/`refine` open the agent (command, args, `env`) | `setLaunchPlanner` | built-in plan |
| `TemplateSource` | Text of skills, commands and the ADR | `addTemplateSource` | the package's `templates/` |
| `AgentDriver` | An agent CLI (described above) | `registerAgentDriver` | claude, agy, opencode |

House rules, so nothing surprises anyone:

- **The guard only adds.** A `GuardRule` can block more, never allow what the built-in rules block. A rule that throws
  is ignored (guards fail open).
- **Telemetry never breaks the work.** An `EventStore` that throws is ignored; the dashboard just has no data.
- **A failed `GateCheck`** goes through the circuit breaker like any gate: its `output` becomes the error the agent
  sees, it counts attempts and, on the third, asks for the user's decision. A gate that throws counts as failed, with the reason.
- **Text and `doctor` agree.** `doctor` compares installed files with what the `TemplateSource`s provide, so a
  customized text is not reported as outdated.
- **The last registered `TemplateSource` is asked first**; returning `undefined` moves to the next one and finally to
  the built-in text. The path is relative to `templates/` (`skills/en/scout.md`).

**An extension** is a module exporting `defineExtension({ name, apiVersion, register(api) })`:

```js
import { defineExtension, EXTENSION_API_VERSION } from '@eldorlabs-oss/trailspec/extensions';

export default defineExtension({
  name: 'acme',
  apiVersion: EXTENSION_API_VERSION,
  register(api) {
    api.setTheme({ brandName: 'acme-flow', brand: { light: [64, 156, 255] } });
    api.addGuardRule({ name: 'no-prod-config', check: (input) => /production\./.test(String(input.tool_input?.file_path ?? ''))
      ? { allow: false, reason: 'Acme: production config goes through the pipeline only.' } : undefined });
    api.addGateCheck({ name: 'sonar', run: async ({ repo }) => ({ passed: await sonarOk(repo), output: 'Quality Gate failed' }) });
  },
});
```

A complete, commented example is in [`examples/acme-extension.mjs`](examples/acme-extension.mjs).

**Where extensions are loaded from (security).** Extensions are code, so Trailspec reads them **only from places the
user controls**: `~/.trailspec/extensions/*.mjs` (or `$TRAILSPEC_HOME/extensions`) and the files or folders listed in
`TRAILSPEC_EXTENSIONS` (separated like `PATH`). **Never from inside a repository**: cloning a project does not run
code. This is the opposite of YAML drivers, which are just data and may live in the repository.
`TRAILSPEC_NO_EXTENSIONS=1` turns everything off. A broken extension (syntax error, different API version, no
`register`) is reported on `stderr` and skipped; everything else keeps working. `trailspec extensions` shows what is
loaded and which seams each extension touched.

**Whoever ships their own executable** (a company packaging Trailspec) can register extensions in code instead of
relying on a user folder: `registerExtension(myExtension)` before `buildProgram().parseAsync(...)`
(`registerExtension` and `buildProgram` come from `@eldorlabs-oss/trailspec/extensions`).

## 3. What you can customize and where

| Change | Where | Note |
|---|---|---|
| Text of the skills (scout, surveyor, trailblazer, sentinel, warden, chronicler, navigator…) | `templates/skills/<lang>/` | `doctor` compares installed skills with these files: after changing, run `trailspec update`. |
| Slash commands | `templates/commands/<lang>/` | One file shared by all CLIs. |
| Instruction block (AGENTS.md etc.) | `src/core/template-installer.ts` | Lives between `<!-- trailspec:start/end -->`. |
| ADR template | `templates/adr-template.*.md` | |
| Handoff schema | `templates/handoff.schema.yaml` and `src/core/handoff-validator.ts` | Change the schema, change the validator and tests. |
| Interface texts | `src/locales/en.ts` | See the i18n rule below. |
| Built-in roles swapped for your agents | `trailspec roles use` | No fork: the skill becomes a "bridge" that hands the work to your agent. |

### Repository rules your fork should keep

- **Portuguese is the key, English the translation.** Every user-facing text is `t('Texto em português {x}', { x })`
  and needs an entry in `src/locales/en.ts` (tests fail if it is missing or if `{placeholders}` differ). If you
  change a `t()` text, change the key in `en.ts`.
- **Code and comments language:** English. Communication with the user (CLI, skills, product docs) follows
  `content_language`.
- **No hidden execution:** Trailspec does not call a model behind the scenes, except in `migrate-plan`. New
  flows are born as a **slash command installed by a driver** plus a `trailspec <x>` shortcut that only opens the
  session. Keep that boundary: it is what gives the user visibility and control.
- **Agent-agnostic:** every hook, guard or context feature must exist for all built-in drivers, not just one. New
  code does not mention an agent outside its driver.
- **Non-destructive:** `init` and `update` append marked blocks and never overwrite the user's content.
- **Windows and CRLF:** repository files may use CRLF. Preserve line endings when editing.
- **Tests:** `npm run typecheck && npm test` must pass. Guard tests that use temporary repositories must point
  `TEMP/TMP/TMPDIR` to a folder of their own (the system temp folder is allowed by the guard).

---

## 4. How to maintain a fork (recommended)

1. **Fork on GitHub** and `git remote add upstream https://github.com/EldorLabs/trailspec.git`.
2. **Keep your changes small and separate:** your driver and entry point in new files (e.g.
   `src/fork/acme-driver.ts`) instead of editing `agent-drivers.ts`. This reduces conflicts on every update.
3. **Update often:** `git fetch upstream && git merge upstream/main` (or rebase). Run the tests.
4. **Contribute back** what is useful to everyone (a new driver for a public CLI, a layout fix, a test). The
   project prefers a generic driver over per-agent branching.
5. **Do not publish under the same name** on npm: use your own scope (`@your-company/trailspec-acme`), see
   section 5.

If your fork only needs a driver, consider **not** forking. A package of yours can depend on
`@eldorlabs-oss/trailspec` and be your own executable:

```ts
#!/usr/bin/env node
import { registerAgentDriver, buildProgram } from '@eldorlabs-oss/trailspec/extensions';
import { acmeDriver } from './acme-driver.js';

registerAgentDriver(acmeDriver);
await buildProgram().parseAsync(process.argv);
```

Note: the hooks written into your CLI's settings call a command (your driver's `ensure` decides which). If the
driver's `hooks` are registered only in your executable, the written command must be **your** executable
(`acme-trailspec hook pre-tool-use --agent acme`), not the official `trailspec`, which does not know your driver.
`@eldorlabs-oss/trailspec/extensions` is the public API, covered by `EXTENSION_API_VERSION`. Importing from `dist/...`
still works but is not stable: if you do, pin the version (`"@eldorlabs-oss/trailspec": "0.1.x"`) and run your tests
when updating.

---

## 5. License and attribution

Trailspec is distributed under the **Trailspec License (MIT + Attribution)** (`LICENSE` file, copyright EldorLabs,
https://eldorlabs.com). It is the MIT license plus one condition: the attribution stays. Practical summary:

**You may:** use, copy, modify, merge, publish, distribute, sublicense and sell copies, including in your
company's commercial and closed products, without asking permission or paying. Change behavior, themes, colors,
commands, texts, drivers, skills and extensions freely, and rename your package.

**You must keep, in every copy and fork:**

- the copyright notice and the license text (`LICENSE`);
- **the EldorLabs attribution in the interface**: the line `Trailspec · EldorLabs · eldorlabs.com` that the help
  screen, the `init` banner and the dashboard print (`src/core/attribution.ts`). No theme, renderer or extension
  setting can switch it off, and a fork must not either;
- **the EldorLabs notice at the top of the contract files** (`src/core/contracts.ts`, `src/core/agent-drivers.ts`,
  `src/core/types.ts`, and the extension files that carry it), and the interfaces they define. You may extend the
  contracts; do not remove or rename what exists in a way that breaks current implementations.

You can add your own name and logo **next to** the attribution ("Adapted by Acme from Trailspec by EldorLabs"), never
instead of it, and you cannot present the software as made by someone else.

**Names:** "Trailspec" and "EldorLabs" and their logos are not licensed as the name of a derivative product. If you
publish under another name, say in the README that it is based on Trailspec by EldorLabs and link the original.

**The software is provided "as is"**, without warranty: responsibility for its use is yours.

**Good practices:** keep your history (do not rewrite it to erase authorship); use another package and command name
so it is not mistaken for the official one; include the notices of the dependencies you bundle (see
`package.json` / `npm ls --all`). Content that **you** add (drivers, your company's skills) can carry the license you
choose, as long as the derived parts respect this one.

**Earlier versions:** what was published before this license was adopted was released under plain MIT, and copies
already obtained under it remain under it.

This text is an informational summary and **not legal advice**: when in doubt (for example, large commercial
distribution), consult your legal team.

---

## 6. Checklist for a healthy fork

- [ ] Driver declared (YAML or `registerAgentDriver`) and `trailspec doctor` green.
- [ ] The real CLI lists the Trailspec skills and loads `/trailspec-run`.
- [ ] The guard blocks edits outside what is allowed, with Trailspec's message.
- [ ] `trailspec run <story> --dry-run` shows the right command.
- [ ] No `if (agent === …)` outside the driver; new texts use `t()` with an `en.ts` entry.
- [ ] `npm run typecheck && npm test` passing.
- [ ] `LICENSE` kept; the EldorLabs attribution line still shows in help, banner and dashboard; the notice is still at the top of the contract files; README says it is a fork and points to the original.
- [ ] Package and command names differ from the official ones, if you publish.
- [ ] A routine to pull `upstream` often.

---

## 7. Working on Trailspec with an agent

The repository includes a **`trailspec-fork` skill** for people who contribute to Trailspec or build a fork. It lives in
`.claude/skills/`, `.agent/skills/` and `.opencode/skills/` (identical copies, so Claude Code, Antigravity and OpenCode
all find it when you open the cloned repository).

It is a **contributor aid, not part of the product**: it is not in the published npm package and `trailspec init` or
`update` never install it in your projects. Ask your agent for something like "I want to adapt Trailspec to my
company" and it walks you from the least invasive option (YAML driver, extension) to a code fork, keeps the EldorLabs
attribution and the contracts intact, and tells you what to verify. If you change it, change the three copies (a test
checks they match).
