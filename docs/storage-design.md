# Quick: storage and security design

Rule zero: **never destroy unaccounted bytes.**

## 1. Local storage (IndexedDB `quick`)

- `note`: `current` = `{text, savedAt}`.
- `versions`: `{at, kind, text}`. Kinds: `before`, `outside`, `version`, `daily`, `remote`, `conflict`, `recovery`.
- `meta`: `key` = `{encKey (non-extractable CryptoKey), id, writeToken, device}`; `sync` = `{lastServerKey, syncedText, syncedAt, syncedTextAt, dirty, lastOkAt, pendingConflicts, lookupPending}`. `syncedAt` is the greatest sealed `savedAt` synced so far (the order floor); `syncedTextAt` is the one sealed with `syncedText` itself, `null` if unknown.

Each save is **one transaction**, so any failed copy (or any exception) aborts the overwrite. Transactions that write `note` ask for `durability: "strict"`.
1. `current` differs from this context's baseline (the text it last read or wrote): copy it as `outside`.
2. New text is blank, or under half of non-blank old text: copy old as `before`.
3. Newest `version` is ≥ 5 min old, missing or future-dated: copy old as `version`, unless blank or identical.
4. First save of the day: copy old as `daily`.
5. Write `current`, then set the baseline.

**Rules:**
- **Load before write.** The editor stays read-only until loaded. A failed open shows «Не удалось открыть заметку» and writes nothing. Only a successful read of `undefined` means empty.
- **Wipe guard.** `current` missing but `versions`/`meta` present: show the newest version and never write blank. Nothing is uploaded while `current` is missing; the launch check first writes it back (only if still missing), fail-closed: the backup's head only if its sealed `savedAt` and `syncedAt` are both numbers and the head's is not smaller; else `syncedText`, else the newest version, and only then the head. An unknown `syncedAt` stays unknown (never 0) through every later sync. In the same transaction every candidate not chosen is kept: the head as `conflict`, `syncedText` and a prunable newest version as `recovery`; a `recovery` text already kept is not added again.
- **Saving.** Save on every `input`, serialized. Flush on hidden/`pagehide` saves only typing, never text that was merely shown. Opening never writes; nothing replaces unsaved typing. A failed save keeps the text on screen, shows the grey line «Не удалось сохранить заметку…» and retries on the next input, flush and every 5 s. Leaving for history.html makes the editor read-only, saves what is on screen and waits for the commit, reads the screen again after each commit and again after the upload, and goes only when the screen equals what committed; on any failure the editor stays, writable, with the grey line.
- **Pruning** is the only delete. It runs right after a new `version`/`daily`/`recovery` is written and is skipped while any of that kind is future-dated. Per kind it keeps the newest 100 `version`/30 `daily`, and of those only as many as fit 4 million characters, but always the newest 5; `recovery` copies only as many as fit 4 million characters, but always the newest 3. Other kinds are never pruned.
- **Setup and restore** write `key`, `sync` and (if a copy was found) `current` in one transaction: a blank note takes the copy's text, a non-blank one stays and the copy's text is kept as `conflict`. A lookup completed later (§4) commits the same way, with `lookupPending` cleared.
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

**Setup form:** a `username` field (prefilled «Quick») and two `new-password` fields. Every password, also one in iOS's format (three groups of six letters and digits, one capital, one digit), is refused if it contains a common word (a short list incl. `password`, `пароль`, `qwerty`, `йцукен`, `1234`, also in leet or Latin-layout spelling), long repeats, 4 characters stepping by ±1 (`abcd`, `4321`) or 5 neighbouring keys of a keyboard row. Beyond that, a password in iOS's format only needs 6+ different characters (its random syllables repeat letters); any other needs 20+ characters, 10+ different ones and ~70 bits by a rough estimate (each character counts log₂ of its alphabet, except ±1 steps). Each refusal has its own plain Russian line; a refused password in iOS's format asks her to pick another suggestion. A test vector freezes the constants; the salt string is only a label and keeps its old host name.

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
- `GET /v1/n/:id[/v/:key]` returns the head (or that version) with its key in `Quick-Key`. With no readable head (only pins so far) it serves the newest unpinned version, else the newest pin, marked `Quick-Fallback: 1`; 404 only when the id has no versions, so a chain of only pins is still found. `/list` returns `{head, versions}` with keys, dates, sizes and pins (`keep` = `pinned`).
- `/look` returns plain text with the head (same fallback) in base64. This is the evidence page.

**Head and conflicts:** the head pointer moves by conditional put on its etag, retried up to 8 times, so each write reports exactly the head it replaced as `prevHead`. It only moves to strictly newer names: a write is dated no earlier than the head it replaces, and a delayed write that finds a newer head stores its body again under a newer name first. `conflict` is `prevHead ≠ null` and `Quick-Parent ≠ prevHead`, including a lost race; with no head before the write there is nothing to keep. A conflicting write is stored and becomes the head; the replaced head stays readable at `prevHead` for the client to keep.

**Auth:** the first PUT stores the token hash; later ones must match (401/403), compared with `timingSafeEqual` over 32-byte digests. Reads need only the id.

**Never overwrite**: every PUT is a new object. Before a blank or halving upload, the client uploads the previous text with `Quick-Keep`, then the new text as a normal PUT. This leaks one bit: "big deletion".

**Server prune** runs only after a successful PUT, and only when the id has a head pointer. It keeps every pin, the head and anything newer, the newest 100 unpinned, and the newest unpinned per day for 365 days. It deletes only versions older than the pointer it read, so, with the pointer moving only forward, the head never names a deleted version. It never deletes `auth` or `head`.

**Envelope:** `0x01‖IV(12)‖AES-GCM ciphertext`, with AAD = id. The plaintext is JSON `{text, savedAt, device}`, padded with spaces to max(16 KiB, next power of two). Bodies over 8 MiB get 413.

**Limits** (Rate Limiting binding, 429): 120 requests/min per IP; 10 failed write auths/min per IP, never charged to the id; 40 authenticated PUT/min per id (charged after the token matched or the claim succeeded), above the client's ceiling of 30 (2 s debounce, one in flight). A flood with a valid token can only push out today's versions: pins and earlier days' copies stay.

**CORS** allows only `https://quick.oakline.me`, the app's own origin (on shared `github.io` any Pages project could read the phone copy). Logs off.

**Server sees:** id, times, size bucket, which version is the head, IP, user agent, deletion bit.

## 4. Sync

**Upload** 2 s after the last input, every 20 s during nonstop typing, on hide (`keepalive` if ≤ 64 KiB), and at launch if `dirty`. One request in flight. On failure, back off up to 5 min; local is untouched. Never while `current` is missing, and a backup never starts with a blank note. Clearing a copy this phone has synced is uploaded, also right after a restore from a pin or a fallback (no `lastServerKey`: no parent); a blank note that never took the copy is not sent over it.

- **Order lives in the ciphertext.** Each payload's `savedAt` = max(now, `syncedAt` + 1). The server's keys and order are only shown, never trusted.
- **Big deletion** (blank or under half of the last synced text, or of the head being replaced): pin the previous text first (`Quick-Keep: 1`, no parent, never the head), then the normal PUT with the original `Quick-Parent`. Every pin is sealed with the `savedAt` of exactly the text it holds (`syncedTextAt`, or the replaced head's own; `null` if unknown, which ranks last on restore), never the new write's nor the `syncedAt` floor (which may be another text's), so a pin whose cut failed never outranks a newer head.
- **`conflict: true`** is never dropped: `prevHead` joins the queue `sync.pendingConflicts` together with the length (and blankness) of the text that replaced it, so the pin decision survives a relaunch. The queue holds each key once. Each entry is fetched and kept as `conflict` (pinned, with its own sealed `savedAt`, if ours cut it down; a pin refused as too big does not block keeping it here), never twice at once, and retried at each check; a fetch that failed (offline, server error, or its pin did not land) is also tried again within the session, 2 s doubling to a minute, long before the server could prune it. Only a key whose text is kept here (or is a 404) leaves the queue. Then «Есть другая версия, она сохранена. Нажмите, чтобы посмотреть.», which opens history.
- **413 or 400** is permanent (a body over 8 MiB is not even sent): no retries until the text changes, and at once the grey line «Заметка слишком большая для копии в интернете. На телефоне всё сохранено.»

**At launch**, show the local text at once, then fetch the head. A GET marked `Quick-Fallback: 1` served a version that is not the head: it counts as no head and is never a parent or `lastServerKey`.
- `current` missing: the wipe recovery in §1, then this check again.
- Head = `lastServerKey`: upload if dirty.
- Head's sealed `savedAt` strictly newer than `syncedAt` (if known; else only if never synced: no head key and no synced text), local unchanged, nothing typed yet: fast-forward, keeping the local text as `remote`. Fail-closed: when freshness cannot be established (a text restored from an undated pin), non-blank local text is never replaced; the head is a conflict.
- Otherwise (typed, or not newer: a rollback or a replayed old copy): **conflict**. Keep local on screen, save the head as `conflict`, upload local (pinning the head before a big cut), show the conflict line. Both remain on the server.

**Setup and restore** both derive the keys and look the id up first:
- Found: restore it (§1, one transaction), even from the setup form. Unreadable: «Копию найти удалось, а прочитать — нет. Ничего не изменено.»
- 404 on restore: «Пароль не подошёл…» and «Начать заново, с новым паролем», which leads to the setup form and its confirm field. Restore never creates.
- Found means the newest sealed text: the client reads `/list` and decrypts the head plus the newest 5 unpinned and 5 pinned versions, and takes the greatest sealed `savedAt` (ties: the head, then unpinned, then a pin), so a replayed old head is not restored. The others stay in the copy, on history.html. No head but versions (or only pins): restored from those. Only the head's key becomes `lastServerKey`; a version restored from anything else (a pin, a fallback) leaves it null, so the next PUT names no parent.
- No versions on setup: a new chain. A lookup that fails (offline, server error) is not "no copy": setup keeps the key with `lookupPending`, she can type and every save lands, but no PUT is sent until a check completes the lookup; a copy found then is taken as above, and only "no versions" starts the chain. Versions that cannot be read still mean a copy exists: the lookup stays pending (no PUT), is retried with back-off, and the grey line says «Копию в интернете найти удалось, а прочитать — нет. Ничего не изменено, на телефоне всё сохранено.»

**Offline:** everything local works, but launching offline needs a tiny public `sw.js` caching the app's files; its cache name is a hash of them. After 3 days without a backup, a notice appears.

**`history.html` (required):** opened by holding the top arrow for a second, or by tapping the conflict line. Lists versions on the phone and in the copy (head, pins). Restoring **appends**, never replaces: on the phone it is a normal save that always keeps the current text as a version, then a normal upload; with only the copy (Safari), the old head is pinned before a big cut and the new text goes on top with the head as parent (none after a `Quick-Fallback` GET).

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
- history.html, after unlocking, shows the first bytes of the copy exactly as fetched; the R2 objects in the Cloudflare dashboard show the same gibberish. No page builds a link with her id.
- The served page's `shasum` matches `git show <commit>:index.html`.
- Safari Web Inspector shows only Worker requests.
- A wrong password finds nothing.

**CSP** (first in `<head>`):
`default-src 'none'; script-src 'sha256-…'; style-src 'sha256-…'; connect-src https://quick-backup.<acct>.workers.dev; img-src data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'`, plus `referrer no-referrer`.

## 7. Tests

**Automated** (fake-indexeddb, Node WebCrypto, Miniflare; injected clock/fetch):
- Local: read-only until load; failed open writes nothing; every copy kind; aborted copy keeps `current`; prune limits; wipe guard; opening writes nothing; typing never replaced; lock.
- Crypto: test vector; tamper/AAD/wrong password fail; padding; Russian round-trip.
- Worker: no overwrite, auth (timing-safe), prune, pins never head or pruned, conflict flag under parallel PUTs, a delayed PUT never leaves the head on a pruned version, a pins-only chain is found, 413, each 429 limit (a lost claim costs the id nothing), flood retention, CORS, `/look`.
- Sync: debounce, hide flush, offline retry, every launch branch including rollback, 404 never creates, `Quick-Keep`, key loss; a failed save blocks leaving for history, also of typing that arrived during the save; two unread conflicts both kept and pinned after a relaunch, a failed conflict fetch retried without a check, one queue entry per key; fail-closed wipe recovery, unknown `syncedAt` kept unknown, `recovery` deduplicated and bounded; no PUT before a setup lookup completes, nor after one that finds only unreadable versions; restore by greatest sealed `savedAt`, from versions without a head, never trusting a `Quick-Fallback` or pin key as parent, pins sealed with their own text's `savedAt` (never one borrowed from another text); a clear after a pins-only restore uploaded, a blank note that never took the copy not; a text restored from an undated pin never replaced by a later head; word and pattern checks on passwords in iOS's format, with seeded random iOS suggestions passing.
- A mutation run as in Note.

**Real iPhone:** `persist()`; kill mid-typing; reboot; password save and autofill under the CSP; CryptoKey after relaunch; upload on app switch and lock; offline launch; delete and re-add the icon, then restore; Safari tab; second icon; PBKDF2 under 3 s; iCloud restore.

## 8. Accepted limits

- **Lost typing:** whatever came after the last upload, on icon deletion, phone loss or a WebKit wipe.
- **No background backup; the phone copy is plaintext.**
- **Password strength alone protects the backup**, and the constant salt allows Quick-specific precomputation. The checks only stop obvious passwords: a passphrase she chose herself (or one typed in iOS's format) can still fall to a determined guesser with good word lists. iOS's suggested password is the safe choice, and the setup form says so.
- **Metadata is visible** (§3).
- **Forgotten password plus lost phone** loses the backup.
- **No merge:** devices keep each other's text as versions.
- **Pruning:** text typed and deleted within 5 minutes is not kept, and local history is capped by size (§1).
- **Over-size note:** sealed JSON over 4 MiB pads past 8 MiB and is not backed up (§4); no chunking, her notes are short.
- **A 413/400 refusal is remembered only until relaunch:** a relaunch tries the same text once more (and is refused again) before the grey line returns.
- **A random iOS suggestion is sometimes refused:** about 1 in 900 happens to contain a common word or a run (`nadmin`, `gocdef`) and gets the line asking her to pick another suggestion.
- **A copy that cannot be read blocks the backup** after a setup whose lookup was deferred: nothing is uploaded over it until it can be read (or she starts over with a new password). The phone keeps everything.
- **Old `recovery` copies go** once the kind is over 4 million characters; the newest 3 always stay.
- **Ordering trusts each device's clock** (`savedAt`): a device whose clock is behind causes a conflict, never a loss.
- **An undated copy cannot be ordered:** after restoring a text with no sealed `savedAt` (an undated pin), every different head is a conflict (both kept), never taken over; and a pin whose text's date is unknown ranks last on restore (it stays in the copy, on history.html).
