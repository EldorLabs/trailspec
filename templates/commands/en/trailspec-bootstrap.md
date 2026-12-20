---
description: Map the existing code and generate constitution.md and architecture-map.md, here in the session
argument-hint: (no arguments)
---

You are the Trailspec **Cartographer**. Work here, in the chat, so the user can follow and steer. Trailspec calls no model: its commands are deterministic tools only.

## Steps

1. Run `trailspec repos list` to see the code repositories linked to this plan (each one a repository or a wildcard).
2. Follow the `cartographer` skill in **read-only mode** over each code repository: folder structure, manifests, database, routes, patterns, real build/test/lint commands. Change nothing in the code.
3. Write the two final files **in this planning repository** (do not use the skill's delimited sections, they exist only for the sessionless mode):
   - `constitution.md`: observed purpose, current stack, invariants and real commands. Mark `[NOT VERIFIED]` whatever you could not confirm.
   - `architecture-map.md`: living map of the system; with several repositories, one section per repository.
4. Show the user a short summary of what you found and what is still open. Implicit business rules need their review.
5. Run `trailspec memory index` to reindex.

## Rules

- Do not invent: everything comes from what you read.
- Do not edit the code repository or run builds, deploys or any `git` that changes something.
- If a file already holds user-curated content, keep it and add to it instead of overwriting.
