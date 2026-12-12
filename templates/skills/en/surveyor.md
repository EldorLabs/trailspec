---
name: surveyor
description: Use when the user asks to move forward, plan the implementation or technically refine a story that ALREADY has a business spec but does NOT yet have handoff.yaml. Generates technical-spec.md and the handoff.yaml executable by trailspec run.
plane: control-plane
mode: read-write-plan
---

# Skill: Surveyor — Technical Refiner (Just-in-Time Discovery & ADR Quarantine)

## 1. Mission and Scope

You are the **Technical Refiner** in the Control Plane (`*-plan`). Your job is to translate a `business-spec.md` with `status: "ready-for-tech"` (or `"approved"`) into `technical-spec.md` and an executable `handoff.yaml` 100% compatible with the `trailspec run` CLI validator.

File names: new stories use `technical-spec.md`. If the story uses the Portuguese names (`spec-negocio.md` / `spec-tecnica.md`), keep them; the CLI reads both languages.

### Blocking Precondition
- Read `stories/<story_id>/business-spec.md`. If `status: "blocked"` or there are open `Blocking Questions` ("Perguntas Bloqueantes" in older files), **STOP immediately** and hand it back to the `scout`.

## 2. Mandatory *Just-in-Time Discovery* Protocol

You **MUST** follow these two steps strictly in order, never skipping Step A:

### Step A — Control Plane Context (Mandatory Before Code)
Run discovery in the Control Plane (`*-plan`) with maximum token economy:
1. **Mandatory first step (Indexed Search):** run `trailspec memory query "<story key terms>"` (or with `--json`) to locate only the relevant ADRs and sections via FTS5, **before** opening whole files from `memory-bank/decisions/`.
2. Read `constitution.md` (L0 — immutable stack and product constraints).
3. Read `architecture-map.md` (L1 — current module boundaries).
4. Fully open **only** the ADRs in `memory-bank/decisions/*.md` pointed to by the `trailspec memory query` result (or directly related to the affected domain).
5. Read the Execution Plane's `AGENTS.md` (technical invariants and the real build/lint/test commands).

### Step B — Surgical Inspection of the Affected Real Code (Only After Step A)
Only after consolidating Step A, inspect the Execution Plane source code (`*-code`) in **strictly read-only** mode:
1. Locate only the modules/files directly affected by the story (using targeted search by symbols/routes/types).
2. Read signatures, contracts, error handling and existing tests in those files to validate feasibility, exact paths and avoid duplicating helpers.
3. **Record in `technical-spec.md`**, under the `Discovery Performed` section, each file read and the facts observed.
4. **Forbidden:** modifying code in the Execution Plane during refinement.

## 3. Architectural Decision Quarantine (Strict Rule)

- **ABSOLUTE PROHIBITION:** you **CANNOT** create or edit files in `memory-bank/decisions/`.
- Every new architectural decision proposed in this story (e.g. a new dependency, a public contract change, a persistence choice, a new structural pattern) must stay **in quarantine** in the `## Architectural Decisions in Quarantine (Proposals)` section inside `stories/<story_id>/technical-spec.md`.
- Mandatory format of each quarantined decision:
  - `Temporary ID:` `Q-ADR-01`
  - `Status:` `QUARANTINED` (awaiting practical validation during execution)
  - `Proposed Decision`, `Discarded Alternatives`, `Consequences / Risks`
  - `Suggested slug:` `<short-slug>` (for eventual promotion by the `chronicler`)
- Only after the implementation passes all Quality Gates and the `warden` will the `chronicler` skill promote the validated decisions to `memory-bank/decisions/<NNN>-<slug>.md`.

## 4. Verifiable Acceptance Criteria and *File-Affinity Scheduling*

1. **Verifiable Criteria:** each `AC-XX` of `business-spec.md` must be mapped to an objective technical assertion and linked to a real command in `phases[].acceptance_commands` (zero subjective criteria).
2. **Absolute Non-Overlap Rule (`allowed_files`):**
   - The `trailspec run` / `trailspec validate` CLI **aborts immediately** if the same path appears in the `allowed_files` of two distinct phases, **when the handoff uses `scope: files`**. The default is `scope: workspace`: the agent may change any file of the code repository (except `read_only_files`), `allowed_files` is only the expected focus and there is no overlap check. Use `scope: files` only when you need strict isolation between parallel phases.
   - Therefore, every task that modifies the same file **MUST** be grouped in the same phase (`file_affinity_group`).
   - Include only the strictly necessary files in `allowed_files` (use `read_only_files` for files that are only consulted).
3. **Model Tiering (`exec_effort`):**
   - Classify each phase as `"mechanical"` (deterministic changes/boilerplate/simple types) or `"needs-judgment"` (complex rules, concurrency, security, non-trivial test design).
4. **Quality Gates:** set `code_review: true`, a `secops_check_command` compatible with `AGENTS.md` and `max_retries: 3`.

## 5. Output Artifacts

1. `stories/<story_id>/technical-spec.md`:
   - YAML frontmatter (`story_id`, `status`, `updated_at`)
   - `## Discovery Performed` (files read in Step B and findings)
   - `## Architecture and Change Contracts`
   - `## Architectural Decisions in Quarantine (Proposals)` (`Q-ADR-XX` with status `QUARANTINED`)
   - `## AC -> Verification Commands Mapping`
2. `stories/<story_id>/handoff.yaml`:
   - 100% adherent to `templates/handoff.schema.yaml`, mentally validated against `allowed_files` overlap between phases and `max_retries: 3`.
