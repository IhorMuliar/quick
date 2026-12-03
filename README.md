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
| `store.js` | The note in IndexedDB: save rules, versions, pruning (the only delete), wipe guard, editor lock. |
| `crypto.js` | PBKDF2 → HKDF keys, AES-GCM envelope with padding. The only thing that leaves the phone is `seal()`'s output. |
| `sync.js` | Upload timing, launch check (fast-forward / conflict / rollback), `Quick-Keep`, restore. |
| `config.js` | `BACKUP_URL`, `TOP_ARROW`, source links. |
| `history.html`, `history.js` | Old versions (phone and backup), read-only preview, «Вернуть эту версию». Not linked from the app. |
| `check.html`, `check.js` | «Как проверить, что читать можете только вы». Not linked; `check.html#<id>` fills in the «Посмотреть копию» link. |
| `sw.js` | Offline start: cache-first for the app's own files only; never touches other origins. |
| `manifest.webmanifest`, `icons/` | Name «Quick»; icon is the "lines on a page" icon from Draft (`draft/design/icons/icon-1.png`, resized). |
| `test/`, `package.json` | Dev only, never served. |

## Tests

```sh
cd app && npm install && npm test
```

Node 22+. `fake-indexeddb` stands in for IndexedDB, Node's WebCrypto for the
browser's, and `test/helpers.js` has a mock of the Worker that follows the
contract. Covers the storage-design test plan for the client: every copy kind,
aborted copies, pruning, wipe guard, read-only until load, failed open, lock;
the crypto test vector (checked against an independent `node:crypto`
derivation), tamper/AAD/wrong password, padding, Russian round-trip; debounce,
20 s cadence, hide flush, offline back-off, every launch branch including
rollback, 404 never creates, `Quick-Keep`, key loss; that every request carries
only padded ciphertext; and static checks of the CSP, service worker and icons.
A mutation run (23 deliberate breaks of these rules) was caught by the tests.

## Deploy

1. **Backup URL, two places.** Set `BACKUP_URL` in `app/config.js`, and put the
   same origin in the CSP `connect-src` of `app/index.html` and
   `app/history.html`. `npm test` fails if they disagree.
2. **Pages.** Repository Settings → Pages → Source: GitHub Actions.
   `.github/workflows/pages.yml` publishes `app/` unchanged (minus tests) to
   https://ihormuliar.github.io/quick/. All paths are relative.
3. **Updates.** Bump `CACHE` in `app/sw.js` with every change to a file in
   `app/`, or phones keep the old copy. The new version is used after the app
   is fully closed and reopened.
4. **Worker.** Its CORS must allow `https://ihormuliar.github.io`. Ids are 32
   lowercase hex characters, write tokens 64; the head's key comes back in
   `Quick-Key`.
5. **Real iPhone checks** (storage-design §7) cannot be automated: `persist()`,
   kill mid-typing, reboot, password save and autofill under the CSP, CryptoKey
   after relaunch, upload on app switch and lock, offline launch, delete and
   re-add the icon then restore, Safari tab, second icon, PBKDF2 under 3 s,
   iCloud restore.

## Accepted limits

From [storage-design.md §8](docs/storage-design.md), plus what this build adds:

- **Lost typing:** whatever came after the last upload, on icon deletion, phone loss or a WebKit wipe.
- **No background backup; the phone copy is plaintext.**
- **Password strength alone protects the backup**, and the constant salt allows Quick-specific precomputation.
- **Metadata is visible:** id, times, size bucket, IP, user agent, the "big deletion" bit.
- **Forgotten password plus lost phone** loses the backup.
- **No merge:** devices keep each other's text as versions.
- **Pruning:** text typed and deleted within 5 minutes is not kept.
- **Updates are trusted:** a malicious or hijacked update (Pages push, service worker) could read the phone copy; CSP cannot stop that. Changes are public, with dates.
- **CSP uses `'self'`, not hashes**, for scripts and styles (see below). `'self'` is all of `ihormuliar.github.io`, i.e. every Pages site of that account.
- **Password cannot be changed.** A new chain means a fresh setup.

## Differences from the design docs

- `script-src 'self'; style-src 'self'` instead of `'sha256-…'`: the app is a few
  modules so tests can import them, and hash-matching of external scripts is
  not something WebKit can be relied on for. No inline script or style exists
  (a test checks).
- Setup has a second «Ещё раз» password field (storage-design §2); the mockup
  shows one. iOS fills both with its suggested password.
- check.html says «несколько небольших файлов» instead of «один небольшой файл».
- The `#status` facts (last backup, `persisted()`, the `/look` link) are on history.html.
