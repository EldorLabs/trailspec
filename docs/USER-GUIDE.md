# Trailspec user guide

How to use Trailspec day to day: from the first setup to planning and developing a story, with your own agents,
several repositories and the safeguards it brings.

Portuguese version: [USER-GUIDE.pt-BR.md](USER-GUIDE.pt-BR.md). To adapt it to another CLI or fork it:
[FORKS.md](FORKS.md).

---

## 1. The idea in one minute

Trailspec **is not an agent** and **does not call a model behind your back**. It is a component that runs next
to the agent CLI you already use (Claude Code, Antigravity `agy`, OpenCode or your company's own) to give you:

- **Planning with a standard:** stories refined on the business and technical sides, with a contract (`handoff.yaml`).
- **Quality:** phases with allowed files, acceptance criteria, review and a 3-attempt circuit breaker.
- **Memory:** decisions (ADRs) and stories in a local searchable index, costing no tokens.
- **Token savings:** the coding agent only receives the slice of the story; context is injected without repetition.
- **Boundaries:** the planner does not touch code, and the coder does not leave its repository.

It separates two repositories:

- **Control Plane (`*-plan`):** planning, `constitution.md`, `architecture-map.md`, ADRs in
  `memory-bank/decisions/`, stories in `stories/`.
- **Execution Plane (`*-code`):** the code. Holds `AGENTS.md`/instructions, `docs/arch-changelog.md` and the
  ephemeral `.trailspec/` folder.

Everything is Markdown + YAML versioned in Git: readable, auditable with `git diff`, no tool lock-in.

---

## 2. Installation

**Requirements**

- **Node.js 22.13 or newer** (`node --version`). Older versions lack `node:sqlite`, which the memory index uses; the
  command stops with a clear message instead of a module error.
- **Git**.
- At least one agent CLI (`claude`, `agy` or `opencode`), or your company's own (section 10.1).

**Install**

```bash
npm install -g @eldorlabs-oss/trailspec
trailspec --version
```

`-g` installs it for the whole system, so `trailspec` works in any folder (you use it in the planning repository
and in each code repository).

**Check**: `trailspec --version` prints the version and `trailspec --help` lists the commands. Inside a repository
that already has Trailspec, `trailspec doctor` checks the setup.

**Update and versions**

```bash
npm install -g @eldorlabs-oss/trailspec@latest     # update
npm install -g @eldorlabs-oss/trailspec@0.1.1      # pin a specific version
npm view @eldorlabs-oss/trailspec versions         # versions that exist
trailspec update                       # then, in each repository: refresh skills, commands and hooks
```

After updating the CLI, run `trailspec update` in your repositories (or `trailspec update --all`) so the installed
skills and hooks match the new version; `trailspec doctor` tells you when something is outdated.

**Try without installing**: `npx @eldorlabs-oss/trailspec --help` (downloads on each use; for daily work install it).

**Uninstall**: `npm uninstall -g @eldorlabs-oss/trailspec`. This does not touch your repositories (their files are plain Markdown and
YAML); your personal drivers and extensions in `~/.trailspec/` also stay.

**If the install fails**

| Symptom | What to do |
|---|---|
| `EACCES` / "permission denied" on Linux or macOS | Do not use `sudo`. Install Node with a version manager (`nvm`, `fnm`) or point npm at a folder you own: `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to your `PATH`. |
| `trailspec: command not found` / "not recognized" | The global folder is not on your `PATH`. `npm prefix -g` shows where it is (the binary is in that folder, or in its `bin/`); add it to `PATH` and open a new terminal. On Windows, restart the terminal after installing. |
| "Trailspec needs Node.js 22.13 or newer" | Update Node (`nvm install 22`, or the installer at nodejs.org) and run the command again. `npm` also warns `EBADENGINE` during install. |
| `E404` / "not found" for the package | The name is `@eldorlabs-oss/trailspec` (with the scope). Check for typos and that your npm registry is the public one: `npm config get registry`. |
| Behind a corporate proxy or private registry | Configure `npm config set proxy ...` / `https-proxy`, or ask your team for the registry that mirrors public npm. |
| Another `trailspec` already on the PATH | `which trailspec` (`where trailspec` on Windows) shows which one runs; an old `npm link` from a source build is the usual cause: `npm unlink -g`. |

**Build from source** (to contribute or test unreleased changes):

```bash
git clone https://github.com/EldorLabs/trailspec.git
cd trailspec
npm install && npm run build && npm link
trailspec --version
```

Each release also attaches the package (`.tgz`) to its page on GitHub Releases, which can be installed with
`npm install -g <path or link to the .tgz>`; the npm command above is the recommended way.

---

## 3. First setup: `trailspec init`

`init` is the main path: **configure everything through it** the first time.

```bash
cd my-product            # the folder where you want to start
trailspec init
```

The wizard asks, in this order:

1. **What you have here:** a new project, existing code (brownfield), planning only, or custom paths. It creates
   the `my-product-plan` + `my-product-code` pair (or connects existing ones, **overwriting nothing of yours**: it
   only appends marked blocks to instruction files).
2. **Tools:** which agent CLIs you use (unchecked by default; only checked ones generate files). Fork CLIs show
   up in the list if they have a driver (see the forks guide).
3. **Default executor:** which CLI `run`, `bootstrap` and `refine` open by default.
4. **More than one code repository?** A list (`../api, ../web`) or a wildcard (`services/*`). See section 9.
5. **Extra folders the planning agent may edit** (optional): becomes `guard.allow`.
6. **Your own agents:** if `init` finds agents of yours (subagents and skills), it asks which roles should use
   them. See section 8.
7. **Map the existing code:** if there is code already, it offers to open your agent session with
   `/trailspec-bootstrap`.

Without an interactive terminal (scripts, CI), the same steps through flags:

```bash
trailspec init --plan-dir ../my-product-plan --code-dir . \
  --targets claude,agent --adapter claude \
  --code-dir ../api --guard-allow ../shared \
  --role-agent scout=my-refiner
```

`--code-dir` can repeat and accepts a wildcard (`--code-dir 'services/*'`).

**What `init` installs**

- In the plan: skills `navigator`, `scout`, `surveyor`, `chronicler`, `cartographer`, `pathfinder`; the slash
  commands `/trailspec-bootstrap`, `/trailspec-refine` and `/trailspec-intake`; `constitution.md`, `architecture-map.md`,
  `memory-bank/`, `stories/`.
- In the code: skills `trailblazer`, `sentinel`, `warden`, `chronicler`; the `/trailspec-run` command;
  `docs/arch-changelog.md`; `.trailspec/` in `.gitignore`.
- In both: the instruction block (in `AGENTS.md`, `CLAUDE.md`…), each CLI's hooks and the versioned
  `.trailspec/config.yaml`.
- The link between the two repositories is written **relative** (`plan_repo: ../my-product-plan`), so the same
  config works on any clone.

To check everything at any time: `trailspec doctor` (and `trailspec doctor --fix` to repair).

---

## 4. Day to day, step by step

The flow of a story:

```
talk → scout (business) → surveyor (technical + handoff) → /trailspec-run (code) → close
```

### 4.1 Talk and create the story (in the plan)

Open your agent **in the planning repository** and talk in product language: "what is the project state?", "I
want to add social login". The `navigator` skill answers, queries memory and, when there is a request, opens a
folder in `stories/NNN-name/`.

Useful commands:

```bash
trailspec status                       # stage of each story and the next step
trailspec memory query "terms"         # deterministic search (FTS5), no tokens spent
```

### 4.2 Refine: business and technical

In the story folder:

- No `spec-negocio.md`: the **scout** skill creates the business spec with *Confirmed facts*, *Assumptions* and
  *Blocking questions*. Answer the questions in the chat (or `trailspec answer <story>`).
- Business spec but no `handoff.yaml`: the **surveyor** skill writes `spec-tecnica.md` and the `handoff.yaml`
  (phases, allowed files, acceptance criteria).

You can ask for this in conversation, or open the session with the command already typed:

```bash
trailspec refine stories/001-social-login      # opens your agent with /trailspec-refine
```

Validate the contract before executing:

```bash
trailspec validate stories/001-social-login
```

The `handoff.yaml` defines `target_repo`, the branch, the summary, architectural constraints and the list of
phases (`allowed_files`, `instructions`, `acceptance_commands`), plus the `quality_gates` (review, security
command, `max_retries: 3`). Tasks that touch the same files go in the same phase.

### 4.2.1 Shortcut: the business side arrives ready (PO)

In companies, the business refinement is usually done by the PO, **outside Trailspec**. In that case you hand over
their document and start straight at technical refinement, skipping `scout`. There are two ways, with the same result:

**Straight in the agent's chat** (opened in the planning repository): paste the story, or point to the file, and say
something like "let's technically refine this". No command needed.

**With the terminal shortcut**, which opens the agent already in that flow:

```bash
trailspec refine po-social-login.md   # a file with the ready business side: skips it, refines the technical one
trailspec refine stories/001-login    # a folder of an existing story: resumes where it stopped
trailspec refine                      # nothing: the agent asks which story, or whether it is a new one
```

`refine` looks at the argument: **file** = ready business side (creates `stories/NNN-.../` and keeps the original in
`fonte/`); **folder** = existing story (business or technical, depending on its stage); **nothing** = the agent asks.

Either way the agent **does not redo the business side**: it stores the PO's text as Confirmed Facts in
`spec-negocio.md` (referencing `fonte/`), moves technical details the PO wrote into a notes section for technical
refinement, raises Blocking Questions only for what really prevents the technical side, runs `memory index` and goes
on, in the same session, to the `surveyor`: `spec-tecnica.md` and `handoff.yaml`. After that it is the normal flow
(`validate`, `run`). The original stays untouched in `fonte/`. The slash command underneath is `/trailspec-intake`.

### 4.3 Execute: in the code repository

```bash
cd ../my-product-code
trailspec run 001-social-login        # or the full story path
```

`run` **executes nothing hidden**: it opens your agent's TUI (Claude Code, `agy`, OpenCode…) in this repository
with `/trailspec-run <story>` already typed. From there you see everything in the chat and can interrupt or
steer. Following the command, the agent loops through:

1. `trailspec phase start` — opens the next phase (allowed files, instructions, criteria).
2. Implements **only** that phase (`trailblazer` skill).
3. `trailspec phase check` — checks scope, acceptance criteria and security. If it fails, the `sentinel` skill
   fixes it; at most **3 attempts**. On the third failure the circuit breaker stops and the agent asks you
   (it only continues with `trailspec phase start --continue` after your decision).
4. After the phases: code review (`warden` skill, read-only) and documentation (`chronicler`).
5. `trailspec phase finish --review APPROVED` — writes `result.yaml` in the plan and updates
   `docs/arch-changelog.md`.

The agent **does not** commit, push or open a PR on its own: you decide.

If the session drops, open it again and run `trailspec run <story>`: the ledger (`.trailspec/state.json`) resumes
from the first phase not approved. `trailspec phase status` shows progress.

### 4.4 Close and move on

- Review `result.yaml` and promote the proposed ADRs: `trailspec adr list`, `trailspec adr accept <id>`.
- If you did the story outside the flow (by hand), record it: `trailspec close stories/001-x --note "…" --pr …`.
- Before a `/clear` in a long conversation: `trailspec checkpoint` saves the outcome in memory (a note on the
  story + a `proposed` ADR).

### 4.5 Existing code (brownfield)

```bash
trailspec init                 # connects the existing code, overwriting nothing
trailspec bootstrap            # opens the agent with /trailspec-bootstrap
```

The agent maps the code in **read-only mode** and writes `constitution.md` and `architecture-map.md` in the
plan. Review and correct the implicit business rules: that curation is yours.

### 4.6 Legacy planning

Have a folder full of old documents in the plan? `trailspec migrate-plan` preserves them in `legacy/`, promotes
what already follows the standard, asks the AI only for a small From/To contract and generates the constitution,
map, ADRs and stories. Nothing is deleted without a verified backup (`--rollback` undoes it). **It is the only
command that calls the model for you.**

---

## 5.1 Following a story: `monitor` and `event`

Each story has a short ID, the folder number (`001` in `001-cupom`). In **every** command that takes a story you
can use just the number: `trailspec run 1`, `refine 001`, `validate 1`, `close 1`. When Trailspec creates a story
(`refine <file>`), it prints the ID and how to follow it.

```bash
trailspec monitor 001           # live dashboard of story 001 (another terminal or tmux pane)
trailspec monitor               # every story in progress, one line each (←/→ opens one)
trailspec monitor 001 --once    # one snapshot of the state and exit (also what you get without a terminal)
trailspec monitor 001 --json    # the same state as JSON, for other tools
```

The dashboard shows the story's **flow** as outline-only blocks (no filled backgrounds). The state shows in the color
and also in the border stroke, so it reads even without color: amber and dashed = waiting, blue and heavy = running,
green and thin = done, coral and heavy dotted = failed or in a correction cycle. Connectors turn green as each step
finishes. The Trailspec brand red only appears in the header and highlights.

```
 Business ref. ──▶ Technical ref. ──▶ Implementation ──┬─▶ phase-1 · api  ✔
                                                       ├─▶ phase-2 · api  ● ×3   (3 subagents)
                                                       └─▶ phase-3 · web  ◌ ──▶ Documentation ──▶ PR ──▶ END
                                                                                 ▲                 │
                                                                                 └─ Correction ◀───┘
```

Below the flow come the detail panel, the summary (phases done, repositories, phases in parallel, subagents,
retries), the phase list with the current attempt and the recent activity.

**Interaction.** Move the **mouse** over a block (or use `↑`/`↓`) to see its details: repository, attempt, subagents,
dependencies, note and the time of the last event. The block gets a double outline and the panel never moves. A
click pins the block; click again to release. In the overview, clicking a story opens its dashboard. Keys: `q`
quits, `←`/`→` switches story, `o` goes back to the overview, `Esc` releases the focus. The mouse needs a terminal
that reports motion (Windows Terminal, iTerm2, kitty, most modern ones); without it the keys do the same. On a
narrow terminal the flow becomes a vertical list.

**Where the data comes from.** Trailspec writes what it knows by itself: the refinement stage (from the story's
files) and each phase (`phase start`, `check`, `finish`), into the `.trailspec/events.jsonl` log of the planning
repository (not in Git). With several repositories everything lands in the same log, so the dashboard joins them.
What **only the orchestrator knows** (PR, pipeline, correction, how many subagents) it publishes with
`trailspec event`:

```bash
trailspec event 001 phase-2 running --agents 3 --repo api    # ×3 badge on the phase
trailspec event 001 pr running --note "pipeline running"     # PR block
trailspec event 001 ci failed --note "Sonar rejected it"     # the Correction cycle appears (red)
trailspec event 001 docs done
```

`<target>` is a phase ID from the `handoff.yaml` or a free stage (`docs`, `pr`, `ci`, `correction`); `<state>` is
`waiting`, `running`, `done` or `failed`. Any agent or script can call it, in any CLI: it is a plain terminal
command, and it also works from the code repository.

## 5. Memory and token savings

- `trailspec memory index` rebuilds the index; `trailspec memory query "…" --json` queries it. It is local and
  deterministic.
- The hook injects the full context in the first message and only reminders and new memory afterwards.
- `trailspec checkpoint` before `/clear` keeps what was decided.
- The `migrate-plan` run summary shows tokens and estimated cost.

---

## 6. Configuration: `.trailspec/config.yaml`

Versioned in Git, per repository. Main fields:

```yaml
version: "1.0"
role: control-plane            # or execution-plane
content_language: en           # pt-BR | en (language of skills, specs and prompts)
targets: [claude, agent]       # installed tools (driver ids)
default_adapter: claude        # which CLI run/bootstrap/refine open by default
plan_repo: ../my-product-plan  # in the code: where the plan is (relative)
code_repo: ../my-product-code  # in the plan: the code (or code_repos: [...] for several)
guard:                         # false turns it off; or list extra allowed paths
  allow: ["../shared/**"]
roles:                         # roles routed to your agents (section 8)
  scout: { agent: my-refiner }
```

Environment variables:

| Variable | Effect |
|---|---|
| `TRAILSPEC_GUARD=off` | Turns off the boundary guard (emergency only) |
| `TRAILSPEC_LANG` | Interface language (`pt-BR` / `en`) |
| `TRAILSPEC_HOME` | User data folder (repository registry and drivers in `agents/`) |
| `TRAILSPEC_ADAPTER` | Default executor of `migrate-plan` |
| `--verbose` / `TRAILSPEC_VERBOSE=1` | Full logs |

### Updating

```bash
trailspec update                 # skills, hooks, commands and instructions of this repository and its pair
trailspec update --all           # every repository this machine has used
trailspec update --dry-run       # only show what would change
```

`update` preserves your content and your configuration.

---

## 7. The boundary guard

A hook (`PreToolUse`) protects both sides, on the three built-in CLIs:

- **In the plan:** the agent only edits the plan itself. It blocks editing the code, build tools, and `gh` and
  `git` that change outside repositories. Reads stay free.
- **In the code, during a story:** the agent only changes files inside the repository. `rm`, `cp`, `mv` and `>`
  with a destination outside it are blocked.

When it blocks, the message says what to do. To allow **a single path** (accepts `*`, `**`, `?`):

```bash
trailspec guard allow ../shared/**
trailspec guard list
trailspec guard remove ../shared/**
```

To turn everything off: `guard: false` in the config or `TRAILSPEC_GUARD=off`. The guards fail open: if the hook
breaks, your work does not lock up.

---

## 8. Using your own agents

Does your company already have approved agents for technical refinement, business refinement and code review?
Use them instead of the defaults and keep Trailspec's memory, phases, `validate` and gates.

```bash
trailspec roles detect                         # lists agents and skills of yours (workspace and user folder)
trailspec roles use scout business-refiner     # role scout → your agent
trailspec roles use warden code-review --kind skill
trailspec roles list
trailspec roles reset scout                    # back to the default, byte for byte
```

Roles: `scout` (business), `surveyor` (technical), `trailblazer` (implements), `sentinel` (fixes),
`warden` (reviews), `chronicler` (documents).

The role's skill becomes a **bridge**: it keeps the name and activation description (so hooks, instructions and
commands stay the same) and hands the work to your agent, saying what the output must contain and which CLI
checks to run afterwards. `init` also offers this on first setup (`--role-agent role=agent`).

For a **different agent CLI** (your company's), see [FORKS.md](FORKS.md): a YAML file is enough.

---

## 9. Several repositories (1:N)

One plan can drive several code repositories (microservices, for example).

```bash
trailspec repos add ../api ../web ../billing   # links (and sets up the Execution Plane of each)
trailspec repos add "services/*"               # wildcard: the folder before the * is the Execution Plane
trailspec repos list
```

With a **list**, each repository has its own `.trailspec/`. With a **wildcard**, the root (`services/`) holds the
`.trailspec/` and the agent may edit everything inside it; new projects matching the pattern join on their own.

In the `handoff.yaml`, declare the targets and give each phase a `repo`:

```yaml
targets:
  - { name: api, path: ../api }
  - { name: web, path: ../web }
phases:
  - { id: phase-1, repo: api, depends_on: [], ... }
  - { id: phase-2, repo: web, depends_on: [phase-1], ... }   # waits for the api phase
```

Each repository runs its part in **its own session**: `cd ../api && trailspec run 001-x`, then
`cd ../web && trailspec run 001-x` (or `--repo web`). If a phase waits for another repository's phase, the
command says so and leaves no trace. When all finish, the aggregate `result.yaml` is written.

---

## 10. Choosing the agent and the model

```bash
trailspec run 001-x                     # uses the config's default executor
trailspec run 001-x --agent agy         # another CLI (claude, agent/agy, opencode or a driver of yours)
trailspec run 001-x --model sonnet      # session model
trailspec run 001-x --dry-run           # only show the command that would be opened
```

`bootstrap` and `refine` accept the same options (and `--plan-repo`).

### 10.1 A fork of a built-in CLI (your company's own)

The example is a fork of OpenCode named "Acme Code"; replace the names with yours. `extends` works the same with `claude` and `agent` (Antigravity), as long as your CLI keeps that one's protocol. A CLI that is a fork of OpenCode usually speaks the same protocol: same skills folder (`.opencode/skills`), same
slash commands, same plugin for the guard. For that case a **driver of five lines** is enough, and it gets everything
OpenCode gets: skills, `/trailspec-*` commands, the instruction block, the boundary guard and the context injection.

1. Create `~/.trailspec/agents/acme-code.yaml` (or `.trailspec/agents/acme-code.yaml` in the repository to share it
   with the team):

   ```yaml
   id: acme-code
   label: Acme Code (OpenCode fork)
   extends: opencode          # inherits folders, launch and the guard from OpenCode
   launch: { command: acme-code }   # only what differs: the binary
   ```

   Anything you write overrides what is inherited (`skills`, `commands_dir`, `instruction_files`, `launch.prompt_flag`,
   `launch.model_flag`...). If the fork keeps its files elsewhere (say `.acme-code/`), declare those folders and use
   `extends` only if its plugin protocol is still OpenCode's; otherwise see [agent-drivers.md](agent-drivers.md).

2. Run `trailspec init` and tick **Acme Code** in the tools list (or `trailspec init --plan-dir ... --code-dir ... --targets acme-code`).
   The wizard's "Other" option is the older path: it only installs skills and the instruction block, with no slash
   commands, shortcut or guard. Prefer the driver.
3. Check: `trailspec doctor` shows the skills, the commands and "OpenCode guard plugin registered", and
   `trailspec run 001-x --dry-run` prints `acme-code --prompt=/trailspec-run ...`.
4. Open the session through the shortcut (`trailspec run`, `bootstrap`, `refine`). The repository's **targets** decide
   which CLI opens, so a repository set up only for `acme-code` never opens a stock `opencode` that happens to be
   installed. To force one: `--agent acme-code`.

Notes:

- The "default executor" the wizard asks for is the headless one, used only by `migrate-plan`. If the stock `opencode`
  is not installed, `doctor` warns about it; that is harmless unless you run `migrate-plan`. Pick `ide-manual` to silence it.
- The guard plugin lives in `.opencode/plugins/trailspec-guard.js`. It only works if the fork loads OpenCode plugins
  from there; confirm by asking the agent to edit a file outside the allowed paths in a code repository: it should be blocked.
- Always confirm in the real CLI that the skills show up and that `/trailspec-run` is recognized; tests cannot do that for you.

### 10.2 Passing your setup to a teammate: `config export` and `config import`

What lives in the repository (`.trailspec/config.yaml`, skills, commands, hooks, and a driver kept in
`.trailspec/agents/`) reaches your teammate through Git. What lives **on your machine**, outside any repository,
does not: your drivers in `~/.trailspec/agents/` and your extensions in `~/.trailspec/extensions/`. These two
commands carry that in one file.

```bash
# you
trailspec config export                      # writes trailspec-config.yaml with your drivers
trailspec config export team.yaml --only acme-code      # just one
trailspec config export team.yaml --with-extensions     # also the extension code (see below)

# your teammate
trailspec config import team.yaml --dry-run  # shows what would change, writes nothing
trailspec config import team.yaml            # installs; also accepts an https link
trailspec doctor                             # in a repository, to confirm
```

How it behaves, so sharing is safe:

- **Only drivers by default.** Drivers are data (YAML), so the file can go in a chat, an e-mail or an internal wiki.
- **Credentials never leave.** A file that looks like it holds a token, password or key is **left out** and reported
  (remove the secret and export again). A file that mentions a path on your machine only triggers a warning.
- **Extensions are code**, so they are opt-in on both sides: `export --with-extensions` includes them, and the
  receiver must pass `import --with-extensions` **and confirm**, after seeing each file name, size and hash. The
  hash in the file is verified, so a copy altered on the way is refused. Read the code before accepting it.
- **Nothing is written before everything is validated.** Every driver is parsed (an invalid one aborts the whole
  import), names are plain file names (no folders, no `..`), and a link must be `https`.
- **No surprises with existing files.** Identical files are skipped; a different one is **kept** unless you pass
  `--overwrite`. `-y/--yes` skips the question (extensions still need `--with-extensions`).
- Your machine-specific state (for example the list of repositories `update --all` knows, `~/.trailspec/repos.json`)
  is not exported: it holds paths that mean nothing on another computer.

#### Versioning it in Git (for a company)

Put the file in a repository your company controls and everyone imports from there; updating the setup becomes a
pull request.

```bash
trailspec config import https://git.acme.io/platform/trailspec-setup.git                 # default branch, trailspec-config.yaml
trailspec config import git@git.acme.io:platform/trailspec-setup.git --ref v2            # pinned to a tag, branch or commit
trailspec config import https://git.acme.io/platform/trailspec-setup.git --file teams/backend.yaml   # one file per team
trailspec config import ../trailspec-setup                                               # a local checkout (folder)
```

- A source counts as a **Git repository** when it ends in `.git`, starts with `git@`, `ssh://` or `git+https://`.
  A plain `https://` link to a file (for example a raw file) is downloaded as text. `#ref` at the end of a Git URL is the same as `--ref`.
- The command makes a shallow, temporary clone (https or ssh only, no hooks, no password prompt, so it uses your
  own Git credentials or SSH keys), reads the one file and deletes the clone. **Never put a user or token in the
  URL**; it is refused.
- It prints the **exact commit** it read (`Source: …setup.git@3fa9c1d2e4b7:teams/backend.yaml`). **Pin a tag or commit
  with `--ref`** if you want everyone to get the same setup until you decide to move it.
- The file must stay inside the repository (no `..`, no absolute paths).
- All the safety rules above apply unchanged. Keep extensions out of a shared repository unless it is reviewed like
  code, because `--with-extensions` installs executable code.

---

## 11. Common problems

| Symptom | What to do |
|---|---|
| The agent does not see the skills | `trailspec doctor --fix` (Antigravity and OpenCode only load `<name>/SKILL.md` in a folder) |
| "Control Plane not found" | The relative link does not match your folder layout: `trailspec init --role execution-plane --plan-repo <path>` |
| The guard blocked something legitimate | `trailspec guard allow <path>` (or `TRAILSPEC_GUARD=off` in an emergency) |
| The circuit breaker stopped (STOP) | Read the error, decide with the agent; continue with `trailspec phase start --continue` |
| Outdated skills after updating Trailspec | `trailspec update` |
| The hook stopped working | `trailspec doctor --fix` rewrites `.claude/settings.json`, `.agents/hooks.json` and the OpenCode plugin |
| The TUI does not open with the command typed | Run `--dry-run` to see the command; check the driver's `launch` |

---

## 12. Command summary

| Command | Purpose |
|---|---|
| `init` | Sets up plan and code (wizard or flags) |
| `bootstrap` | Opens the agent to map the existing code |
| `refine [story or file]` | Opens the agent to refine. With nothing, it asks; with a folder, resumes the story; with a file (PO), skips the business side and refines the technical one |
| `answer <story>` | Answers the blocking questions |
| `validate <story>` | Validates the `handoff.yaml` |
| `run <story>` | Opens the agent in the code to execute the story |
| `phase start/check/finish/status` | The tools the agent uses during execution |
| `close <story>` | Closes a story done outside the flow |
| `monitor [story]` | Live terminal dashboard (colored flow, parallel phases, activity) |
| `event <story> <target> <state>` | Publishes PR, pipeline, correction, subagents to the dashboard |
| `status` | Stage of each story and next step |
| `memory index/query` | Memory index and search |
| `checkpoint` | Saves the conversation in memory before `/clear` |
| `adr list/accept/deprecate` | Decision lifecycle |
| `repos`, `guard`, `roles` | Several repositories, guard allow-list, your own agents |
| `doctor [--fix]`, `update` | Check and update the installation |
| `config export/import` | Pass your drivers (and, if you choose, extensions) to a teammate |
| `docs [guide\|forks\|drivers]` | Open the documentation on GitHub |
| `migrate-plan` | Normalizes legacy documentation (uses AI) |
