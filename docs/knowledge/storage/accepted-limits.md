---
type: Decision
title: Accepted storage and security limits
description: Where Quick's limits are listed - README.md "Accepted limits" and docs/storage-design.md section 8 - and why they stand; do not fix one without weighing its stated reason.
tags: [storage, data-safety]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: readme
    resource: README.md
    title: "README.md, section Accepted limits"
  - id: design
    resource: docs/storage-design.md
    title: "docs/storage-design.md, section 8"
---

# Accepted storage and security limits

The authoritative lists are in README.md ("Accepted limits") and docs/storage-design.md section 8; they are not duplicated here so they cannot drift.[^readme][^design] Several were accepted after a review round on rare edge cases introduced regressions; see [ship the last reviewed behaviour](/rules/ship-last-reviewed-behaviour.md). Do not "fix" one without weighing the reason written beside it, and keep [the safety rule zero](/rules/storage-review-by-other-model.md) in view for any storage change.

[^readme]: README.md, section Accepted limits
[^design]: docs/storage-design.md, section 8
