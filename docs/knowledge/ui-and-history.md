---
type: Decision
title: One sheet, Draft's icon, hidden version history and an honest check page
description: One continuous sheet with two arrows; the icon is Draft's lines-on-a-page; old versions are reachable only through the hidden history.html (hold the top arrow for about a second, or tap the conflict line); check.html explains how to verify privacy and admits updates cannot be vetoed.
tags: [ui, history, privacy]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: ui
    resource: design/ui-spec.md
  - id: readme
    resource: README.md
  - id: design
    resource: docs/storage-design.md
---

# One sheet, Draft's icon, hidden version history and an honest check page

- **One continuous clean sheet** named Quick; arrows always visible; top ⌄ goes to the end, bottom ⌃ to the start (one constant, `TOP_ARROW` in `app/config.js`, swaps them). With the keyboard closed an arrow only scrolls; with it open it also moves the caret.[^ui]
- **Icon:** the "lines on a page" icon from Draft, resized.[^readme]
- **Old versions only in `history.html`**, not linked: hold the top arrow for about a second, or tap the conflict line. It lists versions on the phone and in the copy, previews read-only, restoring appends and never replaces, and shows the first bytes of the backup as the server sends them.[^design][^readme]
- **`check.html`** explains how she can verify that only she can read the notes, links only to the code and its history, and is honest that a malicious update cannot be vetoed (see [hosting](/hosting-and-openness.md)).[^readme][^design]

[^ui]: design/ui-spec.md
[^readme]: README.md
[^design]: docs/storage-design.md
