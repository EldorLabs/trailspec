<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <img alt="Trailspec" src="assets/logo.svg" width="380">
</picture>

<sub><b>English</b> &nbsp;·&nbsp; <a href="README.pt-BR.md">Português (Brasil)</a></sub>

### Planning on one side. Code on the other. Memory that never gets lost.

**Trailspec** is an open protocol and a *local-first* CLI that gives your AI agents
a reliable map of the product: what was decided, why, and what comes next.

[![License: MIT + Attribution](https://img.shields.io/badge/license-MIT%20%2B%20Attribution-D42C49.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.13-8E1A31.svg)](package.json)
[![Local-first](https://img.shields.io/badge/local--first-no%20cloud-B8213D.svg)](#principles)
[![Status](https://img.shields.io/badge/status-pre--release-E0556B.svg)](CHANGELOG.md)

</div>

---

## Why Trailspec exists

AI agents write code fast, but they forget. Every conversation starts from zero, decisions get buried in long chats,
and the planning turns into a pile of files nobody reads anymore.

Trailspec fixes this by separating two things that almost always get mixed together:

| | **Control Plane** (`*-plan`) | **Execution Plane** (`*-code`) |
|---|---|---|
| **What it is** | Where the product is thought through | Where the product is built |
| **Holds** | Constitution, architecture map, decisions (ADRs), stories | Code, tests, the slice of one task |
| **Who reads it** | You and the product agent | The implementing agent, only what it needs |

Everything is **Markdown + YAML versioned in Git**: human-readable, auditable with `git diff`, no vendor lock-in.

## How it works

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'lineColor': '#D42C49'}}}%%
flowchart LR
    A([Idea]):::edge --> B

    subgraph CP["Control Plane · think"]
        direction LR
        B["scout<br/>refines the business side"]:::plan --> C["surveyor<br/>refines the technical side"]:::plan
    end

    C --> D{{"handoff.yaml<br/>task contract"}}:::contract

    subgraph EP["Execution Plane · build"]
        direction LR
        E["trailblazer<br/>implements"]:::exec --> F["warden<br/>reviews"]:::exec --> G["sentinel<br/>fixes failures"]:::exec
    end

    D --> E
    G --> H["chronicler<br/>documents"]:::plan --> I([result.yaml<br/>+ updated memory]):::edge

    classDef edge fill:#0B1020,stroke:#D42C49,stroke-width:2px,color:#FFF1F3
    classDef plan fill:#B8213D,stroke:#8E1A31,stroke-width:2px,color:#FFFFFF
    classDef exec fill:#8E1A31,stroke:#4A0F1D,stroke-width:2px,color:#FFFFFF
    classDef contract fill:#FDE8EC,stroke:#D42C49,stroke-width:2px,stroke-dasharray:5 3,color:#4A0F1D
    style CP fill:#D42C49,fill-opacity:0.1,stroke:#D42C49,stroke-dasharray:4 3,color:#B8213D
    style EP fill:#D42C49,fill-opacity:0.1,stroke:#D42C49,stroke-dasharray:4 3,color:#B8213D
    linkStyle default stroke:#D42C49,stroke-width:2px
```

You talk to **`navigator`** in product language. Trailspec works out which stage each story is in and triggers the
right skill: nobody has to memorize command names.

## Getting started

You need **Node.js 22.13 or newer** (`node --version`) and **Git**, plus at least one agent CLI
(Claude Code, Antigravity or OpenCode).

```bash
npm install -g @eldorlabs-oss/trailspec
trailspec --version        # confirms it is installed

# inside your product's planning repository:
trailspec init
```

Just trying it? `npx @eldorlabs-oss/trailspec --help` runs it without installing. To update, run the install command again; to
pin a version, `npm install -g @eldorlabs-oss/trailspec@0.1.1`. Uninstall with `npm uninstall -g @eldorlabs-oss/trailspec`. If the install fails
(permissions, PATH, old Node, building from source), see [Installation in the user guide](docs/USER-GUIDE.md#2-installation).

`init` detects the agent CLIs you have installed (Claude Code, Antigravity, OpenCode), leaves everything
unchecked so you choose, and generates files **only** for the tools you pick. Need another CLI, or a fork?
The **Other** option registers its binary and skills folder.

## Documentation

- [User guide](docs/USER-GUIDE.md): from `init` to planning and shipping a story, your own agents, several repositories, the guard.
- [Guide for forks](docs/FORKS.md): driver and extension contracts (theme, guard rules, gates, events, templates), how to customize, license and attribution.
- [Agent drivers](docs/agent-drivers.md): reference of the `AgentDriver` interface.

## What you get

### Memory that answers

A local index (SQLite FTS5) covers ADRs, stories and legacy documents, with a ranking that favors the current
decision over an outdated document.

```bash
trailspec memory query "what is the target age range?"
```

No LLM is called to query: it is deterministic, local, instant search.

### Long conversations without paying for everything again

- **Hook without repetition (Claude Code):** the full context goes in the first message, when the state changes, or every 12 messages.
  The rest of the time, only a short reminder plus new memory. In tests, **64% less injected text** over 20 messages.
- **`trailspec checkpoint`:** the outcome of a conversation becomes a note on the story and a proposed ADR. After that, `/clear` is safe.
- **Visible usage:** each run's summary shows tokens and estimated cost.

### Migrating legacy planning

Already have a folder full of documents? `trailspec migrate-plan` works in 3 stages to keep costs low:

1. **Deterministic collection:** preserves everything under `legacy/`, promotes what already fits the standard without AI, and builds a manifest.
2. **From/To contract (AI):** the agent only fills in one small YAML file.
3. **Deterministic materialization:** the CLI validates the contract and generates the constitution, map, ADRs, stories and report.

In a real case, **1,391 files** became 29 ADRs, 49 phases and a searchable memory in about 2.5 minutes,
for roughly **US$ 0.61** of AI usage. Nothing is deleted without a verified backup (`--rollback` undoes it).

### Safe by construction

- **Circuit breaker:** at most 3 fix attempts before a human is called in.
- **File affinity:** tasks that touch the same files stay in the same phase, avoiding merge conflicts.
- **Need-to-know:** the coding agent only gets the slice of the story, never the discussion history.
- **Human-reviewed ADRs:** decisions generated from a conversation start as `proposed` and become `accepted` only with your confirmation.

## The skills

Each role is a Markdown file that any compatible agent can execute.

| Skill | Role |
|---|---|
| 🧭 `navigator` | Product Owner: product state, priorities, conversation and orchestration |
| 🔭 `scout` | Refines the story on the business side (facts, assumptions, blocking questions) |
| 📐 `surveyor` | Refines the technical side and produces `spec-tecnica.md` + `handoff.yaml` |
| 🔨 `trailblazer` | Implements one phase, restricted to `allowed_files` |
| 🛡️ `warden` | Read-only code review |
| 🚨 `sentinel` | Fixes test, lint and security failures |
| 📜 `chronicler` | Closes the delivery: technical changelog and ADR promotion |
| 🗺️ `cartographer` | Maps an existing codebase (bootstrap) |
| 🧗 `pathfinder` | Migrates legacy planning to the standard |

## Commands

| Command | What it does |
|---|---|
| `trailspec init` | Sets up the Control Plane and the Execution Plane without overwriting what exists |
| `trailspec status` | Each story's stage, index state and next step (no LLM cost) |
| `trailspec refine [story or file]` | Opens your agent to refine: with nothing it asks; with a story folder it resumes it; with a file (a business story from the PO) it skips the business side and refines the technical one |
| `trailspec answer <story>` | Records answers to blocking questions |
| `trailspec run <story>` | Runs the full cycle from `handoff.yaml` |
| `trailspec memory query` / `index` | Queries and reindexes the memory |
| `trailspec checkpoint` | Saves the outcome of a conversation into memory |
| `trailspec adr` (list, accept, deprecate) | ADR lifecycle. Usually operated by `navigator` |
| `trailspec migrate-plan` | Migrates a legacy planning folder |
| `trailspec bootstrap` | Maps the existing code and fills the constitution and map |
| `trailspec validate <story>` | Validates `handoff.yaml` and the file-affinity rules |
| `trailspec doctor` (`--fix`) | Diagnoses and repairs the installation |

Use `--verbose` to see the agents' raw output; without it, progress fits on one line and the full log goes to `.trailspec/logs/`.

## Structure

```text
my-product-plan/                   my-product-code/
├── constitution.md                ├── AGENTS.md
├── architecture-map.md            ├── docs/arch-changelog.md
├── memory-bank/decisions/         ├── .trailspec/   (ephemeral)
├── stories/NNN-slug/              └── skills for the chosen tools
│   ├── business-spec.md
│   ├── technical-spec.md
│   ├── handoff.yaml
│   └── result.yaml
└── skills for the chosen tools
```

## Principles

- **Open Knowledge Format**: knowledge in Markdown + YAML in Git, no lock-in.
- **Local-first**: your planning and your memory stay on your machine.
- **Agnostic**: Claude Code, Antigravity, OpenCode, or whichever CLI you register.
- **Deterministic where possible**: AI decides what needs judgment; the rest is verifiable code.

## Languages

Trailspec speaks English and Portuguese.

- **Interface** (menus, messages, errors): Portuguese when your computer language is `pt`/`pt-BR`, English otherwise. Override with `TRAILSPEC_LANG=en` or `TRAILSPEC_LANG=pt-BR`.
- **Project content** (skills, instruction block, hook context, generated docs, `business-spec.md` or `spec-negocio.md`): set once by `init` in `.trailspec/config.yaml` (`content_language: en | pt-BR`). Change it there and run `trailspec doctor --fix`. Readers accept both languages, so an existing plan never breaks.

## Status

Trailspec is **pre-release (0.1.0)** and is already used to plan a real product. The command-line API may still change.
See the [CHANGELOG](CHANGELOG.md). Feedback, ideas and issues are very welcome.


## Made by EldorLabs

<a href="https://eldorlabs.com">
  <img alt="EldorLabs" src="https://img.shields.io/badge/EldorLabs-engineering%20with%20soul-5A189A?style=for-the-badge">
</a>

> **We invent products to bring the wonder back to technology.**
> Innovation lab. Creative product studio. Engineering with soul.

Trailspec was born from a real need: building our own products with AI agents without losing the thread.
Instead of keeping it to ourselves, we are opening the method to anyone facing the same problem.

## Development

```bash
npm install
npm run typecheck && npm run build && npm test
```

Contributing or building a fork? The repository ships a `trailspec-fork` skill (in `.claude/skills/`, `.agent/skills/` and `.opencode/skills/`) that guides your agent through the change. It is a contributor aid: it is not part of the published package and Trailspec never installs it in your projects. See the [guide for forks](docs/FORKS.md#7-working-on-trailspec-with-an-agent).

## License

[Trailspec License (MIT + Attribution)](LICENSE) © [EldorLabs](https://eldorlabs.com). Use it, change it and fork it freely; keep the EldorLabs attribution in the interface and in the contracts (details in the [guide for forks](docs/FORKS.md#5-license-and-attribution)).
