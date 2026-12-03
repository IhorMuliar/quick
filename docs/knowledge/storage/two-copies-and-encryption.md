---
type: Decision
title: Two copies - plaintext on the phone, end-to-end encrypted backup
description: Copy 1 is IndexedDB on the phone (not encrypted); copy 2 is a backup sealed with keys derived from her password (PBKDF2 then HKDF) in R2 bucket quick-backup behind the Worker quick-backup; no export button, no passkeys, no password change.
tags: [storage, crypto, backup]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: design
    resource: docs/storage-design.md
  - id: readme
    resource: README.md
  - id: worker
    resource: worker/README.md
---

# Two copies - plaintext on the phone, end-to-end encrypted backup

**Copy 1: IndexedDB `quick` on the phone**, not encrypted. One transaction per save, versions kept beside the note, rule zero "never destroy unaccounted bytes".[^design]

**Copy 2: an end-to-end encrypted backup.** The key chain is PBKDF2-SHA256 (1,000,000 rounds) from her password, then HKDF into the AES-GCM key, the id and the write token. Her iPhone generates and keeps the password in its password manager. The Worker `quick-backup` (https://quick-backup.svintok.workers.dev, Cloudflare account `4ff216e2f7b77cc7273319c69aac8773`) stores only padded ciphertext in the R2 bucket `quick-backup`; it never sees the password or key and logs nothing.[^design][^worker] The salt is a per-app constant, because a new phone knows only the password, so secrecy rests on password strength alone.[^design]

**Left out on purpose:** no export button, no passkeys, no password change (a new password means a fresh setup).[^readme]

The accepted gaps are in [accepted limits](/storage/accepted-limits.md); how the Worker and Cloudflare see the data is in the Worker README.[^worker]

[^design]: docs/storage-design.md
[^worker]: worker/README.md
[^readme]: README.md
