---
type: Rule
title: When a fix round on rare edge cases causes regressions, ship the last reviewed behaviour
description: If fixing rare edge cases in a review round introduces regressions, ship the last reviewed behaviour and record the cases as accepted limits.
tags: [rule]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: owner
    resource: "Owner's brief and instructions to the agent, 2026-11 to 2026-12"
---

# When a fix round on rare edge cases causes regressions, ship the last reviewed behaviour

Revert the fix round and ship the behaviour that was last reviewed; write the unfixed cases down as [accepted limits](/storage/accepted-limits.md).[^owner]

**Why:** each extra round on edge cases in storage code risked new data-loss bugs worse than the rare cases it fixed, so a reviewed behaviour with honest limits is safer than unreviewed fixes.

[^owner]: Owner's brief and instructions to the agent, 2026-11 to 2026-12
