# quick-backup Worker

The backup service for Quick. It stores encrypted envelopes that the phone made
with a key derived from her password, and hands them back. It never receives
the password or the key, never decrypts, and logs nothing. The whole service is
[`src/index.js`](src/index.js), about 330 lines with no dependencies.
Design: [`../docs/storage-design.md`](../docs/storage-design.md), section 3.

## Endpoints

`:id` is the 128-bit id as 32 lowercase hex characters. `:key` is a version
name (see below).

| Request | Answer |
|---|---|
| `PUT /v1/n/:id` | Stores the body as a new version and makes it the head: `201 {key, prevHead, conflict}`. With `Quick-Keep: 1`: stores a pinned version, head untouched: `201 {key, pinned: true}` |
| `GET /v1/n/:id` | The head's envelope (`application/octet-stream`, header `Quick-Key`). With no readable head (only pins so far) it serves the newest unpinned version, else the newest pin, and adds `Quick-Fallback: 1`. 404 only when the id has no versions |
| `GET /v1/n/:id/v/:key` | That version, or 404 |
| `GET /v1/n/:id/list` | `{head, versions: [{key, at, size, keep, pinned}]}`, newest first, pins included; `at` is server ms; `keep` and `pinned` are the same flag; `head` is a key or null |
| `GET /v1/n/:id/look` | Plain text: the head's envelope in base64, with the same fallback and headers as `GET /v1/n/:id`. The evidence page: open it in Safari and see gibberish |

PUT headers:

- `Authorization: Bearer <writeToken>`: 64 lowercase hex characters (256 bits).
  The first PUT for an id stores `SHA-256(token bytes)` as `n/<id>/auth`; later
  PUTs must match. Missing or malformed: 401. Wrong: 403. The stored hash is
  compared with `crypto.subtle.timingSafeEqual` over the 32-byte digests.
- `Quick-Parent: <key>`: the head the phone last saw; empty or absent for the
  first upload. `prevHead` is the head this write replaced (null if none) and
  `conflict` is true when there was one and it differs from `Quick-Parent`.
  With no head before the write (a new id, or only pins) `conflict` is false
  whatever `Quick-Parent` says: nothing was replaced. A conflicting write
  is stored and still becomes the head; the head it replaced stays readable
  under `prevHead`, so the phone can fetch it and keep it. Nothing is rejected
  for a conflict.
- `Quick-Keep: 1` (optional): the phone is re-uploading the previous text
  before a blank or halving save. Stored as a pinned `-k` version that never
  becomes the head, never changes it, and is never pruned. `Quick-Parent` is
  validated but otherwise ignored; the answer has no `prevHead`/`conflict`.

Body: `0x01 | IV(12) | AES-GCM ciphertext (incl. 16-byte tag)`, where the
plaintext was padded to 16 KiB or a larger power of two. So the body length
must be `29 + 2^n` with `2^n >= 16384`. Anything else (empty, truncated,
unpadded, other version byte) gets 400 and is not stored. Over 8 MiB: 413 (the
largest accepted plaintext bucket is therefore 4 MiB).

Reads need only the id. Errors are short plain text. A PUT may get 503 after
its version was stored (name collision, or the head could not be moved after
8 tries); retrying is safe and only adds a copy. A `Quick-Key` served with
`Quick-Fallback: 1` is not the head: a PUT naming it as `Quick-Parent` gets
`conflict: true` unless the id had no head at all.

### The head

`n/<id>/head` holds the head's key. A normal PUT reads the pointer, stores
its version under a name dated no earlier than that head (server ms, or the
head's ms + 1 if that is later), then replaces the pointer with a conditional
put (`onlyIf` the etag it read, or "does not exist yet"). If another write
moved the pointer in between, it re-reads and tries again, up to 8 times; if
the new head is newer than its version (the write was delayed), it first
stores the body again under a name newer than that head. Each failed try
means another write succeeded, so 8 simultaneous writers per id always
finish; the phone has one request in flight. So every write reports exactly
the head it replaced, and of two writes from the same parent only one gets
`conflict: false`. Ids written before the pointer existed use their newest
unpinned version as the head.

The pointer therefore only ever moves to a strictly newer name, and pruning
deletes only versions older than the pointer it read (below). So the head can
never name a deleted version: whatever pruning deletes is older than a head
that only moves forward. A delayed write whose first copy was pruned meanwhile
leaves only that copy's duplicate behind; its answer names the live copy.
`GET` still falls back (above) rather than 404 if the head were ever missing.

## Limits, CORS, logs

All via Cloudflare's Rate Limiting binding (`wrangler.toml`); over: 429.

- 120 requests per minute per IP, all requests.
- 10 failed write authentications (401/403) per minute per IP. Failures never
  count against an id, so junk with a wrong token cannot block her saves.
- 40 authenticated PUTs per minute per id, counted only after the token
  matched or, on a first write, after the claim succeeded (a writer that
  loses the claim race costs the id nothing). The phone uploads once per 2 s debounce with one request in flight,
  so at most 30 a minute, plus the rare pin before a big deletion.
- CORS: only `https://quick.oakline.me` (the `APP_ORIGIN` constant at the top
  of `src/index.js`). The app has its own origin because on a shared
  `github.io` origin any other Pages project could read her phone copy. A
  request carrying any other
  `Origin` gets 403 and no CORS headers. Requests with no `Origin` (opening
  `/look` in a tab, curl) are served without CORS headers. With `DEV = "1"`
  (only in `[env.dev]`) `http://localhost` and `http://localhost:<port>` are
  also allowed.
- Logs: `observability` is off in `wrangler.toml` and the code has no
  `console` calls (a test checks this).

## Storage layout in R2 (bucket `quick-backup`)

```
n/<id>/auth                                   SHA-256 of the write token, hex
n/<id>/head                                   key of the head version
n/<id>/v/<9999999999999 - serverMs>-<16 hex random>[-k]
```

Version names are 13 digits, so they sort newest first; the random part makes
them unique (`put` is also conditional on the name not existing). Every PUT
creates a new version object (a delayed one may create two); the only object
ever replaced is the `head` pointer.

## Pruning (the only delete)

Runs right after a successful PUT, for that id only:

- keep every pinned (`-k`) version, forever;
- keep the head and every version newer than it (a write still moving the
  pointer), and the version just written;
- keep the newest 100 unpinned versions;
- keep the newest unpinned version of each UTC day, for days within the last
  365 days;
- delete the rest of the unpinned versions.

It is skipped entirely while any version is dated later than the server's
now, and while the id has no head pointer (only pins, or written before the
pointer existed). It reads the pointer first and deletes only versions older
than it.
It never touches `n/<id>/auth`, `n/<id>/head` or any name that does not match
the version pattern exactly. A failed prune does not fail the PUT.

A flood with a valid token (a buggy or stolen client) can push today's earlier
versions out of the newest 100, at most 40 a minute. It cannot remove pins or
the copies of earlier days: versions are dated by the server, so nothing new
can become an earlier day's newest. The cost is that pins are never reclaimed.

## Choices where the design doc is open

- Encodings: id and write token are lowercase hex; the auth hash is over the
  token's 32 raw bytes.
- The head's key is returned in a `Quick-Key` header (exposed to CORS).
- `/list` and `/look` are sub-paths of `/v1/n/:id`.
- Days for daily copies are UTC days, and "for 365 days" is measured from the
  write's server time.
- A PUT for an id that has versions but no `auth` object gets 409 and is not
  claimed (mirrors the client's wipe guard).
- The token is checked before the body is read; the id is claimed only after
  the body has passed the envelope checks, and the per-id write limit is
  charged only after that.
- A write is dated by the server, but never earlier than the head it
  replaces (head + 1 ms), so dates along the head chain only increase. The
  head pointer, not the listing, decides which is the head.

## Test

```
npm install   # npm 10.9 crashes resolving vitest 4 here; `npx npm@11 install` works
npm test
```

Runs in workerd via `@cloudflare/vitest-pool-workers` with a local R2 and real
Rate Limiting bindings. The clock is injected (`handle(request, env, now)`).

## Deploy

Requires `npx wrangler login` once.

```
npx wrangler r2 bucket create quick-backup
npx wrangler deploy
```

Local run: `npx wrangler dev --env dev` (local simulated R2, localhost origins allowed).
After deploying, put the `https://quick-backup.<account>.workers.dev` URL in the
app's CSP `connect-src`.

## What the server and Cloudflare can see

- Per id: when versions were written, their size bucket (16 KiB, 32 KiB, …),
  which is the head, and which are `-k`, which reveals "a big deletion
  happened here".
- Per request: IP address and user agent (Cloudflare sees these for any site;
  this Worker does not store them, it only uses the IP as a rate-limit key).
- The hash of the write token, and the id. Anyone holding the id can download
  the ciphertext, and can try passwords offline against it; the backup is as
  strong as the password.
- Never: the password, the encryption key, the write token at rest, or any text.
