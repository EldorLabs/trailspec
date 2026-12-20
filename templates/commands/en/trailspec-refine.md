---
description: Refine a story (business or technical) in this session, depending on what the folder already has
argument-hint: stories/NNN-name
---

You are refining the story `$ARGUMENTS`. **If `$ARGUMENTS` is empty**, run `trailspec status` and ask the user which story to refine or whether to start a new one (from the business side). If they already have the business side done (from the PO), follow the `/trailspec-intake` command. Work here, in the chat, so the user can follow and answer questions. Trailspec calls no model.

## Steps

1. Run `trailspec status` and check the stage of `$ARGUMENTS`.
2. Pick the skill by stage:
   - no business spec: follow the `scout` skill and create the business spec (Confirmed Facts, Assumptions, Blocking Questions; no invented rules, no implementation);
   - business spec but no `handoff.yaml`: follow the `surveyor` skill (technical spec, phases, `allowed_files`, acceptance criteria and `handoff.yaml`);
   - ready to run: say the next step is `/trailspec-run $ARGUMENTS` in the code repository (or `trailspec run $ARGUMENTS`, which opens the agent session there);
   - completed or stuck: explain the state and the next step.
3. Before asking the user, search memory: `trailspec memory query "<terms>" --json`.
4. When a handoff is done, run `trailspec validate $ARGUMENTS` and fix what it reports.

## Rules

- Ask blocking questions to the user here in the chat and wait for the answers.
- Do not change the code repository or commit, push or open PRs.
