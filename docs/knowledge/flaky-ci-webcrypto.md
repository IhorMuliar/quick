---
type: Finding
title: Flaky CI came from WebCrypto finishing on a thread pool
description: Node runs WebCrypto on the libuv thread pool, so results arrive after a fixed number of event-loop turns on a slow CI runner; the test helper settle() therefore waits for in-flight crypto calls instead of counting turns.
tags: [tests, ci, crypto]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: helpers
    resource: app/test/helpers.js
---

# Flaky CI came from WebCrypto finishing on a thread pool

Tests that waited a fixed number of event-loop turns passed locally and failed on CI, because WebCrypto completes on the libuv thread pool and slower runners finish later. The fix is in `settle()` in `app/test/helpers.js`: it tracks every WebCrypto call in flight and waits for them, then for some further turns.[^helpers] New async tests must use `settle()`, never a turn count.

[^helpers]: app/test/helpers.js
