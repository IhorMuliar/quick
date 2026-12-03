---
type: Decision
title: Static files on a public repo, served from Quick's own origin
description: No framework and no third-party runtime code; the repo IhorMuliar/quick is public on GitHub Pages so served files can be compared with commits, on its own origin https://quick.oakline.me so no other Pages project can read her phone storage.
tags: [hosting, privacy, pages]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: readme
    resource: README.md
  - id: design
    resource: docs/storage-design.md
  - id: wf
    resource: .github/workflows/pages.yml
  - id: owner
    resource: "Owner's brief to the agent (the Quick app)"
---

# Static files on a public repo, served from Quick's own origin

- **Static files, no framework, no third-party runtime code, no build step.** The whole client is in `app/` and can be read in one sitting, which is what makes "only you can read this" checkable.[^readme]
- **Public repo `IhorMuliar/quick` on GitHub Pages.** The served files can be compared byte for byte with `git show <commit>:app/<file>`; the workflow publishes `app/` unchanged.[^wf]
- **Own origin `https://quick.oakline.me`** (a CNAME in the Cloudflare zone `oakline.me`, DNS only, pointing to `ihormuliar.github.io`). On the shared `ihormuliar.github.io` origin any other Pages project could read her phone storage. The Worker's CORS allows exactly this origin.[^design][^readme]
- **Updates cannot be vetoed.** A hijacked or malicious update could read the plain phone copy and CSP cannot stop it. The honest answer is public, dated history, stated on the [check page](/ui-and-history.md).[^design]
- **The CSP uses `'self'` for scripts and styles**, not hashes: the app is several modules so tests can import them.[^readme]

[^readme]: README.md
[^design]: docs/storage-design.md
[^wf]: .github/workflows/pages.yml
