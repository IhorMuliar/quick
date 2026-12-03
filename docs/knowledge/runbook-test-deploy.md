---
type: Runbook
title: Test, deploy the Worker, deploy the app
description: App tests with npm test; Worker tests need npx npm@11 install first; the Worker ships with wrangler deploy (bucket management goes through the dashboard); the app ships by pushing master, where the Pages workflow runs tests then publishes app/.
tags: [test, deploy, cloudflare, pages]
status: stable
generated: { by: claude-code/sonnet-5.5, at: "2026-12-03T12:00:00Z" }
sources:
  - id: readme
    resource: README.md
  - id: worker
    resource: worker/README.md
  - id: wf
    resource: .github/workflows/pages.yml
  - id: config
    resource: app/config.js
---

# Test, deploy the Worker, deploy the app

**Test the app.** `cd app && npm install && npm test` (Node 22+).[^readme]

**Test the Worker.** `cd worker && npx npm@11 install`, then `npm test`; npm 10.9 crashes resolving vitest 4. It runs in workerd with a local R2.[^worker]

**Deploy the Worker.** `npx wrangler deploy` from `worker/` after a one-time `npx wrangler login`. Wrangler's OAuth login lacks the R2 scope, so the bucket `quick-backup` is managed in the Cloudflare dashboard, driven through cuttle. Its CORS must allow exactly https://quick.oakline.me.[^worker][^readme]

**Deploy the app.** Push `master`: the Pages workflow runs `npm ci && npm test`, refuses any placeholder, and publishes `app/` (minus tests) to https://quick.oakline.me/.[^wf]
- `BACKUP_URL` in `app/config.js` is the single source of truth; the CSP `connect-src` in `index.html` and `history.html` mirrors its origin, and `npm test` fails if they differ.[^config]
- The service-worker cache name `CACHE` in `app/sw.js` is a hash of the shipped files; the tests fail until it matches and print the value to paste. Phones pick up a new version after the app is fully closed and reopened.[^readme]
- Checks that need a real iPhone are listed in README.md ("Deploy", item 5).[^readme]

[^readme]: README.md
[^worker]: worker/README.md
[^wf]: .github/workflows/pages.yml
[^config]: app/config.js
