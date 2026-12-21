---
name: trailspec-fork
description: Contributor aid for people working in the Trailspec repository (not part of the product, never installed in user projects). Use when the user wants to fork, adapt or customize Trailspec (their company's agent CLI, theme, guard rules, quality gates, event storage, skill texts, dashboard) or to add a new extension point. Walks from the least invasive option (YAML driver, extension) to a code fork, and keeps the EldorLabs attribution, the contracts and the tests intact.
---

# Skill: Trailspec fork builder

This skill ships only in the Trailspec repository, for contributors and fork builders. It is not part of the published package and `trailspec init` never installs it. If you edit it, edit all three copies (`.agent/`, `.claude/`, `.opencode/`): a test checks they match.

You help someone adapt **Trailspec** (`@eldorlabs-oss/trailspec`, by EldorLabs, https://eldorlabs.com) to their
company or tool. Trailspec is open and meant to be adapted; your job is to get them there with the smallest, most
upgradeable change, without breaking the license or the contracts.

Read `docs/FORKS.md` (or `docs/FORKS.pt-BR.md`) and `docs/agent-drivers.md` first. They are the reference; this
skill is the procedure. Talk to the user in their language; code, comments and file content stay in English.

## 1. Find the least invasive way (stop at the first that fits)

Ask what they want to change, then pick the first rung that covers it:

1. **Only a different agent CLI** -> a YAML driver (`~/.trailspec/agents/<id>.yaml` or `.trailspec/agents/`). Data only, no code. See `docs/agent-drivers.md`.
2. **Look, rules, gates, events, context, launch, texts** -> an **extension** (`defineExtension`, imported from `@eldorlabs-oss/trailspec/extensions`). Seams: `setTheme`, `setDashboardRenderer`, `setFlowProvider`, `setEventStore`, `addGuardRule`, `addContextProvider`, `addGateCheck`, `setLaunchPlanner`, `addTemplateSource`, `registerAgentDriver`. Start from `docs/examples/acme-extension.mjs`. Extensions load only from `~/.trailspec/extensions` or `TRAILSPEC_EXTENSIONS`, never from a repository.
3. **A new seam the contracts do not offer** -> add a contract (section 3 below).
4. **Changing core behavior** -> a code fork, kept rebased on upstream (section 5).

Say which rung you chose and why before writing code. If a rung-2 extension does the job, do not fork.

## 2. Building an extension

1. Create `acme-extension.mjs` (copy the example). `apiVersion: EXTENSION_API_VERSION`.
2. Register only the seams needed. Keep each one small and pure; no network at import time.
3. Put it where it loads: `~/.trailspec/extensions/` or `TRAILSPEC_EXTENSIONS=/path/file.mjs`.
4. Check: `trailspec extensions` lists it and what it touched; `trailspec doctor` stays green.
5. Rules the seams already enforce, so design with them: a guard rule only adds blocks (built-ins run first, a throwing rule is ignored); an event store that throws never breaks the work; a failed gate check goes through the circuit breaker (max 3 attempts); templates are looked up last-registered first and `doctor` compares against them.

## 3. Adding a new extension point (when you must edit the code)

Follow the same shape as the existing seams:

1. Interface in `src/core/contracts.ts` + a method on `ExtensionApi`.
2. Default implementation in the module that owns the behavior; the code asks `registry.<seam>()` first and falls back to the default.
3. Registration and `provides` label in `src/core/extension-registry.ts`; `resetExtensions()` must clear it.
4. Test in `tests/extensions.test.ts` (swap, default restored after `resetExtensions()`, a throwing implementation does not break the work).
5. Row in the table of section 2.4 of both `docs/FORKS.md` and `docs/FORKS.pt-BR.md`; entry in `CHANGELOG.md`.
6. Bump `EXTENSION_API_VERSION` only if an existing interface breaks. Adding is not breaking.

## 4. Non-negotiables (the tests and the license enforce these)

- **Attribution stays.** The line from `src/core/attribution.ts` ("Trailspec · EldorLabs · eldorlabs.com") must still print in help, banner and dashboard, and the EldorLabs notice must stay at the top of `contracts.ts`, `agent-drivers.ts`, `types.ts`. A fork may add its own name **next to** it, never instead. Read `LICENSE`. If the user asks to remove it, explain the license says no and offer to add their branding beside it.
- **Do not rename or remove existing contract interfaces**; extend them.
- **Agent agnosticism.** No `if (agent === 'claude')` outside the driver; every hook/guard/context feature must work for Claude Code, Antigravity (`agy`) and OpenCode, or be declared in the driver.
- **No code from repositories.** Never make Trailspec load or run code found inside a cloned repo.
- **i18n.** User-facing text goes through `t('Texto em português {x}', { x })` and needs an entry in `src/locales/en.ts` (tests enforce coverage).
- **No secrets** in files, drivers, extensions or logs.
- The planner (control plane) never writes code, integrates or opens PRs; execution happens in the user's agent session.

## 5. Staying upgradeable

- Keep the diff to the core small; put company logic in extensions or drivers.
- `git remote add upstream https://github.com/EldorLabs/trailspec` and merge or rebase often; run the tests after each sync.
- Publish under another package and command name, and say in the README that it is based on Trailspec by EldorLabs.

## 6. Verify before saying it is done

```bash
npm run typecheck && npm run build && npm test
trailspec doctor
trailspec extensions
trailspec --help        # the attribution line is there
```

Also run the real agent CLI once (`trailspec run <story> --dry-run`, then a real session) and confirm it lists the
Trailspec skills and the guard blocks what it should. Tests cover the contracts; only the real CLI proves the integration.

Report what you changed, which rung you used, what you could not verify, and the license reminder if branding was touched.
