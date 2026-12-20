---
description: Take a business story that is already written (e.g. by the PO), store it in the Trailspec standard and go on to technical refinement
argument-hint: stories/NNN-name (optional)
---

You are receiving a business story that **was already refined by whoever owns the business** (a PO, for example), outside Trailspec. Do not redo the business side: store it in the standard, memorize it and go on to technical refinement. Work here, in the chat. Trailspec calls no model.

## Steps

1. **Find the source.**
   - With `$ARGUMENTS`: the story folder already exists and the original document is in `fonte/` (do not change that file).
   - Without an argument: ask the user for the document (a path or pasted text) and the title. Run `trailspec intake --title "<title>" --no-launch` (or `trailspec intake <file> --no-launch`) to create the folder, and save pasted text to `<folder>/fonte/original.md`.
2. **Write `spec-negocio.md`** in the story folder, following the `scout` skill structure (frontmatter with `story_id`, `title`, `status`, `updated_at`; Confirmed Facts, Assumptions and Blocking Questions sections; acceptance criteria):
   - Everything the source states goes in as a **Confirmed Fact**, as faithful to the text as possible, with the reference `(fonte/<file>)`. Keep the PO's rules, examples and acceptance criteria as they are.
   - **Do not invent** rules or fill gaps. What the source leaves undefined and is needed for technical refinement becomes a **Blocking Question**; what is merely likely becomes an **Assumption** to confirm. Do not turn missing detail into a blocker for nothing: block only what prevents deterministic acceptance criteria.
   - Implementation details the PO wrote (tables, endpoints, libraries) are **not discarded**: put them in a "Notes for technical refinement" section for the `surveyor` to consider.
   - Before asking anything, search: `trailspec memory query "<terms>" --json`, `constitution.md`, ADRs.
   - `status: "ready-for-tech"` if there are no Blocking Questions; otherwise `status: "blocked"`.
3. **Memorize:** run `trailspec memory index`.
4. **If there are Blocking Questions:** show them to the user (who takes them to the PO if needed), wait for the answers, move them into Confirmed Facts and release the status.
5. **Follow the flow:** with the spec released, continue **in this same session** with the `surveyor` skill: create `spec-tecnica.md` and `handoff.yaml`, and run `trailspec validate <folder>`.
6. When done, state the next step: `trailspec run <folder>` in the code repository.

## Rules

- The PO's document is the source of truth for the business side: do not disagree with it or rewrite its meaning; raise conflicts as a question.
- Do not read or change the code repository for this step; questions about what exists today go to the `surveyor`.
- Do not commit, push or open PRs.
