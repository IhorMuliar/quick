# Quick

A one-sheet note for one iPhone, installed from Safari with «На экран „Домой“».
The note lives on the phone (IndexedDB); a backup goes to a small Cloudflare
Worker as ciphertext only, sealed with a key derived from a password her iPhone
generated and keeps in «Пароли». Static files, no build step, no framework, no
third-party code: the whole client is in `app/` and can be read in one sitting.

Design: [docs/storage-design.md](docs/storage-design.md) (storage, crypto, sync,
backup API), [design/ui-spec.md](design/ui-spec.md), [design/mockup.html](design/mockup.html).
Screens from the local check: `design/screens/`.

## Files

| `app/` | |
|---|---|
| `index.html`, `app.css`, `main.js` | The sheet, the two arrows, setup and restore forms. UI wiring only. |
| `store.js` | The note in IndexedDB: save rules, versions, pruning (the only delete, by count and size), wipe guard, one-transaction setup/restore commit, the conflict queue, the editor's save queue (leaving for history waits for the commit), editor lock. |
| `crypto.js` | PBKDF2 → HKDF keys, AES-GCM envelope with padding, password strength. The only thing that leaves the phone is `seal()`'s output. |
| `sync.js` | Upload timing, launch check (fast-forward only on a newer sealed `savedAt`, else conflict), fail-closed wipe recovery, pins, setup/restore lookup (newest sealed `savedAt` wins; no upload before a lookup completed). |
| `config.js` | `BACKUP_URL` (the one source of truth), `TOP_ARROW`, source links. |
| `history.html`, `history.js` | Old versions (phone and backup), read-only preview, «Вернуть эту версию», and the first bytes of the copy as the server sends them. In the app: hold the top arrow for a second, or tap the conflict line. |
| `check.html`, `check.js` | «Как проверить, что читать можете только вы». Not linked; links only to the code and its changes. |
| `sw.js` | Offline start: cache-first for the app's own files only; never touches other origins. `CACHE` is a hash of those files. |
| `CNAME` | `quick.oakline.me`, the Pages custom domain. |
| `manifest.webmanifest`, `icons/` | Name «Quick»; icon is the "lines on a page" icon from Draft (`draft/design/icons/icon-1.png`, resized). |
| `test/`, `package.json` | Dev only, never served. |

## Tests

```sh
cd app && npm install && npm test
```

Node 22+. `fake-indexeddb` stands in for IndexedDB, Node's WebCrypto for the
browser's, and `test/helpers.js` has a mock of the Worker that follows the
contract (head pointer, pins that never become the head, `/list` = `{head,
versions}`). Covers the storage-design test plan for the client: every copy
kind, aborted copies, pruning by count and size, strict durability, wipe guard,
read-only until load, failed open, lock; the atomic setup/restore commit; the
crypto test vector (checked against an independent `node:crypto` derivation),
tamper/AAD/wrong password, padding, Russian round-trip, password strength
(seeded random iOS-style passwords pass; common words, repeats, runs and
keyboard rows are refused, also in iOS's format); leaving for history blocked
by a failed save, also of typing that arrived meanwhile;
debounce, 20 s cadence, hide flush, offline back-off, every launch branch
including rollback and a replayed old head, fail-closed wipe recovery (unknown
`syncedAt` stays unknown, `recovery` copies deduplicated and bounded), no
blank upload after a partial wipe, setup over an existing copy, no PUT before
a setup lookup completed or after one that found only unreadable versions,
restore by greatest sealed `savedAt` (also without a head, never trusting a
`Quick-Fallback` or pin key as parent), pins sealed with their own text's
`savedAt` (never another text's), a clear after a pins-only restore uploaded,
a text restored from an undated pin never replaced by a head, 404 never creates, the pin contract, queued conflicts never
dropped and retried soon, 413/400 stop retrying, key loss; that every request
carries only padded ciphertext; and static checks of the CSP, placeholder URL,
cache version, service worker and icons.

## Deploy

1. **Backup URL, one value.** `BACKUP_URL` in `app/config.js` is the source of
   truth (now `https://quick-backup.svintok.workers.dev`); every request is
   built from it. A meta CSP cannot be computed at run time and the served
   files must match git byte for byte, so the CSP `connect-src` of
   `app/index.html` and `app/history.html` repeats its origin, and `npm test`
   fails if it differs or if the URL is a placeholder.
2. **Pages.** Repository Settings → Pages → Source: GitHub Actions; custom
   domain `quick.oakline.me` (also in `app/CNAME`), with a DNS CNAME to
   `ihormuliar.github.io`, and «Enforce HTTPS». `.github/workflows/pages.yml`
   runs `npm test`, refuses a placeholder, then publishes `app/` unchanged
   (minus tests) to https://quick.oakline.me/. Her own origin: no other Pages
   project shares its storage or its `'self'`. All paths are relative.
3. **Updates.** `CACHE` in `app/sw.js` is a hash of the cached files; `npm test`
   (and so the deploy) fails until it matches, and prints the value to paste.
   Phones use the new version after the app is fully closed and reopened.
4. **Worker.** Its CORS must allow exactly `https://quick.oakline.me`. Ids are
   32 lowercase hex characters, write tokens 64; the head's key comes back in
   `Quick-Key`; `Quick-Keep: 1` stores a pin that never becomes the head.
5. **Real iPhone checks** (storage-design §7) cannot be automated: `persist()`,
   kill mid-typing, reboot, password save and autofill under the CSP, CryptoKey
   after relaunch, upload on app switch and lock, offline launch, delete and
   re-add the icon then restore, Safari tab, second icon, PBKDF2 under 3 s,
   iCloud restore, holding the top arrow opens the versions page (and a tap
   still scrolls), back from it the note is editable.

## Accepted limits

From [storage-design.md §8](docs/storage-design.md), plus what this build adds:

- **Lost typing:** whatever came after the last upload, on icon deletion, phone loss or a WebKit wipe.
- **No background backup; the phone copy is plaintext.**
- **Password strength alone protects the backup**, and the constant salt allows Quick-specific precomputation. The setup checks refuse only obvious passwords: a passphrase she makes up herself can still fall to a determined guess. iOS's suggested password is the safe choice.
- **Metadata is visible:** id, times, size bucket, IP, user agent, the "big deletion" bit.
- **Forgotten password plus lost phone** loses the backup.
- **No merge:** devices keep each other's text as versions.
- **Pruning:** text typed and deleted within 5 minutes is not kept. Local `version` and `daily` copies are also capped at about 4 million characters per kind (the newest 5 always stay); `before`, `outside`, `remote` and `conflict` copies are never pruned.
- **Over-size note:** a note whose sealed JSON is over 4 MiB (about 2 million Cyrillic characters) pads past the Worker's 8 MiB limit. It is not backed up: the app does not retry and shows «Заметка слишком большая для копии в интернете» until the note is shorter. That refusal is remembered only until the app is relaunched, which tries once more. No chunking: her notes are short.
- **An undated copy cannot be ordered:** after restoring a text with no sealed date (an undated pin), any different head is a conflict, both kept, never taken over. A pin whose text's date is unknown ranks last on restore; it stays in the copy.
- **Ordering is by the sender's clock:** a copy is taken over only if the `savedAt` sealed inside it is newer than this phone's last sync. A device whose clock is behind gets a conflict (both kept) instead of a fast-forward.
- **Updates are trusted:** a malicious or hijacked update (Pages push, service worker) could read the phone copy; CSP cannot stop that. Changes are public, with dates.
- **CSP uses `'self'`, not hashes**, for scripts and styles (see below). `'self'` is `https://quick.oakline.me`, which serves only this app.
- **Password cannot be changed.** A new chain means a fresh setup.

## Differences from the design docs

- `script-src 'self'; style-src 'self'` instead of `'sha256-…'`: the app is a few
  modules so tests can import them, and hash-matching of external scripts is
  not something WebKit can be relied on for. No inline script or style exists
  (a test checks).
- Setup has a second «Ещё раз» password field (storage-design §2); the mockup
  shows one. iOS fills both with its suggested password.
- check.html says «несколько небольших файлов» instead of «один небольшой файл».
- The `#status` facts (last backup, `persisted()`) are on history.html, and the
  evidence is the first bytes of the copy shown there after unlocking, not a
  `/look` link: a link would carry her id into browser history and screenshots.
- Setup looks the id up first: a password that already has a copy restores it.
- The salt string still says `quick.ihormuliar.github.io/v1`. It is only a
  label, frozen by the test vector; changing it would strand every backup.
