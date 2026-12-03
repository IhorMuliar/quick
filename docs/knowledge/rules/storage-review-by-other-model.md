---
type: Rule
title: Storage changes get a review from a different model family before they ship
description: Any change to storage, crypto or sync is reviewed by a model from a different family than the author before it ships.
tags: [rule]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: owner
    resource: "Owner's brief and instructions to the agent, 2026-11 to 2026-12"
---

# Storage changes get a review from a different model family before they ship

Have a model from another family than the author review the diff (GPT via Codex was used: four rounds on Quick) before it ships.[^owner]

**Why:** the only user once lost everything; the same kind of review found data-loss paths the author's tests missed on Draft. See Draft's rule (`~/Projects/draft/docs/knowledge/rules/storage-review-by-other-model.md`) for the evidence.

[^owner]: Owner's brief and instructions to the agent, 2026-11 to 2026-12
