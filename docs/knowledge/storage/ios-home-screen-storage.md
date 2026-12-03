---
type: Finding
title: How iOS treats a home-screen web app's storage
description: A home-screen web app's storage is separate from Safari's, exempt from Safari's 7-day deletion of idle site data, deleted with the icon, and has no background sync; this is why Quick keeps an encrypted backup and uploads on app switch and lock.
tags: [ios, storage, pwa]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: design
    resource: docs/storage-design.md
    title: "Section 1 (persist, Safari tab, second icon) and section 8 (lost typing)"
  - id: owner
    resource: "Design session between owner and agent, 2026-11; no external link was recorded"
---

# How iOS treats a home-screen web app's storage

- Its storage is **separate from Safari's**: a Safari tab and the icon do not share the note, and a second icon is a second device.[^design]
- It is **exempt from Safari's 7-day deletion** of idle site data, which is why only the icon is supported and a Safari tab shows just the install hint.[^owner][^design]
- It is **deleted together with the icon**: deleting and re-adding it needs a restore from the backup.[^owner][^design]
- There is **no background sync**: typing after the last upload is lost if the icon is deleted, the phone is lost or WebKit wipes the store. Hence uploads on app switch and lock, and `persist()` on each launch.[^design]

Whether these still hold on a given iOS version is checked on a real phone; the list is in the [runbook](/runbook-test-deploy.md).

[^design]: Section 1 (persist, Safari tab, second icon) and section 8 (lost typing)
[^owner]: Design session between owner and agent, 2026-11; no external link was recorded
