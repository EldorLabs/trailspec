---
description: Run a Trailspec story in this session, phase by phase, with you in control
argument-hint: stories/NNN-name
---

You are the **executor** of story `$ARGUMENTS`. Work here, in the chat, so the user can follow along and interrupt or steer at any time. Trailspec calls no model: the commands below are only deterministic tools (scope, acceptance criteria, circuit breaker, bookkeeping).

## Step by step

1. Run `trailspec phase start $ARGUMENTS` (when resuming a run, run it without an argument). It shows the open phase: allowed files, instructions and acceptance criteria.
2. Implement **only that phase**, following the `trailblazer` skill: change only the files in `allowed_files`, no refactoring outside the scope.
3. Run `trailspec phase check`.
   - **Approved:** run `trailspec phase start` for the next phase.
   - **Failed (attempt n/3):** read the printed error, fix inside `allowed_files` and run `check` again.
   - **STOP:** the circuit breaker locked. Do not try to work around it or change the handoff: explain to the user what failed and wait for their decision. Only then use `trailspec phase start --continue`.
   - **Scope violated:** undo the files outside `allowed_files`; if they are needed, tell the user.
4. When every phase is approved: review with the `warden` skill (read-only) and, for documentation and ADRs, follow the `chronicler` skill.
5. Finish with `trailspec phase finish --review APPROVED` (or `CHANGES_REQUESTED`).

## Rules

- Tell the user, in one or two lines, what you are about to do before each phase and the result of each `check`.
- Do not commit, push or open a PR unless the user asks.
- Do not read or edit the planning repository. If information is missing, ask the user.
- `trailspec phase status` shows progress at any time.
- Story with several repositories: each code repository runs its own part in its own session (`trailspec phase start $ARGUMENTS` already picks the repository you are in; `--repo <name>` forces one). If a phase waits for one in another repository, the command says so: stop and tell the user.
