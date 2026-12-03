# Quick: storage and security design

Rule zero: **never destroy unaccounted bytes.**

## 1. Local storage (IndexedDB `quick`)

- `note`: `current` = `{text, savedAt}`.
- `versions`: `{at, kind, text}`. Kinds: `before`, `outside`, `version`, `daily`, `remote`, `conflict`.
- `meta`: `key` = `{encKey (non-extractable CryptoKey), id, writeToken}`; `sync` = `{lastServerKey, syncedText, dirty, lastOkAt}`.

Each save is **one transaction**, so any failed copy aborts the overwrite:
1. `current` differs from this context's baseline (the text it last read or wrote): copy it as `outside`.
2. New text is blank, or under half of non-blank old text: copy old as `before`.
3. Newest `version` is ≥ 5 min old, missing or future-dated: copy old as `version`, unless blank or identical.
4. First save of the day: copy old as `daily`.
5. Write `current`, then set the baseline.

**Rules:**
- **Load before write.** The editor stays read-only until loaded. A failed open shows «Не удалось открыть заметку» and writes nothing. Only a successful read of `undefined` means empty.
- **Wipe guard.** `current` missing but `versions`/`meta` present: load the newest version and never write blank.
- **Saving.** Save on every `input`, serialized. Flush on hidden/`pagehide`. Opening never writes; nothing replaces unsaved typing.
- **Pruning** is the only delete. It runs right after a new `version`/`daily` is written, keeps the newest 100/30, and is skipped while any is future-dated.
- **One editor per storage.** Use `navigator.locks` with `ifAvailable`. Without the lock, the note is read-only.
- **Safari tab:** only «Добавьте на экран „Домой“». A second icon is a second device.
- **`persist()`** is called each launch while `persisted()` is false, and the result is shown on `#status`.

## 2. Keys

```
master     = PBKDF2-SHA256(pw, "quick.ihormuliar.github.io/v1", 1 000 000) → 256 bits
encKey     = HKDF-SHA256(master, "quick/v1/enc")   → AES-GCM-256
id         = HKDF(master, "quick/v1/id")    → 128 bits
writeToken = HKDF(master, "quick/v1/write") → 256 bits
```

**Salt:** a per-app constant is forced, because a new phone knows only the password. So `id` lets anyone who sees it guess offline: **secrecy rests on password strength alone.** iOS's suggested password has ~71 bits, out of reach at 10⁶ rounds per guess.

**Setup form:** a `username` field (prefilled «Quick») and two `new-password` fields. Reject anything under 16 characters. A test vector freezes the constants.

**On the phone:** only `meta.key` is kept, never the password. If it is lost, backup pauses until she re-enters the password; editing continues.

## 3. Worker on R2

**R2, not KV:** KV is eventually consistent, with 1 000 free writes a day.

**Objects:**
- `n/<id>/auth` = SHA-256(writeToken).
- `n/<id>/head` = the head's key, the only object ever replaced.
- Versions: `n/<id>/v/<9999999999999−serverMs>-<random>[-k]` (newest first, unique).

**Endpoints:**
- `PUT /v1/n/:id` (`Bearer writeToken`, `Quick-Parent`) stores a version, makes it the head and returns `{key, prevHead, conflict}`.
- `PUT` with `Quick-Keep: 1` stores a **pinned** version and returns `{key, pinned: true}`. It never becomes the head, never changes it, and is never pruned.
- `GET /v1/n/:id[/v/:key]` returns the head (or that version) or 404; `/list` returns `{head, versions}` with keys, dates, sizes and pins.
- `/look` returns plain text with the head in base64. This is the evidence page.

**Head and conflicts:** the head pointer moves by conditional put on its etag, retried up to 8 times, so each write reports exactly the head it replaced as `prevHead`. `conflict` is `Quick-Parent ≠ prevHead`, including a lost race. A conflicting write is stored and becomes the head; the replaced head stays readable at `prevHead` for the client to keep.

**Auth:** the first PUT stores the token hash; later ones must match (401/403), compared with `timingSafeEqual` over 32-byte digests. Reads need only the id.

**Never overwrite**: every PUT is a new object. Before a blank or halving upload, the client uploads the previous text with `Quick-Keep`, then the new text as a normal PUT. This leaks one bit: "big deletion".

**Server prune** runs only after a successful PUT. It keeps every pin, the head, the newest 100 unpinned, and the newest unpinned per day for 365 days. It never deletes `auth` or `head`.

**Envelope:** `0x01‖IV(12)‖AES-GCM ciphertext`, with AAD = id. The plaintext is JSON `{text, savedAt, device}`, padded with spaces to max(16 KiB, next power of two). Bodies over 8 MiB get 413.

**Limits** (Rate Limiting binding, 429): 120 requests/min per IP; 10 failed write auths/min per IP, never charged to the id; 40 authenticated PUT/min per id, above the client's ceiling of 30 (2 s debounce, one in flight). A flood with a valid token can only push out today's versions: pins and earlier days' copies stay.

**CORS** allows only `https://quick.oakline.me`, the app's own origin (on shared `github.io` any Pages project could read the phone copy). Logs off.

**Server sees:** id, times, size bucket, which version is the head, IP, user agent, deletion bit.

## 4. Sync

**Upload** 2 s after the last input, every 20 s during nonstop typing, on hide (`keepalive` if ≤ 64 KiB), and at launch if `dirty`. One request in flight. On failure, back off up to 5 min; local is untouched.

**At launch**, show the local text at once, then fetch the head:
- Head = `lastServerKey`: upload if dirty.
- Head newer, local unchanged, nothing typed yet: fast-forward, keeping the local text as `remote`.
- Otherwise (typed, or the head is older, i.e. a rollback): **conflict**. Keep local on screen, save the head as `conflict`, upload local, show «Есть другая версия, она сохранена». Both remain on the server.

**New phone:** Passwords autofills.
- 404: «Копии с этим паролем нет», with «Ещё раз» or «Начать заново» (needs the confirm field). Never auto-create.
- 200: decrypt; on failure, try older versions.

**Offline:** everything local works, but launching offline needs a tiny public `sw.js` caching `index.html`. After 3 days without a backup, a notice appears.

**`#history` (required):** lists versions. Restoring **appends**, never replaces.

## 5. Passwords

- **Wrong password:** different id, so 404.
- **Forgotten:** the backup is unreadable by anyone. The phone keeps working and backing up with its stored key. The password lives in iCloud Keychain; verify that it syncs.
- **Change password: skip.** It would strand history. Fresh setup instead; old chain deleted on request.

## 6. Threat model

**Honest:** only ciphertext leaves the phone. The developer, with full server access, sees gibberish plus §3 metadata. Her iPhone generated the password. The code is public and small.

**Not claimable:**
- **A malicious or compromised update** (Pages push, service-worker update, hijacked GitHub account) could read the plain phone copy and leak it by navigation, which CSP cannot stop. She can't refuse it; it is detectable only afterwards, in public history.
- Safety from anyone holding her unlocked phone, or from backups being deleted.

**Evidence:**
- The `/look` link on `#status` and the R2 objects in the Cloudflare dashboard both show gibberish.
- The served page's `shasum` matches `git show <commit>:index.html`.
- Safari Web Inspector shows only Worker requests.
- A wrong password finds nothing.

**CSP** (first in `<head>`):
`default-src 'none'; script-src 'sha256-…'; style-src 'sha256-…'; connect-src https://quick-backup.<acct>.workers.dev; img-src data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'`, plus `referrer no-referrer`.

## 7. Tests

**Automated** (fake-indexeddb, Node WebCrypto, Miniflare; injected clock/fetch):
- Local: read-only until load; failed open writes nothing; every copy kind; aborted copy keeps `current`; prune limits; wipe guard; opening writes nothing; typing never replaced; lock.
- Crypto: test vector; tamper/AAD/wrong password fail; padding; Russian round-trip.
- Worker: no overwrite, auth (timing-safe), prune, pins never head or pruned, conflict flag under parallel PUTs, 413, each 429 limit, flood retention, CORS, `/look`.
- Sync: debounce, hide flush, offline retry, every launch branch including rollback, 404 never creates, `Quick-Keep`, key loss.
- A mutation run as in Note.

**Real iPhone:** `persist()`; kill mid-typing; reboot; password save and autofill under the CSP; CryptoKey after relaunch; upload on app switch and lock; offline launch; delete and re-add the icon, then restore; Safari tab; second icon; PBKDF2 under 3 s; iCloud restore.

## 8. Accepted limits

- **Lost typing:** whatever came after the last upload, on icon deletion, phone loss or a WebKit wipe.
- **No background backup; the phone copy is plaintext.**
- **Password strength alone protects the backup**, and the constant salt allows Quick-specific precomputation.
- **Metadata is visible** (§3).
- **Forgotten password plus lost phone** loses the backup.
- **No merge:** devices keep each other's text as versions.
- **Pruning:** text typed and deleted within 5 minutes is not kept.
